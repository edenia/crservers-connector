import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeployCore } from '../src/deploy/core.js';
import { MemorySiteFs } from '../src/deploy/sitefs.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';
import type { Site } from '../src/sites.js';
import { MemoryDraftLedger } from '../src/starter/budget.js';
import { StarterDrafter } from '../src/starter/draft.js';
import type { DraftRequest } from '../src/starter/prompt.js';
import type { DraftProvider } from '../src/starter/providers.js';
import { checkFacts, checkOwnPhoto, MemoryStarterStore, OWN_PHOTO_MAX_BYTES, memoryServiceLock, STARTER_RELEASE_BY, StarterError, StarterSiteService } from '../src/starter/site.js';
import { loadRenderer, type Facts, type Renderer } from '../src/starter/templates.js';
import { fullSkeletonFiles } from './fixtures/skeleton.js';

const DOMAIN = 'tallerlosrobles.example';
const reviewed = JSON.parse(readFileSync(new URL('../vendor/site-templates/fixtures/general-full.slots.json', import.meta.url), 'utf8'));
const baseFacts = JSON.parse(readFileSync(new URL('../vendor/site-templates/fixtures/general-full.json', import.meta.url), 'utf8')) as Facts;
delete baseFacts.photo; // tests pick (or don't pick) the hero photo themselves

class Fake implements DraftProvider {
  readonly name = 'openai' as const;
  readonly model = 'fake';
  calls = 0;
  photo: string | undefined;
  async call(req: DraftRequest) {
    this.calls++;
    const src = structuredClone(reviewed[req.lang]);
    const json: Record<string, unknown> = {};
    if (req.photoIds.length && this.photo) json.photo = this.photo;
    for (const [k, s] of req.keys) json[k] = src[s.id] ?? '';
    if (req.wantItems) json.items = src.items;
    return { json, inputTokens: 1000, outputTokens: 500 };
  }
}

let r: Renderer;
beforeAll(async () => {
  r = await loadRenderer();
});

let fs: MemorySiteFs;
let core: DeployCore;
let provider: Fake;
let ledger: MemoryDraftLedger;
let store: MemoryStarterStore;
let svc: StarterSiteService;
let audit: { siteId: string; action: string; detail?: Record<string, unknown> }[];
const site: Site = { id: 'site-1', serviceId: 15, domain: DOMAIN, kind: 'main', status: 'active', approveEveryPublish: false, protectedDirs: [], layoutCheckedAt: null };
const facts = (patch: (f: Facts) => void = () => undefined) => {
  const f = structuredClone(baseFacts);
  patch(f);
  return checkFacts(r, f, DOMAIN);
};

beforeEach(() => {
  fs = new MemorySiteFs(fullSkeletonFiles(DOMAIN));
  core = new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore() });
  provider = new Fake();
  ledger = new MemoryDraftLedger();
  store = new MemoryStarterStore();
  audit = [];
  const drafter = new StarterDrafter({ renderer: r, ledger, provider, settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
  svc = new StarterSiteService({ renderer: r, core, drafter, ledger, store, lock: memoryServiceLock(), audit: { add: async (siteId, _c, action, detail) => void audit.push({ siteId, action, ...(detail ? { detail } : {}) }) } });
});

const livePaths = () => [...fs.files.keys()].sort();

describe('first publish', () => {
  it('replaces the placeholder with the starter site as one release, and records it', async () => {
    const res = await svc.publish({ site, fs, facts: facts() });
    expect(res).toMatchObject({ draft: 'ai', mode: 'first', releaseNumber: 1, url: `https://${DOMAIN}/` });
    expect(livePaths()).toContain('en/index.html');
    expect(livePaths()).toContain('.htcrservers-guide.md');
    // The placeholder files are gone (core cleanup), nothing else of the skeleton is left.
    expect(livePaths().filter((p) => p.startsWith('crservers-welcome-assets/') || p.startsWith('index.html.'))).toEqual([]);
    const rel = (await core.listReleases(site.id))[0]!;
    expect(rel.byApp).toBe(STARTER_RELEASE_BY);
    expect(fs.text('index.html')).toContain(reviewed.es['hero.title']);
    expect(store.rows.get(site.id)!.releaseId).toBe(res.releaseId);
    expect(audit).toEqual([{ siteId: site.id, action: 'starter_site', detail: expect.objectContaining({ release: 1, draft: 'ai', mode: 'first' }) }]);
  });

  it('works on an empty site too, and undo brings the empty site back', async () => {
    fs = new MemorySiteFs({});
    await svc.publish({ site, fs, facts: facts() });
    await core.revert(site.id, fs, 1, 'owner');
    expect(livePaths()).toEqual([]);
  });

  it('refuses a site with anything beyond the placeholder files, before spending the draft', async () => {
    fs.put('menu.html', '<h1>Mi menú</h1>');
    await expect(svc.publish({ site, fs, facts: facts() })).rejects.toMatchObject({ code: 'not_placeholder' });
    expect(provider.calls).toBe(0);
    expect(fs.text('menu.html')).toBe('<h1>Mi menú</h1>');
  });

  it('decides a site in use is changed from the file list alone, without downloading its files', async () => {
    fs.put('menu.html', '<h1>Mi menú</h1>');
    const read = vi.spyOn(fs, 'read');
    expect((await svc.classify(site, fs)).kind).toBe('changed');
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses an edited placeholder page and a site that already has a site guide', async () => {
    fs.put('index.html', fs.text('index.html')!.replace('</body>', '<p>hola</p></body>'));
    await expect(svc.publish({ site, fs, facts: facts() })).rejects.toBeInstanceOf(StarterError);
    fs = new MemorySiteFs({ ...fullSkeletonFiles(DOMAIN), '.htcrservers-guide.md': 'Reglas del sitio' });
    await expect(svc.publish({ site, fs, facts: facts() })).rejects.toMatchObject({ code: 'not_placeholder' });
  });

  it('ignores hidden files and other sites\' folders in the check, and leaves them alone', async () => {
    fs.put('.htaccess', 'Options -Indexes');
    fs.put('blog/index.html', '<h1>blog</h1>');
    await svc.publish({ site: { ...site, protectedDirs: ['blog'] }, fs, facts: facts() });
    expect(fs.text('.htaccess')).toBe('Options -Indexes');
    expect(fs.text('blog/index.html')).toBe('<h1>blog</h1>');
    // The core's cleanup skips sites with other sites' folders, so placeholder files stay; a later template
    // change or facts edit still sees an unchanged starter site.
    const again = await svc.publish({ site: { ...site, protectedDirs: ['blog'] }, fs, facts: facts((f) => (f.languages = ['es'])) });
    expect(again.mode).toBe('update');
    expect(fs.text('blog/index.html')).toBe('<h1>blog</h1>');
    fs.put('index.html.orig', 'edited');
    await expect(svc.publish({ site: { ...site, protectedDirs: ['blog'] }, fs, facts: facts() })).rejects.toMatchObject({ code: 'not_placeholder' });
  });

  it('refuses a frozen site', async () => {
    await expect(svc.publish({ site: { ...site, status: 'frozen' }, fs, facts: facts() })).rejects.toMatchObject({ code: 'site_frozen' });
  });
});

describe('overwrite guard and bookkeeping', () => {
  it('refuses when the client changes the site while the draft runs, and leaves their change in place', async () => {
    const slow = new Fake();
    const orig = slow.call.bind(slow);
    slow.call = async (req: DraftRequest) => {
      if (slow.calls === 0) fs.put('index.html', '<h1>Subido por FTP</h1>'); // the client uploads during the draft
      return orig(req);
    };
    const drafter = new StarterDrafter({ renderer: r, ledger, provider: slow, settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
    const s2 = new StarterSiteService({ renderer: r, core, drafter, ledger, store, lock: memoryServiceLock() });
    await expect(s2.publish({ site, fs, facts: facts() })).rejects.toMatchObject({ code: 'not_placeholder' });
    expect(fs.text('index.html')).toBe('<h1>Subido por FTP</h1>');
    expect(await core.listReleases(site.id)).toEqual([]);
  });

  it('a terminate or owner change while the draft runs: nothing is published and the texts are not kept', async () => {
    const slow = new Fake();
    const orig = slow.call.bind(slow);
    slow.call = async (req: DraftRequest) => {
      if (slow.calls === 0) await store.forgetService(site.serviceId); // the event arrives during the draft
      return orig(req);
    };
    const drafter = new StarterDrafter({ renderer: r, ledger, provider: slow, settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
    const s2 = new StarterSiteService({ renderer: r, core, drafter, ledger, store, lock: memoryServiceLock() });
    await expect(s2.publish({ site, fs, facts: facts() })).rejects.toMatchObject({ code: 'site_frozen' });
    expect(await core.listReleases(site.id)).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  it('a check while a publish runs answers busy instead of reading a half-written site', async () => {
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    const slow = new Fake();
    const orig = slow.call.bind(slow);
    slow.call = async (req: DraftRequest) => {
      await gate;
      return orig(req);
    };
    const drafter = new StarterDrafter({ renderer: r, ledger, provider: slow, settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
    const s2 = new StarterSiteService({ renderer: r, core, drafter, ledger, store, lock: memoryServiceLock() });
    const pub = s2.publish({ site, fs, facts: facts() });
    await new Promise((ok) => setTimeout(ok, 20));
    await expect(s2.check(site, fs)).rejects.toMatchObject({ code: 'busy' });
    release();
    await pub;
    expect((await s2.check(site, fs)).kind).toBe('starter_unchanged');
  });

  it('a site that went live is reported published even if saving the record fails', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((l: unknown) => void lines.push(String(l)));
    const broken = new MemoryStarterStore();
    broken.put = async () => {
      throw new Error('db down');
    };
    const s2 = new StarterSiteService({ renderer: r, core, drafter: new StarterDrafter({ renderer: r, ledger, provider: null, settings: { enabled: false, maxOutputTokens: 1, maxUsdPerDraft: 1, monthlyUsd: 1, timeoutMs: 1000, priceInPerMTok: 1, priceOutPerMTok: 1 } }), ledger, store: broken, lock: memoryServiceLock() });
    const res = await s2.publish({ site, fs, facts: facts() });
    spy.mockRestore();
    expect(res.releaseNumber).toBe(1);
    expect(lines.some((l) => l.includes('starter_state_save_failed'))).toBe(true);
  });
});

describe('check (the client area\'s frequent call)', () => {
  it('answers starter_unchanged from the listing alone, without downloading the site', async () => {
    await svc.publish({ site, fs, facts: facts() });
    const read = vi.spyOn(fs, 'read');
    expect((await svc.check(site, fs)).kind).toBe('starter_unchanged');
    expect(read).not.toHaveBeenCalled();
  });

  it('reuses its answer for a few seconds, and a publish starts afresh', async () => {
    await svc.publish({ site, fs, facts: facts() });
    const walk = vi.spyOn(fs, 'walk');
    await svc.check(site, fs);
    await svc.check(site, fs);
    expect(walk).toHaveBeenCalledTimes(1);
    await svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) });
    walk.mockClear();
    await svc.check(site, fs);
    expect(walk).toHaveBeenCalledTimes(1);
  });

  it('still sees a change: a file whose listing differs is read and compared, and the site counts as changed', async () => {
    await svc.publish({ site, fs, facts: facts() });
    fs.put('index.html', fs.text('index.html')!.replace('</h1>', ' (editado)</h1>'));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000); // past the reuse window
    try {
      expect((await svc.check(site, fs)).kind).toBe('changed');
    } finally {
      clock.mockRestore();
    }
  });

  it('checks of one site that arrive together share one walk', async () => {
    await svc.publish({ site, fs, facts: facts() });
    const walk = vi.spyOn(fs, 'walk');
    const [a, b, c] = await Promise.all([svc.check(site, fs), svc.check(site, fs), svc.check(site, fs)]);
    expect([a.kind, b.kind, c.kind]).toEqual(['starter_unchanged', 'starter_unchanged', 'starter_unchanged']);
    expect(walk).toHaveBeenCalledTimes(1);
  });

  it('a check that a publish overtook is not reused afterwards', async () => {
    await svc.publish({ site, fs, facts: facts() });
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    const walk = fs.walk.bind(fs);
    const slow = vi.spyOn(fs, 'walk').mockImplementationOnce(async () => {
      const r = await walk();
      await gate;
      return r;
    });
    const pending = svc.check(site, fs);
    await new Promise((ok) => setTimeout(ok, 5));
    slow.mockRestore();
    await svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) });
    release();
    await pending;
    const again = vi.spyOn(fs, 'walk');
    await svc.check(site, fs);
    expect(again).toHaveBeenCalledTimes(1); // walked afresh, not the overtaken answer
  });

  it('a site without a stored listing gets one from its first full check', async () => {
    await svc.publish({ site, fs, facts: facts() });
    const row = [...store.rows.values()][0]!;
    delete row.listing;
    const read = vi.spyOn(fs, 'read');
    expect((await svc.check(site, fs)).kind).toBe('starter_unchanged');
    expect(read).toHaveBeenCalled();
    expect(row.listing).toBeDefined();
  });

  it('a terminate or owner change clears the reused check answer at once', async () => {
    await svc.publish({ site, fs, facts: facts() });
    expect((await svc.check(site, fs)).kind).toBe('starter_unchanged');
    await svc.forgetService(site.serviceId);
    expect((await svc.check(site, fs)).state).toBeNull();
  });

  it('a publish never takes the listing shortcut: it classifies in full, reading every page file first', async () => {
    await svc.publish({ site, fs, facts: facts() });
    const classify = vi.spyOn(svc, 'classify');
    const read = vi.spyOn(fs, 'read');
    await svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) });
    expect(classify).toHaveBeenCalled();
    for (const call of classify.mock.calls) expect(call[2]?.light).toBeFalsy();
    const pages = [...(await fs.walk())].filter((e) => e.type === 'file' && !e.path.startsWith('.')).length;
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(pages);
  });

  it('a reused answer needs no connection: reusedCheck answers without the site\'s FTP', async () => {
    await svc.publish({ site, fs, facts: facts() });
    expect(svc.reusedCheck(site)).toBeUndefined();
    await svc.check(site, fs);
    expect((await svc.reusedCheck(site))?.kind).toBe('starter_unchanged');
    expect(svc.reusedCheck({ ...site, protectedDirs: ['otro'] })).toBeUndefined(); // other layout, other answer
  });

  it('during a publish, a new request gets busy, not the answer of a walk that started before it', async () => {
    await svc.publish({ site, fs, facts: facts() });
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    const walk = fs.walk.bind(fs);
    vi.spyOn(fs, 'walk').mockImplementationOnce(async () => {
      const r = await walk();
      await gate;
      return r;
    });
    const first = svc.check(site, fs);
    await new Promise((ok) => setTimeout(ok, 5));
    let inPublish: unknown;
    vi.spyOn(core, 'publish').mockImplementationOnce(async (...a: Parameters<DeployCore['publish']>) => {
      inPublish = svc.reusedCheck(site) ?? (await svc.check(site, fs).catch((e: StarterError) => e.code));
      return DeployCore.prototype.publish.apply(core, a);
    });
    await svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) });
    release();
    await first;
    expect(inPublish).toBe('busy');
    expect(svc.reusedCheck(site)).toBeUndefined(); // the overtaken walk's answer was not kept
  });

  it('a check whose lock probe a publish overtook answers busy and leaves no walk to share', async () => {
    await svc.publish({ site, fs, facts: facts() });
    const pending = svc.check(site, fs).catch((e: StarterError) => e.code); // probe in flight
    const publishing = svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) }); // same tick
    expect(await pending).toBe('busy');
    await publishing;
  });

  it('a publish that fails half-way drops reused answers (cached ones; running ones are covered above)', async () => {
    await svc.publish({ site, fs, facts: facts() });
    await svc.check(site, fs);
    const boom = vi.spyOn(core, 'publish').mockRejectedValueOnce(new Error('ftp gone'));
    await expect(svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) })).rejects.toThrow();
    boom.mockRestore();
    expect(svc.reusedCheck(site)).toBeUndefined();
  });
});

describe('while unchanged since the starter release', () => {
  it('a facts edit re-publishes with the stored texts, plain text only for the slots of changed facts, and no new draft', async () => {
    await svc.publish({ site, fs, facts: facts() });
    expect(provider.calls).toBe(2);
    const res = await svc.publish({
      site, fs,
      facts: facts((f) => {
        f.location!.area = 'Escazú';
        f.business.description = f.business.description!.replace('Santa Ana', 'Escazú');
      }),
    });
    expect(res).toMatchObject({ mode: 'update', releaseNumber: 2, draft: 'ai' });
    expect(provider.calls).toBe(2);
    const html = fs.text('index.html')!;
    expect(html).toContain(reviewed.es['hero.title']); // hero.title uses business.name only
    expect(html).not.toContain(reviewed.es['hero.kicker']); // uses location.area: plain substitution now
    expect(html).toContain('Escazú, Costa Rica');
    // about.title lists only business.name, but its text named the old area: checked again, it goes too.
    expect(reviewed.es['about.title']).toContain('Santa Ana');
    expect(html).not.toContain(reviewed.es['about.title']);
    expect(html).not.toContain('Santa Ana');
  });

  it('publishes only the main language when the second has no written text (draft off or failed)', async () => {
    const off = new StarterSiteService({ renderer: r, core, drafter: new StarterDrafter({ renderer: r, ledger, provider: null, settings: { enabled: false, maxOutputTokens: 1, maxUsdPerDraft: 1, monthlyUsd: 1, timeoutMs: 1000, priceInPerMTok: 1, priceOutPerMTok: 1 } }), ledger, store, lock: memoryServiceLock() });
    const res = await off.publish({ site, fs, facts: facts() });
    expect(res).toMatchObject({ draft: 'plain', languages: ['es'] });
    expect(livePaths()).not.toContain('en/index.html');
    expect(fs.text('index.html')).not.toContain('hreflang');
  });

  it('a template or language change removes files the new version no longer has', async () => {
    await svc.publish({ site, fs, facts: facts() });
    expect(livePaths()).toContain('en/index.html');
    await svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) });
    expect(livePaths()).not.toContain('en/index.html');
    // Undo of the change brings the English page back.
    await core.revert(site.id, fs, 2, 'owner');
    expect(livePaths()).toContain('en/index.html');
  });

  it('refuses once the client changed the site (any page file, or another release)', async () => {
    await svc.publish({ site, fs, facts: facts() });
    fs.put('index.html', fs.text('index.html')!.replace('</h1>', ' (editado)</h1>'));
    await expect(svc.publish({ site, fs, facts: facts() })).rejects.toMatchObject({ code: 'not_placeholder' });
  });

  it('refuses a new file added outside the connector', async () => {
    await svc.publish({ site, fs, facts: facts() });
    fs.put('images/mi-foto.jpg', 'jpg');
    await expect(svc.publish({ site, fs, facts: facts() })).rejects.toMatchObject({ code: 'not_placeholder' });
  });

  it('after the client undoes the starter release (placeholder again), the wizard works again with the stored texts', async () => {
    await svc.publish({ site, fs, facts: facts() });
    await core.revert(site.id, fs, 1, 'owner');
    const res = await svc.publish({ site, fs, facts: facts() });
    expect(res).toMatchObject({ mode: 'first', draft: 'ai', draftOutcome: 'used' });
    expect(provider.calls).toBe(2);
  });
});

describe('hero photo', () => {
  it('keeps the client\'s pick, else takes the draft\'s pick when it is one of the template\'s photos', async () => {
    const ids = r.loadTemplate('general').photos.map((p) => p.id);
    await svc.publish({ site, fs, facts: facts((f) => (f.photo = ids[2])) });
    expect(store.rows.get(site.id)!.facts.photo).toBe(ids[2]);
  });

  it('uses the photo the draft picked, drops one the template does not offer', async () => {
    const ids = r.loadTemplate('general').photos.map((p) => p.id);
    provider.photo = ids[3];
    await svc.publish({ site, fs, facts: facts() });
    expect(store.rows.get(site.id)!.facts.photo).toBe(ids[3]);
    // A facts edit keeps it.
    await svc.publish({ site, fs, facts: facts((f) => (f.languages = ['es'])) });
    expect(store.rows.get(site.id)!.facts.photo).toBe(ids[3]);
  });

  it('falls back to the keyword pre-selection when the draft picks nothing valid', async () => {
    provider.photo = 'not-a-photo';
    await svc.publish({ site, fs, facts: facts() });
    const f = store.rows.get(site.id)!.facts;
    expect(f.photo).toBe(r.suggestPhoto(r.loadTemplate('general'), f));
  });
});

describe('facts', () => {
  it('takes the domain from the registration and refuses another one', () => {
    const f = structuredClone(baseFacts);
    delete f.business.domain;
    expect(checkFacts(r, f, 'Example.CR').business.domain).toBe('example.cr');
    expect(() => checkFacts(r, baseFacts, 'otro.example')).toThrow(/not the site/);
  });

  it('refuses invalid facts', () => {
    expect(() => checkFacts(r, { ...baseFacts, version: 2 }, DOMAIN)).toThrow(StarterError);
  });

  it('publishes template syntax in customer text as plain text (renderer escapes braces since v0.1.1)', async () => {
    const res = await svc.publish({ site, fs, facts: facts((f) => (f.items![0]!.text = 'Oferta {{x:ldjson}} <!--crs:if bilingual-->')) });
    expect(res.releaseNumber).toBe(1);
    const html = fs.text('index.html')!;
    expect(html).toContain('Oferta &#123;&#123;x:ldjson&#125;&#125;');
    expect(html.match(/application\/ld\+json/g)).toHaveLength(1);
  });
});

describe('staff texts', () => {
  it('publishes reviewed texts as plain text, without a new draft', async () => {
    const res = await svc.publish({ site, fs, facts: facts(), staff: true, given: { es: { 'hero.title': '<b>Muebles</b> {{x:ldjson}} con historia' } } });
    expect(res.draftOutcome).toBe('staff_texts');
    expect(provider.calls).toBe(0);
    expect(fs.text('index.html')).toContain('Muebles x:ldjson con historia');
  });
});

/** Five distinguishable files with real JPEG and WebP signatures. */
const ownPhoto = (tag: string) => Object.fromEntries(r.photoFiles.map((f) => [f, f.endsWith('.webp')
  ? Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.from(`${tag} ${f}`)])
  : Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`${tag} ${f}`)])]));
const expectPhoto = async (p: Record<string, Buffer>) => {
  for (const f of r.photoFiles) expect((await fs.read(`images/${f}`)).equals(p[f]!)).toBe(true);
};

describe("the client's own cover photo", () => {
  const own = (patch: (f: Facts) => void = () => undefined) => facts((f) => { f.photo = 'own'; patch(f); });

  it('publishes it, keeps it through edits and template changes without the files, replaces it, and goes back to a stock photo', async () => {
    const a = ownPhoto('a');
    await svc.publish({ site, fs, facts: own(), ownPhoto: a });
    await expectPhoto(a);
    expect(fs.text('index.html')).toContain('images/hero.jpg"');
    expect(store.rows.get(site.id)!.facts.photo).toBe('own');

    expect((await svc.publish({ site, fs, facts: own((f) => (f.business.name = 'Otro nombre')) })).mode).toBe('update');
    await expectPhoto(a);
    await svc.publish({ site, fs, facts: own((f) => (f.template = 'servicios')) });
    await expectPhoto(a);
    // No photo named: like a stock photo, the last one stays.
    await svc.publish({ site, fs, facts: facts() });
    await expectPhoto(a);

    const b = ownPhoto('b');
    await svc.publish({ site, fs, facts: own(), ownPhoto: b });
    await expectPhoto(b);

    const stock = r.loadTemplate('general').photos[1]!.id;
    await svc.publish({ site, fs, facts: facts((f) => (f.photo = stock)) });
    expect((await fs.read('images/hero.jpg')).equals(readFileSync(new URL(`../vendor/site-templates/shared/photos/${stock}/hero.jpg`, import.meta.url)))).toBe(true);
    // The own photo is gone from the site: asking for it again needs the files.
    await expect(svc.publish({ site, fs, facts: own() })).rejects.toMatchObject({ code: 'photo_missing' });
    expect((await svc.classify(site, fs)).kind).toBe('starter_unchanged');
  });

  it('refuses a first publish without the files before spending the draft, and leaves the site alone', async () => {
    const before = livePaths();
    await expect(svc.publish({ site, fs, facts: own() })).rejects.toMatchObject({ code: 'photo_missing' });
    expect(provider.calls).toBe(0);
    expect(livePaths()).toEqual(before);
    expect((await svc.publish({ site, fs, facts: facts() })).mode).toBe('first');
  });

  it('refuses when the photo on the site was replaced by someone else', async () => {
    await svc.publish({ site, fs, facts: own(), ownPhoto: ownPhoto('a') });
    await fs.write('images/hero.jpg', ownPhoto('x')['hero.jpg']!);
    await expect(svc.publish({ site, fs, facts: own() })).rejects.toMatchObject({ code: 'not_placeholder' });
  });

  it('checks the files of the request', () => {
    const b64 = Object.fromEntries(Object.entries(ownPhoto('a')).map(([k, v]) => [k, v.toString('base64')]));
    expect(checkOwnPhoto(r, own(), b64)).toEqual(ownPhoto('a'));
    expect(checkOwnPhoto(r, own(), undefined)).toBeUndefined();
    const { 'og.jpg': og, ...four } = b64;
    const html = Buffer.from('<script>').toString('base64');
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(OWN_PHOTO_MAX_BYTES)]).toString('base64');
    for (const raw of [four, { ...b64, 'x.php': og }, { ...four, '../og.jpg': og }, { ...b64, 'og.jpg': html }, { ...b64, 'og.jpg': big }, { ...b64, 'og.jpg': 'no es base64' }, { ...b64, 'og.jpg': 5 }, [], 'x']) {
      expect(() => checkOwnPhoto(r, own(), raw)).toThrow(StarterError);
    }
    expect(() => checkOwnPhoto(r, facts(), b64)).toThrow(/only with/);
  });
});
