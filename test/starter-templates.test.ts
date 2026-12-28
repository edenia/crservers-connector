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

describe('bundled templates (v0.2.0)', () => {
  it('a brand color shows on the page in every template', () => {
    for (const template of r.available()) {
      const look = (color?: string) => {
        const files = r.renderSite({ version: 1, template, languages: ['es'], business: { name: 'Prueba' }, contact: { whatsapp: '+50622223333' }, ...(color ? { brand: { color } } : {}) } as Facts, {});
        return [...files].filter(([path]) => /\.(css|html)$/.test(path)).map(([, content]) => content.toString('utf8')).join('\n');
      };
      expect(look('#1f3f6b'), template).not.toBe(look());
      expect(look('#1f3f6b'), template).not.toBe(look('#7a2e52'));
    }
  });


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
  });

  // Texts with a fact written in every way we could think of. `change`: the fact it says changes, so the text must go.
  const PHONE = ['Llámenos al 2222-3333.', '+506 2222 3333', '(506) 2222-3333', '22 22 33 33', '2222.3333', '2222–3333', '2222 / 3333', 'Llámenos al 2222-3333. 10 parqueos.', 'Teléfonos 2222-3333 - 8888-7777', 'Llame al 2222-3333 (8888-7777 por WhatsApp).', 'Desde 1998 (2222-3333).', 'Tenemos 10. 2222-3333 es el teléfono.', '2222-3333, 10 parqueos'];
  const PRICE = ['Desde 4500 colones.', 'Mesas a ₡4.500. 10 parqueos', 'Mesas ₡4.500 (2 sillas)', 'Entre 4.500 - 9.000 colones', '₡4,500', '₡4 500 cada una'];
  const HOURS = ['Abrimos hasta las 5.', 'Abrimos hasta las 5pm.', 'Abierto de 9am a 5pm.', 'Horario: 9am-5pm', 'Abierto 17h', 'Abierto entre las 9 y las 5.', 'Abierto de lunes a viernes, 9 a 5.', 'Lunes a viernes 9–5', 'Horario: 9 / 5', 'De 09:00 a 17:00'];
  it('finds a changed phone, price or hour however a text writes it, and keeps the text when another fact changed', () => {
    const tpl = r.loadTemplate('general');
    const base = JSON.parse(readFileSync(new URL('general-full.json', DIR), 'utf8')) as Facts;
    base.contact!.phone = '+50622223333';
    base.items![0]!.price = '₡4 500';
    base.hours = [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], open: '09:00', close: '17:00' }];
    const kept = (text: string, edit: (f: Facts) => void) => {
      const f = structuredClone(base);
      edit(f);
      return reuseTexts(r, tpl, { es: { 'contact.lead': text } }, base, f).es?.['contact.lead'] !== undefined;
    };
    const cases: [string[], (f: Facts) => void][] = [
      [PHONE, (f) => void (f.contact!.phone = '+50622224444')],
      [PRICE, (f) => void (f.items![0]!.price = '₡5 000')],
      [HOURS, (f) => void (f.hours = [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], open: '08:00', close: '18:00' }])],
    ];
    const area = (f: Facts) => void ((f.location!.area = 'Heredia'), (f.business.description = 'Reparamos muebles.'));
    for (const [texts, change] of cases) for (const t of texts) {
      expect(kept(t, change), `changed: ${t}`).toBe(false);
      expect(kept(t, area), `unchanged: ${t}`).toBe(true);
    }
    // The same clock hour with other minutes or days: still old.
    const hours = (h: Facts['hours']) => (f: Facts) => void (f.hours = h);
    for (const t of HOURS) {
      expect(kept(t, hours([{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], open: '09:00', close: '17:30' }])), t).toBe(false);
      expect(kept(t, hours([{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'], open: '09:00', close: '17:00' }])), t).toBe(false);
    }
    // The owner's own words stay; their numbers don't, because nothing tells them from an old phone or price.
    for (const [, change] of cases) {
      expect(kept('Tenemos parqueo Techado.', change)).toBe(true);
      expect(kept('Tenemos 10 parqueos.', change)).toBe(false);
    }
    expect(kept('Tenemos 10 parqueos.', area)).toBe(true);
    // Two prices that swap places are a change too; the order of the keys is not.
    const two = { ...structuredClone(base), items: [{ name: 'Mesas', price: '₡500' }, { name: 'Sillas', price: '₡800' }] } as Facts;
    const swapped = { ...structuredClone(two), items: [{ name: 'Mesas', price: '₡800' }, { name: 'Sillas', price: '₡500' }] } as Facts;
    const sorted = { ...structuredClone(two), items: two.items!.map((x) => ({ price: x.price, name: x.name })) } as Facts;
    const keeps = (f: Facts) => reuseTexts(r, tpl, { es: { 'contact.lead': 'Desde 500 colones.' } }, two, f).es?.['contact.lead'] !== undefined;
    expect(keeps(swapped)).toBe(false);
    expect(keeps(sorted)).toBe(true);
    const reversed = { ...structuredClone(two), contact: Object.fromEntries(Object.entries(two.contact!).reverse()) } as Facts;
    expect(Object.keys(two.contact!).length).toBeGreaterThan(1);
    expect(keeps(reversed)).toBe(true);
    expect(keeps({ ...structuredClone(two), items: [{ name: 'Mesas', price: '₡500' }, { name: 'Sillas', price: 'Mil colones' }] } as Facts)).toBe(false);
    const words = (price: string) => ({ ...structuredClone(two), items: [{ name: 'Mesas', price }] }) as Facts;
    expect(reuseTexts(r, tpl, { es: { 'contact.lead': 'Desde ₡5.000.' } }, words('Cinco mil colones'), words('Seis mil colones')).es).toBeUndefined();
    // A number that is in the new facts is right, whatever else changed.
    expect(kept('Más de 25 años.', (f) => void ((f.business.description = 'Con 25 años de servicio.'), (f.contact!.phone = '+50622224444')))).toBe(true);
  });

  it('bundles all five templates', () => {
    expect(r.available().sort()).toEqual(['general', 'restaurante', 'servicios', 'tienda', 'turismo']);
    expect(r.pinned).toMatch(/^v0\.2\.0 \(aed0ef3/);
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
