import { createCipheriv, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { siteSetupKey } from '../src/auth/sitesetup.js';
import { b64url, hmac } from '../src/crypto.js';
import { DeployCore } from '../src/deploy/core.js';
import { MemorySiteFs } from '../src/deploy/sitefs.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';
import type { Site } from '../src/sites.js';
import { MemoryDraftLedger } from '../src/starter/budget.js';
import { StarterDrafter } from '../src/starter/draft.js';
import { StarterHelpers } from '../src/starter/helpers.js';
import { MAX_STARTER_FTP, starterSiteEndpoint, STARTER_BODY_LIMIT, withSiteFs } from '../src/starter/endpoint.js';
import { MemoryStarterStore, memoryServiceLock, StarterSiteService } from '../src/starter/site.js';
import { loadRenderer, type Renderer } from '../src/starter/templates.js';
import { flatSkeletonFiles, fullSkeletonFiles } from './fixtures/skeleton.js';

const KEY = randomBytes(32);
const DOMAIN = 'tallerlosrobles.example';
const facts = JSON.parse(readFileSync(new URL('../vendor/site-templates/fixtures/general-full.json', import.meta.url), 'utf8'));
const FTP_PASSWORD = 'fake-ftp-password-for-the-log-test';

function seal(obj: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', siteSetupKey(KEY), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return `v1.${b64url(iv)}.${b64url(ct)}.${b64url(c.getAuthTag())}`;
}

/** In-memory stand-ins for the nonce table and the site registry. */
class FakeSites {
  sites = new Map<string, Site & { ftpUser?: string }>();
  async upsertSetup(i: { serviceId: number; domain: string; kind?: Site['kind']; ftpUser: string }) {
    const s: Site & { ftpUser?: string } = { id: `site-${i.serviceId}`, serviceId: i.serviceId, domain: i.domain, kind: i.kind ?? 'main', status: 'active', approveEveryPublish: false, protectedDirs: [], layoutCheckedAt: null, ftpUser: i.ftpUser };
    this.sites.set(`${i.serviceId} ${i.domain}`, s);
    return s;
  }
  async byAccount(serviceId: number, domain?: string) {
    return this.sites.get(`${serviceId} ${domain}`);
  }
  layouts: string[][] = [];
  async setLayout(_id: string, _kind: string, dirs: string[]) {
    this.layouts.push(dirs);
  }
  async byService(serviceId: number) {
    return [...this.sites.values()].filter((x) => x.serviceId === serviceId);
  }
}

let opened = 0;
let closed = 0;
let r: Renderer;
let base = '';
let server: ReturnType<express.Express['listen']>;
let fs: MemorySiteFs;
let sites: FakeSites;
const nonces = new Set<string>();
const support: unknown[] = [];

beforeAll(async () => {
  r = await loadRenderer();
  const core = new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore() });
  const ledger = new MemoryDraftLedger();
  const drafter = new StarterDrafter({ renderer: r, ledger, provider: null, settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
  const service = new StarterSiteService({ renderer: r, core, drafter, ledger, store: new MemoryStarterStore(), lock: memoryServiceLock() });
  sites = new FakeSites();
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      const n = String(params[0]);
      if (nonces.has(n)) return { rowCount: 0, rows: [] };
      nonces.add(n);
      return { rowCount: 1, rows: [] };
    },
  };
  // Helpers with a stub provider: answers hours or a description depending on the request.
  const helperProvider = {
    name: 'openai' as const,
    model: 'test-model',
    call: async (q: { schema: { properties: Record<string, unknown> } }) => ({
      json: 'hours' in q.schema.properties ? { hours: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], open: '08:00', close: '17:00' }] } : { description: 'Reparamos muebles de madera.' },
      inputTokens: 100,
      outputTokens: 20,
    }),
  };
  const helpers = new StarterHelpers({ renderer: r, ledger, provider: helperProvider as never, settings: { enabled: true, maxOutputTokens: 500, timeoutMs: 2000, maxCallsPerService: 3, maxUsdPerService: 0.5, monthlyUsd: 10, priceInPerMTok: 2, priceOutPerMTok: 10 } });
  const handler = starterSiteEndpoint({ pool: pool as never, sites: sites as never, reqKey: KEY, renderer: r, service, helpers, openFs: async () => {
    opened++;
    // The same in-memory site each time; only the close is counted (one wrapper per open, never nested).
    const f = fs;
    return new Proxy(f, { get: (t, k) => (k === 'close' ? async () => void closed++ : Reflect.get(t, k, t)) });
  }, support: { record: (e) => void support.push(e) } });
  const app = express();
  app.post('/client-area/starter-site', express.raw({ type: 'application/json', limit: STARTER_BODY_LIMIT }), (req, res, next) => void handler(req, res).catch(next));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  fs = new MemorySiteFs(fullSkeletonFiles(DOMAIN));
});

let seq = 0;
async function call(body: Record<string, unknown>, opts: { sign?: boolean; at?: number } = {}) {
  const raw = JSON.stringify({ at: opts.at ?? Math.floor(Date.now() / 1000), nonce: `nonce-${Date.now()}-${seq++}`, ...body });
  const res = await fetch(`${base}/client-area/starter-site`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(opts.sign === false ? {} : { 'x-crs-signature': b64url(hmac(KEY, raw)) }) },
    body: raw,
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null, raw };
}

const setup = () => seal({ ftp_host: 'iwx41.crservers.com', ftp_user: `crsconnect@${DOMAIN}`, ftp_password: FTP_PASSWORD });

describe('POST /client-area/starter-site', () => {
  it('refuses unsigned, stale and replayed requests', async () => {
    expect((await call({ service_id: 15 }, { sign: false })).status).toBe(401);
    expect((await call({ service_id: 15 }, { at: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    const first = await call({ service_id: 15, facts, registration: { domain: DOMAIN, site_setup: setup() } });
    expect(first.status).toBe(200);
    const again = await fetch(`${base}/client-area/starter-site`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crs-signature': b64url(hmac(KEY, first.raw)) }, body: first.raw });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ ok: false, error: 'replay' });
  });

  it('registers the site from the sealed setup and publishes; answers in the contract shape', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    const res = await call({ service_id: 16, facts, registration: { domain: DOMAIN, kind: 'main', site_setup: setup() } });
    spy.mockRestore();
    expect(res.status).toBe(200);
    // No AI key here: plain substitution, so only the main language is published.
    expect(res.json).toEqual({ ok: true, release_id: expect.any(String), release_number: 1, draft: 'plain', url: `https://${DOMAIN}/`, languages: ['es'] });
    expect((await sites.byAccount(16, DOMAIN))?.ftpUser).toBe(`crsconnect@${DOMAIN}`);
    expect(fs.text('index.html')).toContain('Taller Los Robles');
    const all = lines.join('\n');
    expect(all).not.toContain(FTP_PASSWORD);
    expect(all).not.toContain('Taller Los Robles');
  });

  it('answers 409 not_placeholder for a site in use, and 400 bad_facts for invalid facts', async () => {
    fs.put('menu.html', 'mío');
    const busy = await call({ service_id: 17, facts, registration: { domain: DOMAIN, site_setup: setup() } });
    expect(busy.status).toBe(409);
    expect(busy.json).toMatchObject({ ok: false, error: 'not_placeholder' });
    const bad = await call({ service_id: 17, facts: { ...facts, languages: ['fr'] }, registration: { domain: DOMAIN } });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, error: 'bad_facts' });
  });

  it('answers registration_failed without a registered site or with a broken setup', async () => {
    const none = await call({ service_id: 18, facts, registration: { domain: DOMAIN } });
    expect(none.json).toMatchObject({ ok: false, error: 'registration_failed' });
    const broken = await call({ service_id: 18, facts, registration: { domain: DOMAIN, site_setup: 'v1.x.y.z' } });
    expect(broken.json).toMatchObject({ ok: false, error: 'registration_failed' });
  });

  it('check: unknown before registration, placeholder, starter_unchanged with details, changed after an edit', async () => {
    const reg = (extra: Record<string, unknown> = {}) => ({ account_id: 30, domain: DOMAIN, kind: 'main', protected_dirs: [], ...extra });
    expect((await call({ service_id: 30, client_id: 45, action: 'check', registration: reg() })).json).toEqual({ ok: true, state: 'unknown' });
    expect((await call({ service_id: 30, client_id: 45, action: 'check', registration: reg({ site_setup: setup() }) })).json).toEqual({ ok: true, state: 'placeholder' });
    const pub = await call({ service_id: 30, client_id: 45, action: 'publish', facts, registration: reg() });
    expect(pub.status).toBe(200);
    const c = await call({ service_id: 30, action: 'check', registration: reg() });
    expect(c.json).toMatchObject({ ok: true, state: 'starter_unchanged', release_id: pub.json!.release_id, release_number: 1, url: `https://${DOMAIN}/`, template: 'general', draft: 'plain', languages: ['es'], photo: expect.any(String) });
    expect(fs.text('index.html')).toContain('Taller Los Robles'); // check publishes nothing
    fs.put('index.html', 'mi propio sitio');
    // A check reuses its answer for a short while (CHECK_REUSE_MS); past it, the edit shows.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    expect((await call({ service_id: 30, action: 'check', registration: reg() })).json).toEqual({ ok: true, state: 'changed' });
    clock.mockRestore();
  });

  it('a fresh account with the flat skeleton (2026-12-01) is a placeholder and publishes', async () => {
    fs = new MemorySiteFs(flatSkeletonFiles(DOMAIN));
    const reg = { account_id: 40, domain: DOMAIN, kind: 'main', protected_dirs: [], site_setup: setup() };
    expect((await call({ service_id: 40, action: 'check', registration: reg })).json).toEqual({ ok: true, state: 'placeholder' });
    const pub = await call({ service_id: 40, action: 'publish', facts, registration: { ...reg, site_setup: undefined } });
    expect(pub.status).toBe(200);
    expect([...fs.files.keys()].filter((p) => p.startsWith('crservers-welcome-') || p.startsWith('index.html.'))).toEqual([]);
  });

  it('refuses a registration for another service and an unknown action', async () => {
    expect((await call({ service_id: 31, action: 'check', registration: { account_id: 99, domain: DOMAIN } })).status).toBe(400);
    expect((await call({ service_id: 31, action: 'delete', registration: { domain: DOMAIN } })).status).toBe(400);
  });

  it('suggest and parse: one free answer in, a fact field out, no site access', async () => {
    const reg = { account_id: 50, domain: DOMAIN };
    const s = await call({ service_id: 50, action: 'suggest', lang: 'es', text: 'Reparamos muebles de madera viejos.', name: 'Taller', registration: reg });
    expect(s.json).toEqual({ ok: true, description: 'Reparamos muebles de madera.', outcome: 'ai' });
    const p = await call({ service_id: 50, action: 'parse', lang: 'es', field: 'hours', text: 'lunes a viernes de 8 a 5', registration: reg });
    expect(p.json).toEqual({ ok: true, hours: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], open: '08:00', close: '17:00' }], outcome: 'ai' });
    // The cap is 3 calls: the third still answers, the fourth is refused and the client area continues without it.
    const capped = await call({ service_id: 50, action: 'parse', lang: 'es', field: 'hours', text: 'lunes de 8 a 5', registration: reg });
    expect(capped.json).toMatchObject({ ok: true, outcome: 'ai' });
    expect((await call({ service_id: 50, action: 'parse', lang: 'es', field: 'hours', text: 'x', registration: reg })).json).toEqual({ ok: true, outcome: 'service_cap' });
    expect((await call({ service_id: 50, action: 'parse', lang: 'fr', field: 'hours', text: 'x', registration: reg })).status).toBe(400);
    expect((await call({ service_id: 50, action: 'parse', lang: 'es', field: 'menu', text: 'x', registration: reg })).status).toBe(400);
    expect((await call({ service_id: 50, action: 'suggest', lang: 'es', text: 'x', registration: reg })).status).toBe(400);
  });

  it('helpers answer off for a known suspended service, and refuse a name that is only markup', async () => {
    await sites.upsertSetup({ serviceId: 51, domain: DOMAIN, ftpUser: 'u' });
    (await sites.byAccount(51, DOMAIN))!.status = 'frozen';
    const reg = { account_id: 51, domain: DOMAIN };
    expect((await call({ service_id: 51, action: 'parse', lang: 'es', field: 'hours', text: 'de 8 a 5', registration: reg })).json).toEqual({ ok: true, outcome: 'off' });
    // Also when the request names a domain of the service that isn't registered (another of its sites is frozen).
    expect((await call({ service_id: 51, action: 'parse', lang: 'es', field: 'hours', text: 'de 8 a 5', registration: { account_id: 51, domain: 'otro.example' } })).json).toEqual({ ok: true, outcome: 'off' });
    expect((await call({ service_id: 52, action: 'suggest', lang: 'es', text: 'Reparamos muebles.', name: '<b></b>', registration: { account_id: 52, domain: DOMAIN } })).json).toEqual({ ok: true, description: null, outcome: 'rejected' });
  });

  it('closes the FTP connection after every check and publish, refused ones included (incident 2026-12-23)', async () => {
    const reg = { account_id: 60, domain: DOMAIN, site_setup: setup() };
    const before = { opened, closed };
    await call({ service_id: 60, action: 'check', registration: reg });
    await call({ service_id: 60, action: 'publish', facts, registration: reg });
    fs.put('mio.html', 'x');
    expect((await call({ service_id: 60, action: 'publish', facts, registration: reg })).json).toMatchObject({ error: 'not_placeholder' });
    expect(opened - before.opened).toBe(3);
    expect(closed - before.closed).toBe(3);
  });

  it('a repeat check within the reuse window opens no FTP connection', async () => {
    const reg = { account_id: 61, domain: DOMAIN, site_setup: setup() };
    await call({ service_id: 61, action: 'check', registration: reg });
    const before = opened;
    expect((await call({ service_id: 61, action: 'check', registration: reg })).json).toMatchObject({ ok: true });
    expect(opened).toBe(before);
  });

  it('caps the starter calls holding an FTP connection at once', async () => {
    const gates: (() => void)[] = [];
    const slow = { openFs: async () => ({ close: async () => undefined }) as never };
    const held = Array.from({ length: MAX_STARTER_FTP }, () => withSiteFs(slow, 's', () => new Promise<void>((ok) => gates.push(ok))));
    await new Promise((ok) => setTimeout(ok, 10));
    await expect(withSiteFs(slow, 's', async () => 1)).rejects.toMatchObject({ code: 'busy' });
    gates.forEach((g) => g());
    await Promise.all(held);
    expect(await withSiteFs(slow, 's', async () => 2)).toBe(2);
  });

  it('website form drafts: not_available here (not switched on), whatever the call', async () => {
    const reg = { account_id: 70, domain: DOMAIN, site_setup: setup() };
    for (const action of ['prepare', 'revise', 'preview', 'publish_draft']) {
      const res = await call({ service_id: 70, action, facts, registration: reg });
      expect(res.status).toBe(409);
      expect(res.json).toMatchObject({ ok: false, error: 'not_available' });
    }
  });

  it('keeps the stored folder layout when a call does not send one', async () => {
    const reg = { account_id: 71, domain: DOMAIN, kind: 'main' };
    await call({ service_id: 71, action: 'check', registration: { ...reg, protected_dirs: ['tienda'], site_setup: setup() } });
    expect(sites.layouts.at(-1)).toEqual(['tienda']);
    const n = sites.layouts.length;
    await call({ service_id: 71, action: 'check', registration: reg });
    await call({ service_id: 71, facts, registration: reg });
    expect(sites.layouts).toHaveLength(n);
    // An empty list that is sent is an answer: no other sites.
    await call({ service_id: 71, action: 'check', registration: { ...reg, protected_dirs: [] } });
    expect(sites.layouts).toHaveLength(n + 1);
    expect(sites.layouts.at(-1)).toEqual([]);
  });

  it('refuses a missing domain or service', async () => {
    expect((await call({ facts, registration: {} })).status).toBe(400);
    expect((await call({ service_id: -1, facts, registration: { domain: DOMAIN } })).status).toBe(400);
    expect((await call({ service_id: 19, facts, registration: { domain: 'bad domain' } })).status).toBe(400);
  });
});
