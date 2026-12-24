import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { clientAreaEvents } from '../src/auth/events.js';
import { b64url, hmac } from '../src/crypto.js';
import { FtpLogins } from '../src/deploy/ftplogins.js';
import { FTPError } from 'basic-ftp';

/** Which lifecycle events forget the starter data, and which of them release the service's one AI draft. */
const KEY = randomBytes(32);

async function send(event: string, calls: { serviceId: number; releaseDraft: boolean }[], logins = new FtpLogins()) {
  const handler = clientAreaEvents({
    pool: { query: async () => ({ rowCount: 1, rows: [] }) } as never,
    sites: { byService: async () => [], setStatus: async () => [], ftpUsers: async () => [{ host: 'h:21', user: 'u' }] } as never,
    provider: { revokeSite: async () => 0 },
    reqKey: KEY,
    logins,
    forgetStarter: async (serviceId, opts) => void calls.push({ serviceId, ...opts }),
  });
  const body = Buffer.from(JSON.stringify({ at: Math.floor(Date.now() / 1000), nonce: randomBytes(8).toString('hex'), event, service_id: 42 }));
  let status = 200;
  const res = { status: (s: number) => ((status = s), res), json: () => res } as never;
  await handler({ body, get: () => b64url(hmac(KEY, body.toString('utf8'))) } as never, res);
  return status;
}

describe('lifecycle events and the starter draft', () => {
  it('terminate forgets the texts but keeps the draft used; revoke (owner change) releases it', async () => {
    const calls: { serviceId: number; releaseDraft: boolean }[] = [];
    expect(await send('terminate', calls)).toBe(200);
    expect(await send('revoke', calls)).toBe(200);
    expect(calls).toEqual([
      { serviceId: 42, releaseDraft: false },
      { serviceId: 42, releaseDraft: true },
    ]);
  });

  it('unsuspend lets a login refused during the suspension be tried again; suspend does not', async () => {
    const logins = new FtpLogins();
    const [mine, other] = [FtpLogins.id('h:21', 'u', 'p'), FtpLogins.id('h:21', 'u2', 'p')];
    for (const id of [mine, other]) await logins.login(id, () => Promise.reject(new FTPError({ code: 530, message: '530 Login incorrect.' }))).catch(() => undefined);
    await send('suspend', [], logins);
    expect(() => logins.check(mine)).toThrow(/contact support/);
    await send('unsuspend', [], logins);
    expect(() => logins.check(mine)).not.toThrow();
    expect(() => logins.check(other)).toThrow(/contact support/);
  });

  it('suspend and unsuspend forget nothing', async () => {
    const calls: { serviceId: number; releaseDraft: boolean }[] = [];
    await send('suspend', calls);
    await send('unsuspend', calls);
    expect(calls).toEqual([]);
  });
});
