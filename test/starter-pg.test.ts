import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { siteSetupKey } from '../src/auth/sitesetup.js';
import { b64url, hmac } from '../src/crypto.js';
import { migrate } from '../src/db/migrate.js';
import { SiteRepo } from '../src/sites.js';
import { starterSiteEndpoint } from '../src/starter/endpoint.js';
import { SupportLog } from '../src/db/support.js';
import { PgDraftLedger } from '../src/starter/budget.js';
import { PgStarterStore, pgServiceLock, StarterError } from '../src/starter/site.js';
import type { Facts } from '../src/starter/templates.js';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:devonly@127.0.0.1:54329/connector';
const schema = `t_${randomBytes(6).toString('hex')}`;
let pool: pg.Pool;

beforeAll(async () => {
  const admin = new pg.Pool({ connectionString: DB });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: DB, options: `-c search_path=${schema}` });
  await migrate(pool);
});
afterAll(async () => {
  await pool.end(); // waits for queries still running: dropping the schema under one can deadlock
  const admin = new pg.Pool({ connectionString: DB });
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

const facts = { version: 1, template: 'general', languages: ['es'], business: { name: 'Soda La Ceiba' } } as Facts;
const claim = (l: PgDraftLedger, serviceId: number, reservedUsd = 0.1, staff = false, monthlyLimitUsd = 20) => l.claim({ serviceId, staff, provider: 'anthropic', model: 'm', reservedUsd, monthlyLimitUsd });

describe('starter_drafts (Postgres)', () => {
  it('one claim per service and staff flag, even in parallel; real cost replaces the reservation', async () => {
    const l = new PgDraftLedger(pool);
    await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, 100, 'b.example', 'h', 'u', 'x')`, [randomUUID()]);
    const out = await Promise.all([1, 2, 3].map(() => claim(l, 100)));
    expect(out.filter((c) => c.ok)).toHaveLength(1);
    expect(out.filter((c) => !c.ok && c.reason === 'used')).toHaveLength(2);
    expect((await claim(l, 100, 0.1, true)).ok).toBe(true);
    const id = (out.find((c) => c.ok) as { id: string }).id;
    expect(await l.monthSpend()).toBeCloseTo(0.2, 6);
    await l.finish(id, { outcome: 'ai', costUsd: 0.03, inputTokens: 1000, outputTokens: 1300, slots: { es: { 'hero.title': 'Hola' } }, facts });
    expect(await l.monthSpend()).toBeCloseTo(0.13, 6);
    expect(await l.get(100, false)).toEqual({ outcome: 'ai', slots: { es: { 'hero.title': 'Hola' } }, facts });
  });

  it('settles a claim left pending by a crash as failed at its reservation', async () => {
    const l = new PgDraftLedger(pool);
    const c = await claim(l, 150, 0.2);
    expect(c.ok).toBe(true);
    await pool.query(`UPDATE starter_drafts SET created_at = now() - interval '1 hour' WHERE service_id = 150`);
    await claim(l, 151);
    expect((await pool.query('SELECT outcome, cost_usd::float AS c FROM starter_drafts WHERE service_id = 150')).rows[0]).toEqual({ outcome: 'failed', c: 0.2 });
  });

  it('refuses a claim that would pass the monthly limit, under the lock', async () => {
    const l = new PgDraftLedger(pool);
    const spent = await l.monthSpend();
    const out = await Promise.all([201, 202, 203].map((s) => claim(l, s, 1, false, spent + 2)));
    expect(out.filter((c) => c.ok)).toHaveLength(2);
    expect(out.find((c) => !c.ok)).toMatchObject({ ok: false, reason: 'monthly_limit' });
  });
});

describe('a forget during an in-flight draft or publish', () => {
  const addSite = async (serviceId: number) => {
    const site = randomUUID();
    await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, $2, $3, 'h', 'u', 'x')`, [site, serviceId, `s${serviceId}.example`]);
    return site;
  };
  const state = (site: string, serviceId: number) => ({ siteId: site, serviceId, template: 'general', facts, given: { es: { a: 'b' } }, files: {}, releaseId: randomUUID(), releaseNumber: 1 });

  it('terminate: the late draft and publish writes do not bring the texts back', async () => {
    const site = await addSite(800);
    const l = new PgDraftLedger(pool);
    const s = new PgStarterStore(pool);
    const startedAt = await s.now();
    const c = await claim(l, 800);
    await pool.query(`UPDATE sites SET status = 'frozen' WHERE service_id = 800`);
    await s.forgetService(800);
    if (c.ok) await l.finish(c.id, { outcome: 'ai', costUsd: 0.01, inputTokens: 1, outputTokens: 1, slots: { es: { a: 'b' } }, facts });
    expect(await l.get(800, false)).toEqual({ outcome: 'ai', slots: null, facts: null }); // counted, texts not kept
    expect(await s.put(state(site, 800), startedAt)).toBe(false);
    expect(await s.get(site)).toBeNull();
  });

  it('owner change: nothing of the old owner\'s draft or publish is kept for the new owner', async () => {
    const site = await addSite(801);
    const l = new PgDraftLedger(pool);
    const s = new PgStarterStore(pool);
    const startedAt = await s.now();
    const c = await claim(l, 801);
    await s.forgetService(801, { releaseDraft: true }); // revoke: the site stays active
    if (c.ok) await l.finish(c.id, { outcome: 'ai', costUsd: 0.01, inputTokens: 1, outputTokens: 1, slots: { es: { a: 'b' } }, facts });
    expect((await pool.query('SELECT slots, facts FROM starter_drafts WHERE service_id = 801')).rows[0]).toEqual({ slots: null, facts: null });
    expect(await s.put(state(site, 801), startedAt)).toBe(false);
    expect(await s.get(site)).toBeNull();
    // A publish the new owner starts afterwards saves as usual.
    expect(await s.put(state(site, 801), await s.now())).toBe(true);
  });

  it('suspend (no forget): the publish that went live still records its state, so the site stays updatable', async () => {
    const site = await addSite(802);
    const s = new PgStarterStore(pool);
    const startedAt = await s.now();
    await pool.query(`UPDATE sites SET status = 'frozen' WHERE service_id = 802`);
    expect(await s.put(state(site, 802), startedAt)).toBe(true);
    expect(await s.get(site)).not.toBeNull();
  });

  it('keeps the listing with the state; a later full check records one only for the same release', async () => {
    const site = await addSite(804);
    const s = new PgStarterStore(pool);
    const st = state(site, 804);
    await s.put(st, await s.now());
    expect((await s.get(site))!.listing).toBeUndefined();
    await s.saveListing(site, randomUUID(), { 'index.html': '1|2026-01-01T00:00:01.000Z' });
    expect((await s.get(site))!.listing).toBeUndefined();
    await s.saveListing(site, st.releaseId, { 'index.html': '1|2026-01-01T00:00:01.000Z' });
    expect((await s.get(site))!.listing).toEqual({ 'index.html': '1|2026-01-01T00:00:01.000Z' });
    await s.put({ ...st, listing: { 'index.html': '2|2026-01-01T00:00:02.000Z' } }, await s.now());
    expect((await s.get(site))!.listing).toEqual({ 'index.html': '2|2026-01-01T00:00:02.000Z' });
  });

  it('a late write waits for a forget that holds the service lock, then sees it', async () => {
    const site = await addSite(803);
    const s = new PgStarterStore(pool);
    const startedAt = await s.now();
    const c = await pool.connect();
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(727006, 803)');
    await c.query("INSERT INTO starter_forgets (service_id, at) VALUES (803, clock_timestamp())");
    const write = s.put(state(site, 803), startedAt);
    await new Promise((ok) => setTimeout(ok, 100));
    await c.query('COMMIT');
    c.release();
    expect(await write).toBe(false);
  });
});

describe('helper calls (Postgres)', () => {
  it('count against the per-service cap and the month, never as the service\'s draft', async () => {
    const l = new PgDraftLedger(pool);
    const h = (reserved = 0.01) => l.claimHelper({ serviceId: 700, kind: 'parse', provider: 'openai', model: 'm', reservedUsd: reserved, monthlyLimitUsd: 1000, maxCalls: 2, maxUsd: 0.05 });
    expect((await h()).ok).toBe(true);
    expect((await h()).ok).toBe(true);
    expect(await h()).toEqual({ ok: false, reason: 'service_cap' });
    expect((await claim(l, 700)).ok).toBe(true); // the draft is still available
    expect(await l.get(700, false)).toMatchObject({ outcome: 'pending' });
    const dollars = await l.claimHelper({ serviceId: 701, kind: 'suggest', provider: 'openai', model: 'm', reservedUsd: 0.06, monthlyLimitUsd: 1000, maxCalls: 5, maxUsd: 0.05 });
    expect(dollars).toEqual({ ok: false, reason: 'service_cap' });
  });
});

describe('starter_sites (Postgres)', () => {
  it('stores, replaces and forgets a service\'s starter state', async () => {
    const site = randomUUID();
    await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, 300, 'a.example', 'h', 'u', 'x')`, [site]);
    const s = new PgStarterStore(pool);
    const state = { siteId: site, serviceId: 300, template: 'general', facts, given: {}, files: { 'index.html': 'abc' }, releaseId: randomUUID(), releaseNumber: 1 };
    await s.put(state, await s.now());
    await s.put({ ...state, releaseNumber: 2 }, await s.now());
    expect(await s.get(site)).toEqual({ ...state, releaseNumber: 2 });
    const l = new PgDraftLedger(pool);
    const c = await claim(l, 300);
    if (c.ok) await l.finish(c.id, { outcome: 'ai', costUsd: 0.01, inputTokens: 1, outputTokens: 1, slots: { es: { a: 'b' } }, facts });
    // Terminated: state and texts go, but the one draft stays used (a re-created service gets no second draft).
    await s.forgetService(300);
    expect(await s.get(site)).toBeNull();
    expect(await l.get(300, false)).toEqual({ outcome: 'ai', slots: null, facts: null });
    expect(await claim(l, 300)).toMatchObject({ ok: false, reason: 'used' });
    // Owner change: released, so the new owner can get a draft; the cost still counts toward the month.
    await s.forgetService(300, { releaseDraft: true });
    expect(await l.get(300, false)).toBeNull();
    expect((await claim(l, 300)).ok).toBe(true);
  });

  it('one starter publish per service at a time', async () => {
    const lock = pgServiceLock(DB, pool);
    let release!: () => void;
    const held = lock(400, () => new Promise<void>((ok) => (release = ok)));
    await vi.waitFor(() => expect(release).toBeDefined(), 4000);
    expect(await lock.isHeld(400)).toBe(true);
    expect(await lock.isHeld(401)).toBe(false);
    await expect(lock(400, async () => 1)).rejects.toBeInstanceOf(StarterError);
    expect(await lock(401, async () => 2)).toBe(2);
    release();
    await held;
    expect(await lock.isHeld(400)).toBe(false);
    expect(await lock(400, async () => 3)).toBe(3);
  });

  it('a dropped lock connection is noticed and does not stop the process', async () => {
    const lock = pgServiceLock(DB, pool);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const after = await lock(450, async (held) => {
      expect(held()).toBe(true);
      await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = 727005 AND objid = 450`);
      await vi.waitFor(() => expect(held()).toBe(false), 4000);
      return held();
    });
    expect(after).toBe(false);
    expect(err.mock.calls.some(([l]) => String(l).includes('starter_lock_lost'))).toBe(true);
    err.mockRestore();
    expect(await lock(450, async () => 1)).toBe(1);
  });

  it('caps concurrent starter publishes', async () => {
    const lock = pgServiceLock(DB, pool, 2);
    const gates: (() => void)[] = [];
    const running = [500, 501].map((id) => lock(id, () => new Promise<void>((ok) => gates.push(ok))));
    await vi.waitFor(() => expect(gates).toHaveLength(2), 4000);
    await expect(lock(502, async () => 1)).rejects.toMatchObject({ code: 'busy' });
    expect(await lock.isHeld(502)).toBe(false); // checks are not counted against the cap
    gates.forEach((g) => g());
    await Promise.all(running);
    expect(await lock(502, async () => 2)).toBe(2);
  });

  it('accepts the new support record kinds', async () => {
    new SupportLog(pool).record({ kind: 'starter_budget', ok: true, error: 'warn: 16.00 of 20.00 USD this month' });
    await new Promise((ok) => setTimeout(ok, 100));
    expect((await pool.query(`SELECT count(*)::int AS n FROM support_events WHERE kind = 'starter_budget'`)).rows[0].n).toBe(1);
  });
});

describe('the stored folder layout (Postgres)', () => {
  it('a check changes it only when the call sends one', async () => {
    const id = randomUUID();
    const confirmed = new Date('2026-01-02T03:04:05.000Z');
    await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc, kind, protected_dirs, layout_checked_at) VALUES ($1, 950, 's950.example', 'h', 'u', 'x', 'main', '{tienda,blog}', $2)`, [id, confirmed]);
    const seen: string[][] = [];
    const key = randomBytes(32);
    const service = { reusedCheck: async (site: { protectedDirs: string[] }) => (seen.push(site.protectedDirs), { kind: 'placeholder' }) };
    const app = express();
    const handler = starterSiteEndpoint({ pool, sites: new SiteRepo(pool, randomBytes(32)), reqKey: key, renderer: {}, service } as never);
    app.post('/', express.raw({ type: 'application/json' }), (req, res, next) => void handler(req, res).catch(next));
    const server = app.listen(0);
    const check = async (registration: object) => {
      const raw = JSON.stringify({ at: Math.floor(Date.now() / 1000), nonce: randomUUID(), service_id: 950, action: 'check', registration: { account_id: 950, domain: 's950.example', ...registration } });
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crs-signature': b64url(hmac(key, raw)) }, body: raw });
      expect(await res.json()).toMatchObject({ ok: true, state: 'placeholder' });
      return (await pool.query('SELECT kind, protected_dirs, layout_checked_at FROM sites WHERE id = $1', [id])).rows[0];
    };
    try {
      expect(await check({ kind: 'main' })).toEqual({ kind: 'main', protected_dirs: ['tienda', 'blog'], layout_checked_at: confirmed });
      // New login details for a known site don't change its kind or folders either.
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', siteSetupKey(key), iv);
      const ct = Buffer.concat([c.update(JSON.stringify({ ftp_host: 'h.example', ftp_user: 'crsconnect@s950.example', ftp_password: 'fake-password-for-this-test' })), c.final()]);
      const site_setup = `v1.${b64url(iv)}.${b64url(ct)}.${b64url(c.getAuthTag())}`;
      expect(await check({ kind: 'subdomain', site_setup })).toEqual({ kind: 'main', protected_dirs: ['tienda', 'blog'], layout_checked_at: confirmed });
      expect((await pool.query('SELECT ftp_user FROM sites WHERE id = $1', [id])).rows[0].ftp_user).toBe('crsconnect@s950.example');
      const sent = await check({ kind: 'main', protected_dirs: ['tienda'] });
      expect(sent.protected_dirs).toEqual(['tienda']);
      expect(sent.layout_checked_at.getTime()).toBeGreaterThan(confirmed.getTime());
      // The check itself reads the site with the stored list.
      expect(seen).toEqual([['tienda', 'blog'], ['tienda', 'blog'], ['tienda']]);
    } finally {
      server.close();
    }
  });
});
