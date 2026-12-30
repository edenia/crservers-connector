import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DeployCore } from '../../../src/deploy/core.js';
import { MemorySiteFs } from '../../../src/deploy/sitefs.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../../../src/deploy/stores.js';
import type { Site } from '../../../src/sites.js';
import type { DraftLedger } from '../../../src/starter/budget.js';
import { StarterDrafter } from '../../../src/starter/draft.js';
import type { DraftRequest } from '../../../src/starter/prompt.js';
import { readRevise } from '../../../src/starter/revise.js';
import { StarterSiteService, type ServiceLock, type StarterStore } from '../../../src/starter/site.js';
import { loadRenderer, type Facts, type Renderer } from '../../../src/starter/templates.js';
import { StarterForm, type WithFs } from '../../../src/starter/wizard.js';
import type { FormStore } from '../../../src/starter/wizardstore.js';
import { fullSkeletonFiles } from '../skeleton.js';

/** The website form's drafts, run twice: with the in-memory stores and (in CI) on Postgres. */

export const DOMAIN = 'tallerlosrobles.example';
export const facts = JSON.parse(readFileSync(new URL('../../../vendor/site-templates/fixtures/general-full.json', import.meta.url), 'utf8')) as Facts;
export const CLIENT = 45;
export const REQ = (n: number) => n.toString(16).padStart(16, '0');

export interface Stores {
  store: FormStore;
  starter: StarterStore;
  ledger: DraftLedger;
  lock: ServiceLock;
  /** Terminate or owner change of a service. */
  forget: (serviceId: number) => Promise<void>;
  addSite: (site: Site) => Promise<void>;
  link: (siteId: string, draftId: string, lang?: 'es' | 'en') => Promise<{ url: string; expiresAt: Date }>;
}

type Answers = (req: DraftRequest) => unknown;

/** A stand-in for the AI: picks a template, writes every slot, and answers a message with `revise`. */
function provider(seen: DraftRequest[], revise: { json: unknown; raw: unknown; texts?: Record<string, string> }, during: { run?: (r: DraftRequest) => Promise<void> }): { name: 'openai'; model: string; call: (r: DraftRequest) => Promise<{ json: unknown; inputTokens: number; outputTokens: number }> } {
  const answer: Answers = (r) => {
    const props = r.schema.properties as Record<string, { enum?: string[] }>;
    if ('not_done' in props && revise.raw !== undefined) return revise.raw;
    if ('not_done' in props) return { texts: [], template: '', photo: '', color: '', facts: [], hours_changed: false, hours: [], social_changed: false, social: [], items_changed: false, items: [], items_second: [], not_done: '', ...(revise.json as object) };
    if ('template' in props) return { template: 'servicios' };
    const texts = Object.fromEntries([...r.keys].map(([k, s]) => [k, r.lang === 'es' ? `Texto escrito para ${s.id.split('.')[0]}` : `Written text for ${s.id.split('.')[0]}`]));
    return { ...texts, ...revise.texts, ...(r.wantItems ? { items: facts.items!.map(() => ({ name: 'Item', text: 'text' })) } : {}), ...(r.photoIds.length ? { photo: r.photoIds[1] } : {}) };
  };
  return {
    name: 'openai', model: 'test-model',
    call: async (r) => {
      seen.push(r);
      await during.run?.(r);
      return { json: answer(r), inputTokens: 100, outputTokens: 50 };
    },
  };
}

let service = 7000;

export function formSuite(stores: () => Promise<Stores>): void {
  let r: Renderer | undefined;
  async function world(o: { ai?: boolean; changes?: number; maxCalls?: number } = {}) {
    r ??= await loadRenderer();
    const s = await stores();
    const serviceId = service++;
    const site = { id: randomUUID(), serviceId, domain: DOMAIN, status: 'active', kind: 'main', protectedDirs: [] } as unknown as Site;
    await s.addSite(site);
    const seen: DraftRequest[] = [];
    const say: { json: unknown; raw: unknown; texts?: Record<string, string> } = { json: {}, raw: undefined };
    const during: { run?: (r: DraftRequest) => Promise<void> } = {};
    const p = o.ai === false ? null : provider(seen, say, during);
    const ai = { enabled: true, maxOutputTokens: 1000, maxUsdPerDraft: 0.5, monthlyUsd: 10_000, timeoutMs: 2000, priceInPerMTok: 1, priceOutPerMTok: 5 };
    const core = new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore() });
    const drafter = new StarterDrafter({ renderer: r, ledger: s.ledger, provider: p, settings: ai });
    const svc = new StarterSiteService({ renderer: r, core, drafter, ledger: s.ledger, store: s.starter, lock: s.lock });
    const fs = new MemorySiteFs(fullSkeletonFiles(DOMAIN));
    let opened = 0;
    const withFs: WithFs = (fn) => {
      opened++;
      return fn(fs);
    };
    const form = new StarterForm({
      renderer: r, service: svc, drafter, ledger: s.ledger, provider: p, ai, store: s.store, sites: s.starter, lock: s.lock, link: s.link,
      settings: { changes: o.changes ?? 3, maxCalls: o.maxCalls ?? 50, maxUsd: 5 },
      releasedAt: async (siteId, id) => (await core.listReleases(siteId)).find((x) => x.id === id)?.createdAt,
    });
    const prepare = (n: number, more: Partial<Parameters<StarterForm['prepare']>[0]> = {}) => form.prepare({ site, withFs, clientId: CLIENT, request: REQ(n), facts, choose: ['template', 'photo'], ...more });
    const revise = (d: Record<string, unknown>, json: unknown, message = 'cambie el título') => {
      say.json = json;
      return form.revise({ site, clientId: CLIENT, draftId: String(d.draft_id), revision: Number(d.revision), lang: 'es', message });
    };
    const accept = (d: Record<string, unknown>, paths: string[]) => form.revise({ site, clientId: CLIENT, draftId: String(d.draft_id), revision: Number(d.revision), lang: 'es', proposalId: String(d.proposal_id), accept: paths });
    const page = async (d: Record<string, unknown>, path = 'index.html') => (await s.store.files(site.id, String(d.draft_id))).get(path)?.toString('utf8') ?? '';
    return { ...s, r, site, serviceId, seen, say, during, fs, form, svc, core, prepare, revise, accept, page, withFs, opened: () => opened };
  }

  it('prepares a draft with a chosen template and cover, publishes nothing, and shows it again after a reload', async () => {
    const w = await world();
    const before = [...w.fs.files.keys()].sort();
    const d = await w.prepare(1);
    expect(d).toMatchObject({ ok: true, revision: 1, request: REQ(1), draft: 'ai', languages: ['es', 'en'], changes_left: 3, hidden_sections: [], design_updated: false });
    expect((d.facts as Facts).template).toBe('servicios');
    expect((d.facts as Facts).photo).toBe(w.r.loadTemplate('servicios').photos[1]!.id);
    expect(await w.page(d)).toContain('Texto escrito para hero');
    expect([...w.fs.files.keys()].sort()).toEqual(before);
    const opened = w.opened();
    const p = await w.form.preview(w.site, CLIENT);
    expect(p).toMatchObject({ exists: true, state: 'ready', draft_id: d.draft_id, request: REQ(1), last_request: REQ(1), revision: 1, changes_left: 3 });
    expect(p.preview_url).toBeTruthy();
    expect(w.opened()).toBe(opened); // no site access
  });

  it('the same request again gives the same draft and makes no second AI call', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const calls = w.seen.length;
    expect(await w.prepare(1)).toMatchObject({ draft_id: d.draft_id, revision: 1 });
    expect(w.seen.length).toBe(calls);
  });

  it('without AI: a plain draft in one language, template and cover by the words used, and no changes by message', async () => {
    const w = await world({ ai: false });
    const d = await w.prepare(1, { facts: { ...facts, business: { name: 'Soda Ejemplo', description: 'Casados y desayunos.' } } });
    expect(d).toMatchObject({ draft: 'plain', languages: ['es'] });
    expect((d.facts as Facts).template).toBe('restaurante');
    expect(await w.revise(d, {})).toMatchObject({ ok: true, outcome: 'nothing', revision: 1, changes_left: 3 });
  });

  it('a failed prepare keeps the earlier draft usable; a new one replaces it under a new id', async () => {
    const w = await world();
    const first = await w.prepare(1);
    w.fs.put('menu.html', 'mío');
    await expect(w.prepare(2)).rejects.toMatchObject({ code: 'not_placeholder' });
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: true, state: 'failed', failed_action: 'prepare', draft_id: first.draft_id, request: REQ(1), last_request: REQ(2) });
    await expect(w.prepare(2)).rejects.toMatchObject({ code: 'prepare_failed' });
    w.fs.files.delete('menu.html');
    const third = await w.prepare(3);
    expect(third.draft_id).not.toBe(first.draft_id);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ state: 'ready', draft_id: third.draft_id, request: REQ(3) });
    await expect(w.revise(first, {})).rejects.toMatchObject({ code: 'draft_gone' });
  });

  it('answers working while a prepare runs, and failed when it was cut off', async () => {
    const w = await world();
    let during: Record<string, unknown> | undefined;
    w.during.run = async () => void (during ??= await w.form.preview(w.site, CLIENT));
    await w.prepare(1);
    expect(during).toMatchObject({ exists: false, state: 'working', last_request: REQ(1) });
    expect(during!.preview_url).toBeUndefined();
    await w.store.begin(w.site.id, w.serviceId, { kind: 'prepare', request: REQ(2), clientId: CLIENT }); // as a restart leaves it: working, nobody holds the lock
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: true, state: 'failed', failed_action: 'prepare', request: REQ(1), last_request: REQ(2) });
  });

  it('changes texts, cover and colour at once, and counts one change', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const c = await w.revise(d, { texts: [{ lang: 'es', slot: 'hero__title', text: 'Muebles con historia', follows_fact: false }, { lang: 'en', slot: 'hero__title', text: 'Furniture with history', follows_fact: false }], photo: w.r.loadTemplate('servicios').photos[0]!.id, color: '#1F3F6B' });
    expect(c).toMatchObject({ outcome: 'changed', revision: 2, changes_left: 2, changed: ['la foto de portada', 'el color', 'el título de la portada'] });
    expect(c.reply).toBe('Listo. Cambié la foto de portada, el color y el título de la portada.');
    expect(await w.page(c)).toContain('Muebles con historia');
    expect(await w.page(c, 'en/index.html')).toContain('Furniture with history');
    expect((c.facts as Facts).brand?.color).toBe('#1f3f6b');
    await expect(w.revise(d, {})).rejects.toMatchObject({ code: 'draft_changed' });
  });

  it('refuses invented facts, informal Spanish and markup, but takes what the owner says in the message', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const t = (text: string) => ({ texts: [{ lang: 'es', slot: 'hero__lead', text, follows_fact: false }] });
    expect(await w.revise(d, t('Más de 25 años de experiencia.'))).toMatchObject({ outcome: 'nothing', revision: 1, changes_left: 3 });
    expect(await w.revise(d, t('Contáctanos hoy.'))).toMatchObject({ outcome: 'nothing' });
    const c = await w.revise(d, t('Tenemos <b>parqueo</b> para 10 carros.'), 'ponga que tenemos parqueo para 10 carros');
    expect(c).toMatchObject({ outcome: 'changed', revision: 2 });
    expect(await w.page(c)).toContain('Tenemos parqueo para 10 carros.');
  });

  it('proposes facts, applies only the accepted ones and does not count them as a change', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const items = facts.items!.map((x, i) => (i === 0 ? { ...x, price: '₡20 000' } : { price: '', ...x }));
    const q = await w.revise(d, { facts: [{ path: 'contact.phone', value: '+50622223333' }], items_changed: true, items }, 'mi teléfono es 2222-3333 y la restauración vale 20 000');
    expect(q).toMatchObject({ outcome: 'confirm', revision: 1, changes_left: 3 });
    expect((q.proposed as { path: string }[]).map((p) => p.path)).toEqual(['contact.phone', 'items']);
    expect((q.proposed as { from: unknown; to: unknown }[])[0]).toMatchObject({ from: '+50600000011', to: '+50622223333' });
    expect((q.proposed as { to: unknown[] }[])[1]!.to).toHaveLength(3);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ revision: 1, proposal_id: q.proposal_id, proposed: q.proposed });
    const calls = w.seen.length;
    const c = await w.accept(q, ['contact.phone']);
    expect(c).toMatchObject({ outcome: 'changed', revision: 2, changes_left: 3, changed: ['el teléfono'] });
    expect(w.seen.length).toBe(calls);
    expect((c.facts as Facts).contact?.phone).toBe('+50622223333');
    expect((c.facts as Facts).items![0]!.price).toBeUndefined();
    await expect(w.accept({ ...c, proposal_id: q.proposal_id }, [])).rejects.toMatchObject({ code: 'draft_changed' });
  });

  it('refuses a phone, email or link that is not in the message', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const c = await w.revise(d, { facts: [{ path: 'contact.phone', value: '+50622223334' }, { path: 'contact.email', value: 'otro@example.com' }], social_changed: true, social: [{ network: 'instagram', url: 'https://www.instagram.com/otro' }] }, 'mi teléfono es 2222-3333');
    expect(c).toMatchObject({ outcome: 'nothing', revision: 1 });
    expect(await w.revise(d, { social_changed: true, social: [...facts.social!, { network: 'facebook', url: 'https://www.facebook.com/losrobles' }] }, 'agregue mi facebook: losrobles')).toMatchObject({ outcome: 'confirm' });
  });

  it('the rest of the message waits with the question; accept: [] still applies it', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const q = await w.revise(d, { facts: [{ path: 'location.address', value: 'Frente al parque' }], color: '#7a2e52' }, 'estamos frente al parque, y use color vino');
    expect(q).toMatchObject({ outcome: 'confirm', changes_left: 3 });
    const c = await w.accept(q, []);
    expect(c).toMatchObject({ outcome: 'changed', changes_left: 2, changed: ['el color'] });
    expect((c.facts as Facts).location).toEqual(facts.location);
    const q2 = await w.revise(c, { facts: [{ path: 'location.address', value: 'Frente al parque' }] }, 'estamos frente al parque');
    const c2 = await w.accept(q2, ['location.address']);
    expect((c2.facts as Facts).location).toEqual({ address: 'Frente al parque', area: 'Santa Ana' }); // the map point was the old address's
    expect(await w.accept({ ...(await w.revise(c2, { facts: [{ path: 'contact.email', value: '' }] }, 'quite el correo')) }, [])).toMatchObject({ outcome: 'nothing', revision: 3 });
  });

  it('a text that says an old fact is part of the question', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const t = await w.revise(d, { texts: [{ lang: 'es', slot: 'about__title', text: 'Un taller en Santa Ana', follows_fact: false }] });
    const q = await w.revise(t, { facts: [{ path: 'location.area', value: 'Escazú' }, { path: 'business.description', value: 'Reparamos muebles.' }] }, 'nos pasamos a Escazú; reparamos muebles');
    expect((q.proposed as { path: string }[]).map((p) => p.path)).toContain('texts.es.about.title');
    const c = await w.accept(q, ['location.area', 'business.description']); // the text is not accepted, but it would be wrong
    expect(await w.page(c)).not.toContain('Un taller en Santa Ana');
    expect(c.changed).toContain('los textos sobre el negocio');
  });

  it('stops at the included changes; corrections of facts and publishing still work', async () => {
    const w = await world({ changes: 1 });
    const d = await w.prepare(1);
    const c = await w.revise(d, { color: '#1f3f6b' });
    expect(c.changes_left).toBe(0);
    await expect(w.revise(c, { color: '#7a2e52' })).rejects.toMatchObject({ code: 'changes_used' });
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ state: 'ready', revision: 2, changes_left: 0 });
    const q = await w.revise(c, { facts: [{ path: 'contact.phone', value: '+50622223333' }], color: '#7a2e52' }, 'teléfono 2222 3333, y otro color');
    const c2 = await w.accept(q, ['contact.phone']);
    expect(c2).toMatchObject({ outcome: 'changed', changed: ['el teléfono'], changes_left: 0 });
    expect(await w.prepare(2)).toMatchObject({ changes_left: 0 }); // starting over gives no new changes
  });

  it('the cap on AI calls stops messages and leaves a plain prepare; the chat helpers keep their own cap', async () => {
    const w = await world({ maxCalls: 2 });
    const d = await w.prepare(1); // one call for the template, one claim for the texts
    expect(d.draft).toBe('ai');
    await expect(w.revise(d, { color: '#1f3f6b' })).rejects.toMatchObject({ code: 'cap' });
    expect(await w.prepare(2)).toMatchObject({ draft: 'plain' });
    const helper = { serviceId: w.serviceId, kind: 'parse' as const, provider: 'x', model: 'm', reservedUsd: 0.01, monthlyLimitUsd: 10_000, maxCalls: 1, maxUsd: 1 };
    expect((await w.ledger.claimHelper(helper)).ok).toBe(true);
    expect((await w.ledger.claimHelper(helper)).ok).toBe(false);
    expect((await w.ledger.claim({ serviceId: w.serviceId, staff: false, provider: 'x', model: 'm', reservedUsd: 0.01, monthlyLimitUsd: 10_000 })).ok).toBe(true); // nor the one draft
  });

  it('more items than a site takes: says the limit, and the rest of the message goes on', async () => {
    const w = await world();
    const items = Array.from({ length: 9 }, () => ({ name: 'Mesa', text: '', price: '' }));
    const d = await w.prepare(1);
    const n = await w.revise(d, { items_changed: true, items }, 'nueve mesas');
    expect(n).toMatchObject({ outcome: 'nothing', changes_left: 3 });
    expect(n.reply).toContain('hasta 8');
    const c = await w.revise(d, { color: '#1f3f6b', items_changed: true, items }, 'nueve mesas y azul');
    expect(c).toMatchObject({ outcome: 'changed', changed: ['el color'] });
    expect(c.reply).toContain('hasta 8');
    const other = await w.revise(c, { items_changed: true, items, not_done: 'No puedo agregar un formulario.' }, 'nueve mesas y un formulario');
    expect(other.reply).toMatch(/hasta 8.*formulario/);
    const eight = await w.revise(c, { items_changed: true, items: items.slice(1) }, 'ocho mesas');
    expect(eight).toMatchObject({ outcome: 'confirm' });
  });

  it('a list the site cannot take: texts and a description that speak of it are left out, the rest goes on', async () => {
    const w = await world({ changes: 6 });
    const own = { ...facts, languages: ['es'], items: undefined } as unknown as Facts;
    const d = await w.prepare(1, { facts: own });
    const items = ['Mesa', 'Silla', 'Biblioteca', 'Escritorio', 'Cama', 'Ropero', 'Banca', 'Perchero', 'Cuna'].map((name) => ({ name, text: '', price: '' }));
    const t = (slot: string, text: string, follows_fact = false) => ({ lang: 'es', slot, text, follows_fact });
    const list = { items_changed: true, items };
    const phone = { path: 'contact.phone', value: '+50622224444' };
    const n = await w.revise(d, { ...list, texts: [t('hero__lead', 'Conozca nuestros nueve productos.', true), t('about__title', 'Roperos y percheros')], facts: [{ path: 'business.description', value: 'Vendemos roperos y cunas.' }] }, 'vendemos nueve productos');
    expect(n).toMatchObject({ outcome: 'nothing', changes_left: 6 });
    expect(n.reply).toMatch(/hasta 8.*Si también pidió cambios en los textos/);
    // Texts that don't speak of the list, a new design and a new description are not lost.
    const q = await w.revise(d, { ...list, template: 'tienda', texts: [t('hero__title', 'Hecho con cariño')], facts: [{ path: 'business.description', value: 'Trabajamos por encargo.' }] }, 'nueve productos, otro diseño, título: Hecho con cariño. Trabajamos por encargo.');
    expect(q).toMatchObject({ outcome: 'confirm', proposed: [{ path: 'business.description' }] });
    expect(q.reply).toContain('hasta 8');
    expect(q.reply).not.toContain('Si también pidió');
    const c = await w.accept(q, ['business.description']);
    expect(c.changed).toEqual(expect.arrayContaining(['el diseño', 'la descripción', 'el título de la portada']));
    expect(await w.page(c)).toContain('Hecho con cariño');
    // The owner's own sentence follows the new phone instead of going back to plain wording.
    const own1 = await w.revise(c, { texts: [t('contact__lead', 'Con gusto le atendemos en el 2222-3333.')] }, 'ponga: Con gusto le atendemos en el 2222-3333.');
    const f = await w.accept(await w.revise(own1, { facts: [{ path: 'contact.phone', value: '+50622223333' }] }, 'teléfono 2222 3333'), ['contact.phone']);
    const p = await w.revise(f, { ...list, facts: [phone], texts: [t('contact__lead', 'Con gusto le atendemos en el 2222-4444.', true)] }, 'nueve productos y teléfono 2222 4444');
    expect(p.proposed).toEqual([expect.objectContaining({ path: 'contact.phone' }), expect.objectContaining({ path: 'texts.es.contact.lead', to: 'Con gusto le atendemos en el 2222-4444.' })]);
    // The same for a list that is refused for another reason.
    const long = await w.revise(f, { items_changed: true, items: [{ name: 'x'.repeat(400), text: '', price: '' }, items[0]], texts: [t('hero__lead', 'Vendemos dos cosas.', true)] }, 'vendemos dos cosas');
    expect(long).toMatchObject({ outcome: 'nothing' });
    expect(long.reply).toMatch(/la lista de productos o servicios/);
  });

  it('a list the site cannot take, in two languages: a text waits in both; plurals and hours are told apart', async () => {
    const w = await world({ changes: 6 });
    const d = await w.prepare(1, { facts: { ...facts, items: undefined } as unknown as Facts });
    const es = ['Paquete', 'Clase', 'Pan', 'Ropero', 'Cama', 'Cuna', 'Banca', 'Perchero', 'Escritorio'];
    const en = ['Package', 'Class', 'Bread', 'Wardrobe', 'Bed', 'Crib', 'Bench', 'Rack', 'Desk'];
    const list = { items_changed: true, items: es.map((name) => ({ name, text: '', price: '' })), items_second: en.map((name) => ({ name, text: '' })) };
    const t = (slot: string, a: string, b: string) => [{ lang: 'es', slot, text: a, follows_fact: false }, { lang: 'en', slot, text: b, follows_fact: false }];
    for (const [a, b] of [['Conozca nuestros paquetes.', 'See what we make.'], ['Conozca lo que hacemos.', 'See our cribs.'], ['Tenemos panes.', 'Come and see.'], ['Nuestros nueve productos.', 'See what we make.'], ['Conozca las nueve opciones de la casa.', 'See what we make.'], ['Conozca lo que hacemos.', 'Choose from nine products.']] as const) {
      expect(await w.revise(d, { ...list, texts: t('hero__lead', a, b) }, 'nueve productos'), a).toMatchObject({ outcome: 'nothing' });
    }
    const c = await w.revise(d, { ...list, texts: t('hero__lead', 'Le esperamos a las nueve todos los días.', 'Open from nine every day.') }, 'nueve productos, abrimos a las 9');
    expect(c).toMatchObject({ outcome: 'changed', changed: ['el texto de la portada'] });
    const eleven = { items_changed: true, items: [...list.items, { name: 'Mecedora', text: '', price: '' }, { name: 'Baúl', text: '', price: '' }] };
    expect(await w.revise(c, { ...eleven, texts: t('hero__lead', 'Le va a gustar.', 'Once here, you stay.') }, 'once productos')).toMatchObject({ outcome: 'changed' });
  });

  it('a list the site cannot take: the title and intro over the list wait too, unless the owner wrote them', async () => {
    const w = await world({ changes: 6 });
    const d = await w.prepare(1);
    const list = { items_changed: true, items: Array.from({ length: 9 }, (_, i) => ({ name: `Recorrido ${'abcdefghi'[i]}`, text: '', price: '' })) };
    const t = (slot: string, a: string, b: string, follows_fact = false) => [{ lang: 'es', slot, text: a, follows_fact }, { lang: 'en', slot, text: b, follows_fact }];
    // Nothing in them names the list or says how many.
    const n = await w.revise(d, { ...list, texts: [...t('services__title', 'Elija lo suyo', 'Choose yours'), ...t('services__lead', 'Con gusto le ayudamos.', 'We are happy to help.', true)] }, 'Show these nine tours');
    expect(n).toMatchObject({ outcome: 'nothing', changes_left: 6 });
    expect(n.reply).toMatch(/hasta 8.*Si también pidió cambios en los textos/);
    const c = await w.revise(d, { ...list, texts: [...t('services__title', 'Elija su próximo día', 'Choose your next day'), ...t('hero__lead', 'Con gusto le ayudamos.', 'We are happy to help.')] }, 'nueve recorridos y ponga de titulo: elija su proximo dia');
    expect(c).toMatchObject({ outcome: 'changed', changes_left: 5 });
    expect(await w.page(c)).toContain('Elija su próximo día');
    expect(c.reply).toContain('hasta 8');
    expect(c.reply).not.toContain('Si también pidió');
  });

  it('a list the site cannot take: the same in every design; the intro still follows a new name', async () => {
    const { r } = await world();
    const items = Array.from({ length: 9 }, (_, i) => ({ name: `Recorrido ${'abcdefghi'[i]}`, text: '', price: '' }));
    for (const [template, section] of [['general', 'offer'], ['servicios', 'services'], ['restaurante', 'menu'], ['tienda', 'products'], ['turismo', 'stays']] as const) {
      const own = r.validateFacts({ ...facts, template, languages: ['es'], photo: undefined });
      const read = (message: string, text: string, more: object = {}, given = {}) => readRevise(r, own, given, message, { items_changed: true, items, texts: [{ lang: 'es', slot: `${section}__title`, text, follows_fact: true }], ...more });
      expect(read('Ponga estos nueve recorridos', 'Elija lo suyo'), template).toMatchObject({ changes: { texts: [] }, proposed: [], waiting: { texts: true } });
      for (const [m, x] of [['y encima ponga: Elija lo suyo', 'Elija lo suyo'], ["y arriba 'Bienvenidos'", 'Bienvenidos'], ['Cambie los títulos: Lo nuestro', 'Lo nuestro']] as const) {
        expect(read(`Ponga estos nueve recorridos ${m}`, x), m).toMatchObject({ changes: { texts: [{ text: x }] } });
      }
      // A short title that is also in the message, without asking for a title.
      expect(read('Estos son mis servicios ahora', 'Mis servicios'), template).toMatchObject({ changes: { texts: [] }, waiting: { texts: true } });
      const named = read('Ahora se llama Casa Verde. Ponga estos nueve recorridos', 'Lo nuevo de Casa Verde', { facts: [{ path: 'business.name', value: 'Casa Verde' }] }, { es: { [`${section}.title`]: `Lo nuevo de ${facts.business.name}` } });
      expect(named.proposed, template).toContainEqual(expect.objectContaining({ path: `texts.es.${section}.title`, to: 'Lo nuevo de Casa Verde' }));
      expect(named.proposed.some((p) => 'plain' in p && p.path === `texts.es.${section}.title`)).toBe(false);
    }
  });

  it('a list the site cannot take with no changes left: does not ask for the texts again', async () => {
    const w = await world({ changes: 1 });
    const c = await w.revise(await w.prepare(1), { color: '#1f3f6b' });
    const items = Array.from({ length: 9 }, () => ({ name: 'Ropero', text: '', price: '' }));
    const n = await w.revise(c, { items_changed: true, items, texts: [{ lang: 'es', slot: 'hero__lead', text: 'Nueve roperos.', follows_fact: false }] }, 'nueve roperos');
    expect(n).toMatchObject({ outcome: 'nothing', changes_left: 0 });
    expect(n.reply).toContain('Ya usó los cambios incluidos');
    expect(n.reply).not.toContain('Si también pidió');
    const m = await w.revise(c, { items_changed: true, items, facts: [{ path: 'contact.phone', value: '+50688880000' }, { path: 'business.description', value: 'Vendemos roperos.' }] }, 'nueve roperos y otro teléfono');
    expect(m.reply).not.toContain('Ya usó los cambios incluidos');
    expect(m.reply).toMatch(/hasta 8.*No pude aplicar esto: el teléfono.*Si también pidió cambiar la descripción/);
  });

  it('names what was left out: several parts, part of a group, and next to what the model says itself', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const t = (lang: string, slot: string, text: string) => ({ lang, slot, text, follows_fact: false });
    const c = await w.revise(d, { color: '#1f3f6b', facts: [{ path: 'contact.phone', value: '+50688880000' }], not_done: 'No puedo agregar videos.', texts: [t('es', 'meta__title', 'Muebles a la medida'), t('es', 'meta__description', 'Muebles desde 1987.')] }, 'azul, un video, otro teléfono');
    expect(c.changed).toContain('el título y el resumen para Google');
    expect(c.reply).toContain('No puedo agregar videos. No pude aplicar esto: el teléfono y parte del título y del resumen para Google en español. Escríbamelo');
  });

  it('a text that could not be used: the reply names it, and its language when the other one worked', async () => {
    const w = await world();
    const d = await w.prepare(1);
    expect((d.facts as Facts).languages).toHaveLength(2);
    const t = (lang: string, text: string) => ({ lang, slot: 'hero__lead', text, follows_fact: false });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const c = await w.revise(d, { texts: [t('es', 'Muebles para su casa.'), t('en', 'Furniture since 1987.')] }, 'más corto');
    const lines = log.mock.calls.map(([l]) => String(l)).join('\n');
    log.mockRestore();
    expect(lines).toContain('"rejected":["texts.en.hero.lead: number"]');
    expect(lines).not.toContain('1987');
    expect(c).toMatchObject({ outcome: 'changed', changed: ['el texto de la portada'] });
    expect(c.reply).toContain('No pude aplicar esto: el texto de la portada en inglés. Escríbamelo de otra forma');
    const n = await w.revise(c, { texts: [t('es', 'Muebles desde 1987.'), t('en', 'Furniture since 1987.')] }, 'más corto');
    expect(n).toMatchObject({ outcome: 'nothing' });
    expect(n.reply).toContain('No pude aplicar esto: el texto de la portada. Escríbamelo');
  });

  it('no changes left, a new phone, a color and too many items: the question says both things that were not done', async () => {
    const w = await world({ changes: 1 });
    const c = await w.revise(await w.prepare(1), { color: '#1f3f6b' });
    const items = Array.from({ length: 9 }, () => ({ name: 'Mesa', text: '', price: '' }));
    const q = await w.revise(c, { facts: [{ path: 'contact.phone', value: '+50622223333' }], color: '#7a2e52', items_changed: true, items }, 'teléfono 2222 3333, otro color y nueve mesas');
    expect(q).toMatchObject({ outcome: 'confirm' });
    expect(q.reply).toContain('hasta 8');
    expect(q.reply).toContain('Ya usó los cambios incluidos');
  });

  it('no word about old texts when the message itself replaced them all', async () => {
    const w = await world({ maxCalls: 3 }); // nothing left to write new texts
    const own = { ...facts, languages: ['es'], items: undefined } as unknown as Facts;
    const d = await w.prepare(1, { facts: own });
    const value = 'Fabricamos sillas nuevas.';
    const texts = w.r.loadTemplate((d.facts as Facts).template).manifest.slots.map((x) => ({ lang: 'es', slot: x.id.replace(/\./g, '__'), text: 'Sillas nuevas', follows_fact: false }));
    const q = await w.revise(d, { template: 'tienda', texts, facts: [{ path: 'business.description', value }] }, value);
    const c = await w.accept(q, (q.proposed as { path: string }[]).map((p) => p.path));
    expect(c.reply).not.toContain('todavía pueden hablar');
  });

  it('another business and template without new texts: says that old texts may be left', async () => {
    const w = await world({ maxCalls: 3 }); // nothing left to write new texts
    const value = 'Fabricamos sillas nuevas.';
    const q = await w.revise(await w.prepare(1), { template: 'tienda', facts: [{ path: 'business.description', value }] }, value);
    const c = await w.accept(q, (q.proposed as { path: string }[]).map((p) => p.path));
    expect(c.reply).toContain('todavía pueden hablar de lo anterior');
  });

  it('another template without new texts does not say that they were written again', async () => {
    const w = await world({ maxCalls: 3 }); // template, texts and this message: nothing left to write new texts
    const c = await w.revise(await w.prepare(1), { template: 'tienda' }, 'hágalo como una tienda');
    expect((c.facts as Facts).template).toBe('tienda');
    expect(c.reply).toBe('Listo. Cambié el diseño.');
  });

  it('another template: new places get texts and texts asked for in the message win', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const c = await w.revise(d, { template: 'tienda', texts: [{ lang: 'es', slot: 'hero__title', text: 'Nuestra tienda', follows_fact: false }] }, 'hágalo como una tienda');
    expect((c.facts as Facts).template).toBe('tienda');
    expect(c.reply).toContain('textos nuevos');
    expect(await w.page(c)).toContain('Nuestra tienda');
    expect(await w.page(c)).toContain('Texto escrito para products');
  });

  it('publishes exactly the previewed files, once; a repeated call gets the first answer', async () => {
    const w = await world();
    const d = await w.revise(await w.prepare(1), { color: '#1f3f6b' });
    const files = await w.store.files(w.site.id, String(d.draft_id));
    const calls = w.seen.length;
    await expect(w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 })).rejects.toMatchObject({ code: 'draft_changed' });
    const answer = await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 2 });
    expect(answer).toMatchObject({ ok: true, release_number: 1, draft: 'ai', url: `https://${DOMAIN}/`, languages: ['es', 'en'] });
    expect(w.seen.length).toBe(calls);
    for (const [p, b] of files) expect((await w.fs.read(p)).equals(b), p).toBe(true);
    expect((await w.svc.classify(w.site, w.fs)).kind).toBe('starter_unchanged');
    expect(await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 2 })).toEqual(answer);
    expect(await w.core.listReleases(w.site.id)).toHaveLength(1);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: false, state: 'ready' });
  });

  it('refuses to publish over anything that changed on the site since the draft was made', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const go = () => w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    w.fs.put('menu.html', 'mío');
    await expect(go()).rejects.toMatchObject({ code: 'not_placeholder' });
    w.fs.files.delete('menu.html');
    await w.svc.publish({ site: w.site, fs: w.fs, facts }); // the old form published meanwhile
    await expect(go()).rejects.toMatchObject({ code: 'not_placeholder' });
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: true, draft_id: d.draft_id });
  });

  it('start live: a draft from the published facts and texts, without AI, the same as the live pages', async () => {
    const w = await world();
    const live = () => w.form.prepare({ site: w.site, withFs: w.withFs, clientId: CLIENT, request: REQ(9), choose: [] });
    await expect(live()).rejects.toMatchObject({ code: 'not_placeholder' });
    const d = await w.prepare(1);
    await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    const calls = w.seen.length;
    const l = await w.form.prepare({ site: w.site, withFs: w.withFs, clientId: CLIENT, request: REQ(10), choose: [] });
    expect(l).toMatchObject({ draft: 'live', revision: 1, design_updated: false, changes_left: 3, facts: d.facts });
    expect(w.seen.length).toBe(calls);
    for (const [p, b] of await w.store.files(w.site.id, String(l.draft_id))) expect((await w.fs.read(p)).equals(b), p).toBe(true);
    const c = await w.revise(l, { color: '#1f3f6b' });
    expect((await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(l.draft_id), revision: Number(c.revision) }))).toMatchObject({ release_number: 2 });
  });

  it('start live says when the templates changed since the publish', async () => {
    const w = await world();
    const d = await w.prepare(1);
    await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    const st = (await w.starter.get(w.site.id))!;
    const css = Object.keys(st.files).find((p) => p.endsWith('site.css'))!;
    w.fs.put(css, 'older design');
    const { sha256 } = await import('../../../src/deploy/core.js');
    await w.starter.put({ ...st, listing: undefined, files: { ...st.files, [css]: sha256(Buffer.from('older design')) } }, await w.starter.now());
    expect(await w.form.prepare({ site: w.site, withFs: w.withFs, clientId: CLIENT, request: REQ(3), choose: [] })).toMatchObject({ draft: 'live', design_updated: true });
  });

  it('start live: a photo the template no longer offers is replaced by one that fits the business, as in a publish', async () => {
    const w = await world();
    const d = await w.prepare(1);
    await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    const st = (await w.starter.get(w.site.id))!;
    await w.starter.put({ ...st, facts: { ...st.facts, template: 'general', photo: 'desk-lamp', business: { ...st.facts.business, name: 'Muebles Ejemplo' } } }, await w.starter.now());
    const l = await w.form.prepare({ site: w.site, withFs: w.withFs, clientId: CLIENT, request: REQ(3), choose: [] });
    expect((l.facts as Facts).photo).toBe('workshop-bench');
  });

  it('another template: a text the owner asked for earlier stays, and new places get new texts', async () => {
    const w = await world({ changes: 9 });
    const d = await w.revise(await w.prepare(1), { texts: [{ lang: 'es', slot: 'hero__lead', text: 'Muebles hechos con calma.', follows_fact: false }] }, 'ponga: Muebles hechos con calma');
    const c = await w.revise(d, { template: 'tienda' }, 'hágalo como una tienda');
    expect(c).toMatchObject({ outcome: 'changed' });
    expect(String(c.reply)).toContain('textos nuevos');
    const page = await w.page(c);
    expect(page).toContain('Muebles hechos con calma.');
    expect(page).toContain('Texto escrito para products');
  });

  it('another template: the wording of the items stays', async () => {
    const w = await world({ changes: 9 });
    const second = facts.items!.map((_, i) => ({ name: ['Large tables', 'Benches', 'Stools', 'Shelves'][i % 4]!, text: 'Exactly as the owner says it' }));
    const items = facts.items!.map((x, i) => (i ? x : { ...x, name: 'Mesas grandes' })).map((x) => ({ name: x.name, text: x.text ?? '', price: x.price ?? '' }));
    const q = await w.revise(await w.prepare(1), { template: 'tienda', items_changed: true, items, items_second: second }, 'hágalo como una tienda y ponga Mesas grandes');
    const c = await w.accept(q, (q.proposed as { path: string }[]).map((p) => p.path));
    expect(await w.page(c, 'en/index.html')).toContain('Exactly as the owner says it');
  });

  it('another template and another business in one message: nothing of the old one stays', async () => {
    const w = await world({ changes: 9 });
    const own = { ...facts, languages: ['es'], items: undefined, business: { ...facts.business, name: 'Taller', description: 'Reparamos camas viejas.' } } as unknown as Facts;
    const d = await w.revise(await w.prepare(1, { facts: own }), { texts: [{ lang: 'es', slot: 'hero__lead', text: 'Dejamos las camas viejas como nuevas.', follows_fact: false }] });
    expect(await w.page(d)).toContain('camas viejas como nuevas');
    const value = 'Fabricamos sillas nuevas.';
    // The newly written cover text is refused (it has a number that is in no fact): the old one must not come back.
    w.say.texts = { hero__lead: 'Más de 987 sillas.' };
    const q = await w.revise(d, { template: 'tienda', facts: [{ path: 'business.description', value }] }, `Ya no reparamos camas. ${value} Otro diseño.`);
    const c = await w.accept(q, (q.proposed as { path: string }[]).map((p) => p.path));
    expect(await w.page(c)).not.toContain('camas');
    expect(await w.page(c)).not.toContain('987');
    expect(await w.page(c)).toContain('Texto escrito para about');
  });

  it('another template with a new description: accepted plain wording does not replace the newly written text', async () => {
    const w = await world({ changes: 9 });
    const own = { ...facts, languages: ['es'], business: { ...facts.business, description: 'Reparamos camas viejas en Alajuela.' } } as Facts;
    const old = 'Reparamos camas viejas en Alajuela con cuidado.';
    const d = await w.revise(await w.prepare(1, { facts: own }), { texts: [{ lang: 'es', slot: 'about__body', text: old, follows_fact: false }] });
    expect(await w.page(d)).toContain(old);
    const value = 'Fabricamos sillas y mesas a la medida para casas, oficinas y restaurantes de todo el Valle Central. También arreglamos muebles antiguos con cuidado y paciencia.';
    const q = await w.revise(d, { template: 'tienda', facts: [{ path: 'business.description', value }] }, value);
    expect(q).toMatchObject({ outcome: 'confirm' });
    const c = await w.accept(q, (q.proposed as { path: string }[]).map((p) => p.path));
    expect(c).toMatchObject({ outcome: 'changed' });
    const page = await w.page(c);
    expect(page.split('<main')[1]).not.toContain('También arreglamos'); // the AI wrote cover and "about" for the new template
    expect(page).toContain('Texto escrito para about');
    expect(page).not.toContain(old);
  });

  it('a draft made for one client is not shown to, changed or published by another', async () => {
    const w = await world();
    const d = await w.prepare(1, { clientId: 45 });
    expect(await w.form.preview(w.site, 45)).toMatchObject({ exists: true });
    expect(await w.form.preview(w.site, 46)).toEqual({ ok: true, exists: false, state: 'ready' });
    await expect(w.form.revise({ site: w.site, clientId: 46, draftId: String(d.draft_id), revision: 1, lang: 'es', message: 'x' })).rejects.toMatchObject({ code: 'draft_gone' });
    await expect(w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: 46, draftId: String(d.draft_id), revision: 1 })).rejects.toMatchObject({ code: 'draft_gone' });
  });

  it('a terminate or owner change while a prepare runs leaves no draft behind', async () => {
    const w = await world();
    w.during.run = async () => {
      w.during.run = undefined;
      await new Promise((ok) => setTimeout(ok, 5));
      await w.forget(w.serviceId);
    };
    await expect(w.prepare(1)).rejects.toMatchObject({ code: 'site_frozen' });
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: false });
  });

  it('a declined question is closed: it does not come back after a reload', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const q = await w.revise(d, { facts: [{ path: 'location.address', value: 'Frente al parque' }] }, 'estamos frente al parque');
    expect(q.draft_expires_at).toBeTruthy();
    expect(await w.accept(q, [])).toMatchObject({ outcome: 'nothing', reply: 'Dejé todo como estaba.', draft_expires_at: expect.anything() });
    const p = await w.form.preview(w.site, CLIENT);
    expect(p).toMatchObject({ exists: true, revision: 1 });
    expect(p).not.toHaveProperty('proposal_id');
    await expect(w.accept(q, ['location.address'])).rejects.toMatchObject({ code: 'draft_changed' });
  });

  it('a text that says a proposed value waits for the answer too, even when the AI did not mark it', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const q = await w.revise(d, { facts: [{ path: 'location.area', value: 'Heredia' }], texts: [{ lang: 'es', slot: 'hero__title', text: 'Muebles en Heredia', follows_fact: false }] }, 'ahora estamos en Heredia');
    expect((q.proposed as { path: string }[]).map((p) => p.path)).toEqual(['location.area', 'texts.es.hero.title']);
    const c = await w.accept(q, []);
    expect(c.outcome).toBe('nothing');
    expect(await w.page(d)).not.toContain('Heredia');
  });

  it('a new template with a new fact: the title asked for in the same message stays', async () => {
    const w = await world();
    const q = await w.revise(await w.prepare(1), { template: 'tienda', facts: [{ path: 'location.area', value: 'Heredia' }], texts: [{ lang: 'es', slot: 'hero__title', text: 'Muebles en Heredia', follows_fact: false }] }, 'hágalo tienda, título Muebles en Heredia, nos pasamos a Heredia');
    const c = await w.accept(q, (q.proposed as { path: string }[]).map((p) => p.path));
    expect(await w.page(c)).toContain('Muebles en Heredia');
  });

  it('item translations pass the same checks as every text', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const items = [{ name: 'Camas', text: '', price: '' }];
    const ask = (second: unknown[]) => w.revise(d, { items_changed: true, items, items_second: second }, 'solo hacemos camas');
    expect(await w.page(await w.accept(await ask([{ name: 'Beds', text: 'Call 8888-7777' }]), ['items']), 'en/index.html')).not.toContain('8888');
    const w2 = await world();
    const q = await w2.revise(await w2.prepare(1), { items_changed: true, items, items_second: [{ name: 'Beds', text: '' }] }, 'solo hacemos camas');
    expect(await w2.page(await w2.accept(q, ['items']), 'en/index.html')).toContain('Beds');
  });

  it('with no changes left: item names keep their translation, and the reply says what was not changed', async () => {
    const w = await world({ changes: 1 });
    const c = await w.revise(await w.prepare(1), { color: '#1f3f6b' });
    const q = await w.revise(c, { items_changed: true, items: [{ name: 'Camas', text: '', price: '' }], items_second: [{ name: 'Beds', text: '' }], color: '#7a2e52' }, 'solo hacemos camas, y otro color');
    expect(q.reply).toContain('Ya usó los cambios incluidos');
    const c2 = await w.accept(q, ['items']);
    expect(await w.page(c2, 'en/index.html')).toContain('Beds');
    expect((c2.facts as Facts).brand?.color).toBe('#1f3f6b');
  });

  it('another template: a language whose texts failed is kept, and only the applied photo is mentioned', async () => {
    const w = await world();
    const d = await w.prepare(1);
    w.during.run = async (r) => {
      if (r.lang === 'en') throw new Error('down');
    };
    const c = await w.revise(d, { template: 'tienda', photo: w.r.loadTemplate('servicios').photos.find((p) => !w.r.loadTemplate('tienda').photos.some((q) => q.id === p.id))!.id }, 'hágalo como una tienda, con otra foto');
    expect(c.languages).toEqual(['es', 'en']);
    expect(await w.page(c, 'en/index.html')).toContain('Written text for hero');
    expect(c.changed).toEqual(['el diseño']);
  });

  it('an AI answer that cannot be read changes nothing', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const odd = { toString: null };
    w.say.raw = { texts: [{ lang: odd, slot: odd, text: odd }], facts: [{ path: odd, value: odd }], social_changed: true, social: [{ network: odd, url: odd }], items_changed: true, items: [{ name: odd }], not_done: odd };
    expect(await w.revise(d, {})).toMatchObject({ outcome: 'nothing', revision: 1 });
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ state: 'ready' });
  });

  it('a slow change never replaces a newer draft', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const cur = (await w.store.get(w.site.id))!.draft!;
    const files = await w.store.files(w.site.id, cur.draftId);
    const { expiresAt: _e, ...draft } = cur;
    const c = await w.revise(d, { color: '#1f3f6b' });
    expect(await w.store.save(w.site.id, w.serviceId, { ...draft, revision: 2 }, files, await w.starter.now())).toBe(false);
    await w.prepare(2);
    expect(await w.store.save(w.site.id, w.serviceId, { ...draft, revision: 3 }, files, await w.starter.now())).toBe(false);
    expect(await w.store.save(w.site.id, w.serviceId, { ...draft, revision: 1 }, files, await w.starter.now())).toBe(false);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ request: REQ(2), revision: 1 });
    expect(c.revision).toBe(2);
  });

  it('a publish whose note fails is still a publish', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const real = w.store.published.bind(w.store);
    let tries = 0;
    w.store.published = async (...a) => {
      if (tries++ === 0) throw new Error('down');
      return real(...a);
    };
    const go = () => w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    const first = await go();
    expect(first).toMatchObject({ ok: true, release_number: 1 });
    expect(await go()).toEqual(first);
    expect(tries).toBe(2);
  });

  it('a publish that could not be noted at all: trying again gives its answer, without a second release', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const real = w.store.published.bind(w.store);
    w.store.published = async () => {
      throw new Error('down');
    };
    const go = () => w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    const first = await go();
    w.store.published = real;
    expect(await go()).toEqual(first);
    expect(await w.core.listReleases(w.site.id)).toHaveLength(1);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: false, state: 'ready' });
  });

  it('two equal publish calls: the one that comes second to the lock gets the first one\'s answer', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const call = (withFs: WithFs) => w.form.publishDraft({ site: w.site, withFs, clientId: CLIENT, draftId: String(d.draft_id), revision: 1 });
    let first: Record<string, unknown> | undefined;
    const second = await call(async (fn) => {
      first = await call(w.withFs); // finishes after the second looked for an earlier answer, and before it has the lock
      return w.withFs(fn);
    });
    expect(first).toMatchObject({ ok: true, release_number: 1 });
    expect(second).toEqual(first);
    expect(await w.core.listReleases(w.site.id)).toHaveLength(1);
  });

  it('a prepare that lost its lock saves nothing once a change or a publish came after it', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const { expiresAt: _e, ...draft } = (await w.store.get(w.site.id))!.draft!;
    const files = await w.store.files(w.site.id, draft.draftId);
    const late = async (n: number) => w.store.save(w.site.id, w.serviceId, { ...draft, draftId: randomUUID(), request: REQ(n), revision: 1 }, files, await w.starter.now());
    const lost = (n: number) => w.store.begin(w.site.id, w.serviceId, { kind: 'prepare', request: REQ(n), clientId: CLIENT });
    await lost(2);
    const c = await w.revise(d, { color: '#1f3f6b' });
    expect(await late(2)).toBe(false);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ draft_id: d.draft_id, revision: 2 });
    await lost(3);
    await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(c.draft_id), revision: 2 });
    expect(await late(3)).toBe(false);
    expect(await w.form.preview(w.site, CLIENT)).toMatchObject({ exists: false, state: 'ready' });
    // An older call that ends late says nothing about the running one, and a late change does not get in its way.
    const now = await w.prepare(4);
    const old = (await w.store.get(w.site.id))!.draft!;
    await lost(5);
    await w.store.end(w.site.id, 'ready', { kind: 'prepare', request: REQ(3), clientId: CLIENT });
    await w.store.end(w.site.id, 'failed', { kind: 'revise' });
    expect(await w.store.save(w.site.id, w.serviceId, { ...old, revision: 2 }, files, await w.starter.now())).toBe(false);
    expect(await w.store.ask(w.site.id, String(now.draft_id), 1, null)).toBeNull();
    expect(await w.store.get(w.site.id)).toMatchObject({ callKind: 'prepare', callState: 'working', lastRequest: REQ(5) });
    expect(await late(5)).toBe(true); // still the newest call
  });

  it('an accepted text does not bring in a value that was declined', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const t = (slot: string, text: string) => ({ lang: 'es', slot, text, follows_fact: true });
    const q = await w.revise(d, { facts: [{ path: 'location.area', value: 'Escazú' }, { path: 'contact.phone', value: '+50622223333' }], texts: [t('about__title', 'Un taller en Escazú'), t('contact__lead', 'Llame al 2222-3333.')] }, 'nos pasamos a Escazú y el teléfono es 2222-3333');
    const c = await w.accept(q, ['contact.phone', 'texts.es.about.title', 'texts.es.contact.lead']);
    expect((c.facts as Facts).location).toEqual(facts.location);
    expect(await w.page(c)).not.toContain('Escazú');
    expect(await w.page(c)).toContain('Llame al 2222-3333.');
    expect(c.changed).not.toContain('los textos sobre el negocio');
    expect(c.reply).toContain('Como no confirmó todos los datos, no cambié los textos sobre el negocio en español.');
  });

  it('another template: takes a cover only that one has, and does not claim texts it has no place for', async () => {
    const w = await world();
    const d = await w.prepare(1);
    const ids = (t: string) => w.r.loadTemplate(t).photos.map((p) => p.id);
    const slots = (t: string) => w.r.loadTemplate(t).manifest.slots.map((s) => s.id);
    const photo = ids('restaurante').filter((x) => !ids('servicios').includes(x)).at(-1)!;
    const gone = slots('servicios').find((x) => x.startsWith('services.') && !slots('restaurante').includes(x))!;
    const no = await w.revise(d, { photo });
    expect(no).toMatchObject({ outcome: 'nothing' }); // this template does not offer it
    expect(no.reply).toBe('Este diseño no tiene esa foto.');
    const c = await w.revise(d, { template: 'restaurante', photo, texts: [{ lang: 'es', slot: gone.replace('.', '__'), text: 'Con gusto', follows_fact: false }] }, 'hágalo como un restaurante');
    expect(c.facts).toMatchObject({ template: 'restaurante', photo });
    expect(c.changed).toEqual(['el diseño', 'la foto de portada']);
    expect(c.reply).toContain('El diseño nuevo no tiene un lugar para los textos de servicios.');
  });

  it('an unchanged list is not asked about', async () => {
    const w = await world();
    const d = await w.prepare(1);
    expect(await w.revise(d, { social_changed: true, social: facts.social })).toMatchObject({ outcome: 'nothing' });
  });

  it('texts accepted with new facts stay and are published; a text that still says the old fact is not offered', async () => {
    const w = await world();
    const week = ['mon', 'tue', 'wed', 'thu', 'fri'];
    const base = { ...facts, contact: { ...facts.contact, phone: '+50622223333' }, hours: [{ days: week, open: '09:00', close: '17:00' }] } as Facts;
    const d = await w.prepare(1, { facts: base });
    const text = (slot: string, t: string) => ({ lang: 'es', slot, text: t, follows_fact: true });
    // New closing time: "9" is an old hour and a new one.
    const q = await w.revise(d, { hours_changed: true, hours: [{ days: week, open: '09:00', close: '18:00' }], texts: [text('contact__lead', 'Abierto de 9 a 6.'), text('hero__lead', 'Abierto de 9 a 5.')] }, 'cerramos a las 6');
    expect((q.proposed as { path: string }[]).map((p) => p.path)).toEqual(['hours', 'texts.es.contact.lead']);
    const a = await w.accept({ ...d, ...q }, ['hours', 'texts.es.contact.lead']);
    expect(await w.page(a)).toContain('Abierto de 9 a 6.');
    // A new phone and, in the same message, a number that is in no fact.
    const q2 = await w.revise(a, { facts: [{ path: 'contact.phone', value: '+50622224444' }], texts: [text('contact__lead', 'Llame al 2222-4444. Tenemos 10 parqueos.')] }, 'mi teléfono es 2222-4444 y tenemos 10 parqueos');
    const b = await w.accept({ ...a, ...q2 }, ['contact.phone', 'texts.es.contact.lead']);
    expect(await w.page(b)).toContain('Tenemos 10 parqueos.');
    // Later, with another phone, the text with numbers is offered in plain wording.
    const q3 = await w.revise(b, { facts: [{ path: 'contact.phone', value: '+50622225555' }] }, 'mi teléfono es 2222-5555');
    expect((q3.proposed as { path: string }[]).map((p) => p.path)).toContain('texts.es.contact.lead');
    await w.form.publishDraft({ site: w.site, withFs: w.withFs, clientId: CLIENT, draftId: String(b.draft_id), revision: Number(b.revision) });
    expect((await w.fs.read('index.html')).toString()).toContain('Tenemos 10 parqueos.');
  });

  it('is not available without a number of included changes', async () => {
    const w = await world({ changes: 0 });
    await expect(w.prepare(1)).rejects.toMatchObject({ code: 'not_available' });
  });
}
