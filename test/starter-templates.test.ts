import { readdirSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { DeployCore } from '../src/deploy/core.js';
import { MemorySiteFs } from '../src/deploy/sitefs.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';
import { MemoryDraftLedger } from '../src/starter/budget.js';
import { StarterDrafter } from '../src/starter/draft.js';
import { buildRequest, shownSlots, type DraftRequest } from '../src/starter/prompt.js';
import type { DraftProvider } from '../src/starter/providers.js';
import { checkFacts, MemoryStarterStore, memoryServiceLock, reuseTexts, StarterSiteService } from '../src/starter/site.js';
import { loadRenderer, type Facts, type GivenSlots, type Renderer } from '../src/starter/templates.js';
import { fullSkeletonFiles } from './fixtures/skeleton.js';

/** Every bundled template, with the templates repo's own fixtures: draft request, publish, check. */
const DIR = new URL('../vendor/site-templates/fixtures/', import.meta.url);
const fixtures = readdirSync(DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.slots.json'));

/** Answers every slot with the business name (always valid), and picks the template's last photo. */
class NameProvider implements DraftProvider {
  readonly name = 'anthropic' as const;
  readonly model = 'fake';
  constructor(private readonly facts: Facts) {}
  async call(req: DraftRequest) {
    const json: Record<string, unknown> = Object.fromEntries([...req.keys.keys()].map((k) => [k, this.facts.business.name]));
    if (req.wantItems) json.items = this.facts.items!.map((it) => ({ name: it.name, text: it.text ?? '' }));
    if (req.photoIds.length) json.photo = req.photoIds.at(-1);
    return { json, inputTokens: 100, outputTokens: 100 };
  }
}

let r: Renderer;
beforeAll(async () => {
  r = await loadRenderer();
});

describe('bundled templates (v0.1.6)', () => {
  it('keeps the page title when only a price changes, not when an item or the description does', () => {
    const facts = JSON.parse(readFileSync(new URL('general-full.json', DIR), 'utf8')) as Facts;
    const texts = JSON.parse(readFileSync(new URL('general-full.slots.json', DIR), 'utf8')) as GivenSlots;
    const tpl = r.loadTemplate('general');
    const after = (edit: (f: Facts) => void) => {
      const f = structuredClone(facts);
      edit(f);
      const kept = reuseTexts(r, tpl, texts, facts, f);
      return [kept.es?.['meta.title'], kept.en?.['meta.title']];
    };
    const titles = [texts.es!['meta.title'], texts.en!['meta.title']];
    expect(titles[0]).toContain('·');
    expect(after((f) => (f.items![0]!.price = '₡99 000'))).toEqual(titles);
    expect(after((f) => (f.items![0]!.name = 'Sillas de comedor'))).toEqual([undefined, undefined]);
    expect(after((f) => (f.business.description = 'Hacemos sillas nuevas.'))).toEqual([undefined, undefined]);
  });

  it('on new facts, keeps what the owner or staff added to a text and drops what the old facts said', () => {
    const facts = JSON.parse(readFileSync(new URL('general-full.json', DIR), 'utf8')) as Facts;
    const tpl = r.loadTemplate('general');
    const kept = (text: string, edit: (f: Facts) => void) => {
      const f = structuredClone(facts);
      edit(f);
      return reuseTexts(r, tpl, { es: { 'contact.lead': text } }, facts, f).es?.['contact.lead'];
    };
    const [area, phone] = [(f: Facts) => void ((f.location!.area = 'Heredia'), (f.business.description = 'Reparamos muebles.')), (f: Facts) => void (f.contact!.phone = '+50622223333')];
    expect(kept('Tenemos 10 parqueos.', area)).toBe('Tenemos 10 parqueos.');
    expect(kept('Le atendemos en Santa Ana, con 10 parqueos.', area)).toBeUndefined();
    expect(kept('Con gusto le atendemos por WhatsApp, con 10 parqueos.', (f) => void delete f.contact!.whatsapp)).toBeUndefined();
    expect(kept(`Llame al ${facts.contact!.phone}.`, phone)).toBeUndefined();
    // The same phone or price, written another way.
    for (const t of ['Llámenos al 0000-0011.', 'Llámenos al +506 0000 0011, tenemos 10 parqueos.']) {
      expect(kept(t, phone), t).toBeUndefined();
      expect(kept(t, area), t).toBe(t);
    }
    const price = (p: string) => (f: Facts) => void (f.items![0]!.price = p);
    const withPrice = (now: string) => {
      const old = structuredClone(facts);
      price('₡4 500')(old);
      const next = structuredClone(old);
      price(now)(next);
      return reuseTexts(r, tpl, { es: { 'contact.lead': 'Desde 4500 colones.' } }, old, next).es?.['contact.lead'];
    };
    expect(withPrice('₡5 000')).toBeUndefined();
    expect(withPrice('₡4 500')).toBe('Desde 4500 colones.');
  });

  it('bundles all five templates', () => {
    expect(r.available().sort()).toEqual(['general', 'restaurante', 'servicios', 'tienda', 'turismo']);
    expect(r.pinned).toMatch(/^v0\.1\.6 \(2b9e382/);
  });

  it.each(fixtures)('%s: builds draft requests, publishes over the placeholder, re-publishes while unchanged', async (file) => {
    const raw = JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as Facts;
    const domain = `${file.replace('.json', '')}.example`;
    const facts = checkFacts(r, { ...raw, business: { ...raw.business, domain: undefined } }, domain);
    const tpl = r.loadTemplate(facts.template);
    expect(tpl.photos.length).toBeGreaterThan(1); // a real set, so the draft is offered a choice
    for (const lang of facts.languages) {
      const req = buildRequest(r, tpl, facts, lang, shownSlots(r, tpl, facts));
      expect(req.keys.size).toBeGreaterThan(0);
      expect(req.user).not.toContain(facts.contact?.phone ?? '\u0000');
    }
    const fs = new MemorySiteFs(fullSkeletonFiles(domain));
    const core = new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore() });
    const ledger = new MemoryDraftLedger();
    const drafter = new StarterDrafter({ renderer: r, ledger, provider: new NameProvider(facts), settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
    const svc = new StarterSiteService({ renderer: r, core, drafter, ledger, store: new MemoryStarterStore(), lock: memoryServiceLock() });
    const site = { id: `site-${file}`, serviceId: 1, domain, kind: 'main' as const, status: 'active' as const, approveEveryPublish: false, protectedDirs: [], layoutCheckedAt: null };

    const res = await svc.publish({ site, fs, facts });
    expect(res).toMatchObject({ mode: 'first', draft: 'ai', languages: facts.languages });
    const esc = (t: string) => t.replace(/[&<>"'{}]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '{': '&#123;', '}': '&#125;' })[c]!);
    expect(fs.text('index.html')).toContain(esc(facts.business.name));
    // Customer text never becomes markup: one ld+json block, no injected script.
    expect(fs.text('index.html')!.match(/application\/ld\+json/g)).toHaveLength(1);
    expect(fs.text('index.html')).not.toMatch(/<script>alert/);
    const ld = fs.text('index.html')!.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!;
    expect(JSON.parse(ld).name).toBe(facts.business.name);
    expect([...fs.files.keys()]).toContain('.htcrservers-guide.md');
    // Only the chosen photo is published, not the whole set.
    expect([...fs.files.keys()].filter((p) => /^images\/hero\.jpg$/.test(p))).toHaveLength(1);
    expect([...fs.files.keys()].filter((p) => p.startsWith('images/')).length).toBeLessThanOrEqual(8);
    // The phone-size cover goes along wherever the page uses it, and nothing points to a missing image.
    for (const m of fs.text('index.html')!.replace(/<!--[\s\S]*?-->/g, '').matchAll(/\/(images\/[\w.-]+\.(?:webp|jpg|png))/g)) expect([...fs.files.keys()]).toContain(m[1]);
    expect(fs.files.has('images/hero-phone.webp')).toBe(facts.template !== 'servicios');
    expect((await svc.classify(site, fs)).kind).toBe('starter_unchanged');
    const again = await svc.publish({ site, fs, facts });
    expect(again.mode).toBe('update');
  });
});
