import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientAreaEvents } from '../src/auth/events.js';
import { b64url, hmac } from '../src/crypto.js';
import { cleanup } from '../src/db/cleanup.js';
import { migrate } from '../src/db/migrate.js';
import { PgBlobStore, PgReleaseStore } from '../src/deploy/pgstores.js';
import { SiteRepo } from '../src/sites.js';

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

const days = (n: number) => `now() - interval '${n} days'`;

describe('retention cleanup', () => {
  it('removes only what is past its period', async () => {
    const site = randomUUID();
    await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, 1, 'a.example', 'h', 'u', 'x')`, [site]);
    await pool.query(`INSERT INTO oauth_clients (client_id, info, source) VALUES ('c', '{}', 'dcr')`);
    const grant = async (revokedDaysAgo: number | null) => {
      const id = randomUUID();
      await pool.query(`INSERT INTO grants (id, client_id, account_holder_id, site_id, permission, scopes, resource, revoked_at) VALUES ($1, 'c', 1, $2, 'publish', '{site}', 'r', ${revokedDaysAgo === null ? 'NULL' : days(revokedDaysAgo)})`, [id, site]);
      await pool.query(`INSERT INTO tokens (token_hash, kind, grant_id, client_id, expires_at, revoked_at) VALUES ($1, 'refresh', $2, 'c', now() + interval '30 days', ${revokedDaysAgo === null ? 'NULL' : days(revokedDaysAgo)})`, [randomBytes(8).toString('hex'), id]);
      return id;
    };
    const oldRevoked = await grant(120);
    const recentRevoked = await grant(10);
    const active = await grant(null);
    await pool.query(`INSERT INTO tokens (token_hash, kind, grant_id, client_id, expires_at) VALUES ('expired', 'access', $1, 'c', ${days(3)})`, [active]);
    await pool.query(`INSERT INTO audit_log (site_id, client_id, action, at) VALUES ($1, 'c', 'publish', ${days(400)}), ($1, 'c', 'publish', ${days(30)})`, [site]);
    await pool.query(`INSERT INTO feedback (ref, kind, message, site_id, service_id, domain, client_id, at) VALUES ('OLDREF', 'idea', 'old', $1, 1, 'a.example', 'c', ${days(366)}), ('NEWREF', 'bug', 'new', $1, 1, 'a.example', 'c', ${days(364)})`, [site]);
    await pool.query(`INSERT INTO support_events (kind, tool, service_id, at) VALUES ('tool_call', 'list_files', 1, ${days(31)}), ('tool_call', 'list_files', 1, ${days(29)})`);
    const draft = (exp: string) => pool.query(`INSERT INTO drafts (id, site_id, created_at, expires_at, version, base, start_fingerprints, early_conflicts) VALUES ($1, $2, now(), ${exp}, 0, '{}', '{}', '[]')`, [randomUUID(), site]);
    await draft(days(2));
    await draft(`now() + interval '1 day'`);
    await pool.query(`INSERT INTO client_area_events (nonce, service_id, event, received_at) VALUES ('old', 1, 'suspend', ${days(2)}), ('new', 1, 'suspend', now())`);

    const counts = await cleanup(pool);
    expect(counts).toMatchObject({ grants: 1, tokens_revoked: 1, tokens_expired: 1, audit_log: 1, drafts: 1, client_area_events: 1, support_events: 1, feedback: 1 });
    expect((await pool.query('SELECT ref FROM feedback')).rows).toEqual([{ ref: 'NEWREF' }]);
    expect((await pool.query('SELECT count(*)::int n FROM support_events')).rows[0].n).toBe(1);

    const grants = (await pool.query('SELECT id FROM grants ORDER BY id')).rows.map((r) => r.id).sort();
    expect(grants).toEqual([recentRevoked, active].sort());
    expect(grants).not.toContain(oldRevoked);
    expect((await pool.query('SELECT count(*)::int n FROM audit_log')).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int n FROM drafts')).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int n FROM tokens')).rows[0].n).toBe(2);

    expect(await cleanup(pool)).toMatchObject({ grants: 0, audit_log: 0 }); // idempotent
  });
});

describe('undo copies of a terminated service', () => {
  const KEY = randomBytes(32);
  const add = async (serviceId: number, domain: string) => {
    const id = randomUUID();
    await pool.query(`INSERT INTO sites (id, service_id, domain, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, $2, $3, 'h', 'u', 'x')`, [id, serviceId, domain]);
    return id;
  };
  const publish = async (site: string, number: number) => {
    const id = randomUUID();
    await new PgBlobStore(pool).put(`${site}/${id}/0`, Buffer.from('<p>before</p>'));
    await new PgReleaseStore(pool).add({ id, siteId: site, number, createdAt: new Date(), cause: 'publish', byApp: 'c', files: [{ path: 'index.html', beforeHash: 'a', beforeBlob: `${site}/${id}/0`, afterHash: 'b' }] });
  };
  const left = async (site: string) => [
    (await pool.query('SELECT count(*)::int n FROM releases WHERE site_id = $1', [site])).rows[0].n,
    (await pool.query(`SELECT count(*)::int n FROM blobs WHERE key LIKE $1 || '/%'`, [site])).rows[0].n,
  ];
  const send = async (event: string, serviceId: number) => {
    const handler = clientAreaEvents({ pool, sites: new SiteRepo(pool, KEY), provider: { revokeSite: async () => 0 }, reqKey: KEY });
    const body = Buffer.from(JSON.stringify({ at: Math.floor(Date.now() / 1000), nonce: randomBytes(8).toString('hex'), event, service_id: serviceId }));
    let answer: unknown;
    const res = { status: () => res, json: (x: unknown) => ((answer = x), res) } as never;
    await handler({ body, get: () => b64url(hmac(KEY, body.toString('utf8'))) } as never, res);
    return answer;
  };

  /** Moves the mark back, as if the event had come that many days ago. */
  const daysLater = (serviceId: number, n: number) => pool.query(`UPDATE sites SET terminated_at = terminated_at - make_interval(days => $2) WHERE service_id = $1`, [serviceId, n]);

  it('terminate: every site of the service loses them after 7 days, no other does; suspend and an owner change keep them', async () => {
    const [main, sub, other] = [await add(20, 'b.example'), await add(20, 's.b.example'), await add(21, 'c.example')];
    for (const s of [main, sub, other]) await publish(s, 1);
    await pool.query(`INSERT INTO blobs (key, data) VALUES ($1, 'x')`, [`${main}/${randomUUID()}/0`]); // a publish that was cut off: no release names it
    for (const event of ['suspend', 'revoke', 'unsuspend', 'terminate']) {
      expect(await send(event, 20)).toEqual({ ok: true });
      await cleanup(pool);
    }
    await daysLater(20, 6);
    expect(await cleanup(pool)).toMatchObject({ releases_terminated: 0 });
    expect([await left(main), await left(sub)]).toEqual([[1, 2], [1, 1]]);
    expect(await send('terminate', 20)).toEqual({ ok: true }); // sent twice: the wait doesn't start again
    await publish(sub, 2); // was still running
    await daysLater(20, 2);
    expect(await cleanup(pool)).toMatchObject({ releases_terminated: 3 });
    expect([await left(main), await left(sub), await left(other)]).toEqual([[0, 0], [0, 0], [1, 1]]);
  });

  it('a service suspended first, the usual way to a termination, loses them too; a late suspend event changes nothing', async () => {
    const site = await add(23, 'e.example');
    await publish(site, 1);
    for (const event of ['suspend', 'terminate', 'suspend']) await send(event, 23);
    await daysLater(23, 8);
    await cleanup(pool);
    expect(await left(site)).toEqual([0, 0]);
  });

  it('a terminated service that moves to another client loses them at once', async () => {
    const [moved, other] = [await add(24, 'f.example'), await add(25, 'g.example')];
    for (const s of [moved, other]) await publish(s, 1);
    for (const id of [24, 25]) await send('terminate', id);
    await send('revoke', 24);
    expect([await left(moved), await left(other)]).toEqual([[0, 0], [1, 1]]);
  });

  it('a service restored within the 7 days keeps them, also when it was set active by hand', async () => {
    const site = await add(22, 'd.example');
    await publish(site, 1);
    await send('terminate', 22);
    await send('unsuspend', 22);
    await send('suspend', 22); // for a late payment
    await daysLater(22, 30);
    await cleanup(pool);
    expect(await left(site)).toEqual([1, 1]);

    await send('terminate', 22);
    await daysLater(22, 30);
    await pool.query(`UPDATE sites SET status = 'active' WHERE service_id = 22`); // the old mark is still there
    await cleanup(pool);
    expect(await left(site)).toEqual([1, 1]);
    await send('terminate', 22); // again: a new wait, not the old one
    await cleanup(pool);
    expect(await left(site)).toEqual([1, 1]);
    await pool.query(`UPDATE sites SET status = 'active' WHERE service_id = 22`);
    await daysLater(22, 30);
    await send('suspend', 22);
    await cleanup(pool);
    expect(await left(site)).toEqual([1, 1]);
  });
});

import { anonymizeIp } from '../src/http.js';
describe('request log IP anonymization', () => {
  it('drops the host part', () => {
    expect(anonymizeIp('203.0.113.42')).toBe('203.0.113.0');
    expect(anonymizeIp('::ffff:198.51.100.7')).toBe('198.51.100.0');
    expect(anonymizeIp('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::');
    expect(anonymizeIp(undefined)).toBe('');
  });
});
