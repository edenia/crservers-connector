import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { b64url, hmac } from '../src/crypto.js';
import { cleanup } from '../src/db/cleanup.js';
import { migrate } from '../src/db/migrate.js';
import { PreviewService } from '../src/preview/preview.js';
import type { Site, SiteRepo } from '../src/sites.js';
import { PgDraftLedger } from '../src/starter/budget.js';
import { STARTER_BODY_LIMIT, starterSiteEndpoint } from '../src/starter/endpoint.js';
import { PgStarterStore, pgServiceLock } from '../src/starter/site.js';
import { loadRenderer } from '../src/starter/templates.js';
import type { StarterForm } from '../src/starter/wizard.js';
import { newId, PgFormStore, type FormDraft } from '../src/starter/wizardstore.js';
import { CLIENT, DOMAIN, facts, formSuite, REQ } from './fixtures/starter/formsuite.js';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:devonly@127.0.0.1:54329/connector';
const schema = `t_${randomBytes(6).toString('hex')}`;
let pool: pg.Pool;
let preview: PreviewService;
let server: ReturnType<express.Express['listen']>;
const live: string[] = [];

beforeAll(async () => {
  const admin = new pg.Pool({ connectionString: DB });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: DB, options: `-c search_path=${schema}` });
  await migrate(pool);
  const app = express();
  app.use('/p', (req, res, next) => void preview.handle(req, res).catch(next));
  server = app.listen(0);
  const sites = { byId: async (id: string) => (await pool.query('SELECT id, service_id AS "serviceId", domain, status FROM sites WHERE id = $1', [id])).rows[0] } as unknown as SiteRepo;
  preview = new PreviewService(pool, sites, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, async (url) => {
    live.push(url);
    return new Response('live');
  }, 'https://clients.example');
});
afterAll(async () => {
  server.close();
  await pool.end();
  const admin = new pg.Pool({ connectionString: DB });
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

const addSite = async (s: { id: string; serviceId: number }) => void (await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, $2, $3, 'h', 'u', 'x')`, [s.id, s.serviceId, DOMAIN]));

describe('website form drafts (Postgres)', () => {
  formSuite(async () => {
    const starter = new PgStarterStore(pool);
    return { store: new PgFormStore(pool), starter, ledger: new PgDraftLedger(pool), lock: pgServiceLock(DB, pool), addSite, forget: (id) => starter.forgetService(id), link: (s, d, l) => preview.createFormLink(s, d, l) };
  });

  async function draft(serviceId: number, content = '<html><head></head><body class="x"><a href="/en/">EN</a></body></html>') {
    const site = randomUUID();
    await addSite({ id: site, serviceId });
    const store = new PgFormStore(pool);
    const starter = new PgStarterStore(pool);
    await store.begin(site, serviceId, { kind: 'prepare', request: REQ(1), clientId: CLIENT });
    const d: FormDraft = { draftId: newId(), request: REQ(1), clientId: CLIENT, revision: 1, facts, given: {}, kind: 'plain', designUpdated: false, baseRelease: '', changesUsed: 0 };
    expect(await store.save(site, serviceId, d, new Map([['index.html', Buffer.from(content)], ['old.txt', Buffer.from('x')]]), await starter.now())).toBe(true);
    return { site, store, starter, d, url: (await preview.createFormLink(site, d.draftId)).url };
  }

  it('shows the draft with its banner on top, and never the live site for what the draft lacks', async () => {
    const { store, starter, site, d, url } = await draft(9001);
    const html = await (await fetch(url, { headers: { 'accept-language': 'en' } })).text();
    expect(html).toMatch(/<body class="x"><div style="display:flex/);
    expect(html).toContain('BORRADOR'); // the site's language, not the browser's
    expect(html).not.toContain('clients.example'); // not known to be a tab of its own
    // Asked from an English page: its language. In a tab of its own, a way back; in the editing page's frame, none.
    const en = (await preview.createFormLink(site, d.draftId, 'en')).url;
    const open = async (dest: string) => (await fetch(en, { headers: { 'sec-fetch-dest': dest } })).text();
    expect(await open('document')).toContain('href="https://clients.example/index.php?cmd=crsconnect&amp;action=starter&amp;service=9001&amp;edit=1&amp;step=preview"');
    expect(await open('document')).toContain('DRAFT');
    expect(await open('iframe')).not.toContain('clients.example');
    expect(html).toContain('/p/');
    live.length = 0;
    expect((await fetch(`${url}menu.html`)).status).toBe(404);
    expect(live).toEqual([]);
    // A new revision shows under the same link, and files it no longer has are gone.
    await store.begin(site, 9001, { kind: 'revise' });
    expect(await store.save(site, 9001, { ...d, revision: 2 }, new Map([['index.html', Buffer.from('<body>dos</body>')]]), await starter.now())).toBe(true);
    expect(await (await fetch(url)).text()).toContain('dos');
    expect((await fetch(`${url}old.txt`)).status).toBe(404);
  });

  it('a link stops working when the draft is replaced, forgotten or expired; the page is in the site\'s language, or in both', async () => {
    const a = await draft(9002);
    await a.store.begin(a.site, 9002, { kind: 'prepare', request: REQ(1), clientId: CLIENT });
    await a.store.save(a.site, 9002, { ...a.d, draftId: newId() }, new Map([['index.html', Buffer.from('nuevo')]]), await a.starter.now());
    const replaced = await fetch(a.url);
    expect(replaced.status).toBe(404);
    const both = await replaced.text();
    expect(both).toContain('Esta vista previa ya no está disponible');
    expect(both).toContain('This preview is no longer available');

    const b = await draft(9003);
    await b.starter.forgetService(9003, { releaseDraft: true });
    expect((await fetch(b.url)).status).toBe(404);
    expect((await pool.query('SELECT count(*)::int n FROM starter_preview_files WHERE site_id = $1', [b.site])).rows[0].n).toBe(0);

    const c = await draft(9004);
    await pool.query(`UPDATE preview_links SET expires_at = now() - interval '1 minute' WHERE site_id = $1`, [c.site]);
    const known = await (await fetch(c.url, { headers: { 'accept-language': 'en' } })).text();
    expect(known).toContain('Esta vista previa ya no está disponible');
    expect(known).not.toContain('no longer available');
  });

  it('a save that started before a forget brings nothing back, and expired drafts are cleaned up with their files', async () => {
    const a = await draft(9005);
    const startedAt = await a.starter.now();
    await a.starter.forgetService(9005);
    await a.store.begin(a.site, 9005, { kind: 'prepare', request: REQ(2), clientId: CLIENT });
    expect(await a.store.save(a.site, 9005, a.d, new Map([['index.html', Buffer.from('x')]]), startedAt)).toBe(false);
    expect((await a.store.get(a.site))?.draft).toBeUndefined();

    const b = await draft(9006);
    await pool.query(`UPDATE starter_previews SET expires_at = now() - interval '1 minute' WHERE site_id = $1`, [b.site]);
    expect(await b.store.get(b.site)).toBeNull();
    expect((await fetch(b.url)).status).toBe(404);
    expect((await cleanup(pool)).starter_previews).toBe(1);
    expect((await pool.query('SELECT count(*)::int n FROM starter_preview_files WHERE site_id = $1', [b.site])).rows[0].n).toBe(0);
  });

  it('assistant drafts and their links work as before next to form drafts', async () => {
    const site = randomUUID();
    await addSite({ id: site, serviceId: 9007 });
    const id = randomUUID();
    await pool.query(`INSERT INTO drafts (id, site_id, created_at, expires_at, version, base, start_fingerprints, early_conflicts) VALUES ($1, $2, now(), now() + interval '1 day', 0, '{}', '{}', '[]')`, [id, site]);
    await pool.query(`INSERT INTO draft_files (draft_id, path, deleted, sha256, content) VALUES ($1, 'index.html', false, 'x', $2)`, [id, Buffer.from('<body>asistente</body>')]);
    const { url } = await preview.createLink(id, site);
    const html = await (await fetch(url)).text();
    expect(html).toContain('asistente');
    expect(html).toContain('position:fixed');
    live.length = 0;
    expect(await (await fetch(`${url}other.txt`)).text()).toBe('live');
    expect(live).toHaveLength(1);
  });
});

describe('website form calls over HTTP', () => {
  it('checks each call\'s fields and passes them on; the log never has the message', async () => {
    const KEY = randomBytes(32);
    const got: Record<string, unknown>[] = [];
    const take = (name: string) => async (i: Record<string, unknown>) => {
      got.push({ name, ...i, site: undefined, withFs: undefined });
      return { ok: true, revision: 1 };
    };
    const form = { prepare: take('prepare'), revise: take('revise'), publishDraft: take('publishDraft'), preview: async (_s: Site, clientId?: number) => ({ ok: true, exists: false, clientId }) } as unknown as StarterForm;
    const site = { id: 's', serviceId: 1, domain: DOMAIN, status: 'active', kind: 'main', protectedDirs: [] } as unknown as Site;
    const app = express();
    const handler = starterSiteEndpoint({ pool, reqKey: KEY, renderer: await loadRenderer(), sites: { byAccount: async (_s: number, domain: string) => (domain === DOMAIN ? site : undefined) } as unknown as SiteRepo, service: {} as never, openFs: async () => ({}) as never, form });
    app.post('/', express.raw({ type: 'application/json', limit: STARTER_BODY_LIMIT }), (req, res, next) => void handler(req, res).catch(next));
    const s = app.listen(0);
    const call = async (body: Record<string, unknown>) => {
      const raw = JSON.stringify({ at: Math.floor(Date.now() / 1000), nonce: randomUUID(), service_id: 1, registration: { account_id: 1, domain: DOMAIN }, ...body });
      const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crs-signature': b64url(hmac(KEY, raw)) }, body: raw });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    try {
      for (const bad of [
        { action: 'prepare', facts }, { action: 'prepare', facts, request: 'XYZ' }, { action: 'prepare', facts, request: REQ(1), choose: ['html'] }, { action: 'prepare', request: REQ(1), start: 'now' },
        { action: 'revise', draft_id: 'd', revision: 1 }, { action: 'revise', draft_id: 'd', revision: 1, message: 'x'.repeat(1001) }, { action: 'revise', draft_id: 'd', revision: 1, proposal_id: 'p' }, { action: 'revise', message: 'x' },
        { action: 'publish_draft', draft_id: 'd' },
      ]) expect((await call({ client_id: 45, ...bad })).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
      // A draft is only for the client it was made for: a call that doesn't say who that is is refused.
      for (const client_id of [undefined, '45', 0, 4.5, null]) for (const ok of [{ action: 'preview' }, { action: 'prepare', request: REQ(1), start: 'live' }, { action: 'publish_draft', draft_id: 'd', revision: 2 }, { action: 'revise', draft_id: 'd', revision: 2, message: 'x' }]) expect((await call({ ...ok, client_id })).status, `${ok.action} ${client_id}`).toBe(400);
      expect(got).toEqual([]);
      expect((await call({ action: 'prepare', client_id: 45, request: REQ(1), facts: { ...facts, languages: ['fr'] } })).json).toMatchObject({ error: 'bad_facts' });
      expect((await call({ action: 'prepare', request: REQ(1), start: 'live', client_id: 45 })).status).toBe(200);
      expect((await call({ action: 'revise', client_id: 45, draft_id: 'd', revision: 2, message: 'quite el secreto', lang: 'en' })).status).toBe(200);
      expect((await call({ action: 'revise', client_id: 45, draft_id: 'd', revision: 2, proposal_id: 'p', accept: [] })).status).toBe(200);
      expect((await call({ action: 'publish_draft', client_id: 45, draft_id: 'd', revision: 2 })).status).toBe(200);
      expect((await call({ action: 'preview', client_id: 45 })).json).toMatchObject({ exists: false, clientId: 45 });
      expect((await call({ action: 'preview', client_id: 45, registration: { account_id: 1, domain: 'otro.example' } })).json).toEqual({ ok: true, exists: false, state: 'ready' });
      expect(got).toMatchObject([
        { name: 'prepare', request: REQ(1), clientId: 45, choose: [] }, { name: 'revise', draftId: 'd', revision: 2, lang: 'en', message: 'quite el secreto' },
        { name: 'revise', proposalId: 'p', accept: [] }, { name: 'publishDraft', clientId: 45, draftId: 'd', revision: 2 },
      ]);
      expect(got[0]).not.toHaveProperty('facts');
      expect(lines.join('\n')).not.toContain('secreto');
    } finally {
      spy.mockRestore();
      s.close();
    }
  });
});
