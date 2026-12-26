import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FTPError } from 'basic-ftp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error ftp-srv ships no types we rely on
import { FtpSrv } from 'ftp-srv';
import { DeployCore } from '../src/deploy/core.js';
import { FtpSiteFs } from '../src/deploy/ftpfs.js';
import { FtpSlots } from '../src/deploy/ftplimit.js';
import { FtpLogins } from '../src/deploy/ftplogins.js';
import { readSiteGuide } from '../src/deploy/siteguide.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';
import { claimFtpPorts } from './ftp-ports.js';

const noop = () => undefined;
const quietLog: Record<string, unknown> = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
quietLog.child = () => quietLog;

let root: string;
let port: number;
let ftp: { listen(): Promise<unknown>; close(): Promise<unknown>; on(e: string, cb: (...a: any[]) => void): void };
/** The password the server accepts, and the logins it refused. */
let good = 'new';
let refused = 0;
let answer = 'Login incorrect.';

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'crs-ftplogins-'));
  writeFileSync(join(root, 'index.html'), 'v1');
  const { port: control, ...pasv } = await claimFtpPorts();
  port = control;
  ftp = new FtpSrv({ url: `ftp://127.0.0.1:${port}`, pasv_url: '127.0.0.1', ...pasv, anonymous: false, greeting: 'test', log: quietLog });
  ftp.on('login', (d: { password: string }, resolve: (o: { root: string }) => void, reject: (e: Error) => void) => {
    if (d.password === good) return resolve({ root });
    refused++;
    reject(Object.assign(new Error(answer), { code: 530 }));
  });
  await ftp.listen();
});
afterAll(async () => {
  await ftp.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  good = 'new';
  refused = 0;
  answer = 'Login incorrect.';
});

const site = (logins: FtpLogins, password = 'old') => new FtpSiteFs({ host: '127.0.0.1', port, user: 'u', password, secure: false }, new FtpSlots(), logins);
const newCore = () => new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore() });
const read = async (logins: FtpLogins, password?: string) => {
  const fs = site(logins, password);
  try {
    return (await newCore().readFile('s', fs, 'index.html')).text;
  } finally {
    await fs.close();
  }
};
const loginRefused = { code: 'login_refused' };

describe('refused FTP logins', () => {
  it('30 reads at once with an outdated password: one login attempt, and none of them says "not found"', async () => {
    const logins = new FtpLogins();
    const got = await Promise.allSettled(Array.from({ length: 30 }, () => read(logins)));
    expect(got.every((r) => r.status === 'rejected' && r.reason.code === 'login_refused')).toBe(true);
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    expect(refused).toBe(1);
  });

  it('one call that touches many files makes one attempt too', async () => {
    const logins = new FtpLogins();
    const core = newCore();
    const ok = site(logins, 'new');
    const d = await core.startDraft('s', ok, 'test');
    await ok.close();
    const fs = site(logins);
    const res = await core.deleteFiles(d.id, 's', fs, Array.from({ length: 20 }, (_, i) => `p${i}.html`));
    expect(res.every((r) => !r.ok && /contact support/.test(r.error!))).toBe(true);
    await expect(readSiteGuide(fs)).rejects.toMatchObject(loginRefused);
    await fs.close();
    expect(refused).toBe(1);
  });

  it('a renewed password works at once; the old one stays refused', async () => {
    const logins = new FtpLogins();
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    expect(await read(logins, 'new')).toBe('v1');
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    expect(refused).toBe(1);
  });

  it('the same password is tried once more after the pause, and works when the account is back', async () => {
    let now = 0;
    const logins = new FtpLogins(1000, () => now);
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    now = 999;
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    expect(refused).toBe(1);
    now = 1000;
    await Promise.allSettled([read(logins), read(logins), read(logins)]);
    expect(refused).toBe(2);
    now = 2000;
    good = 'old';
    expect(await read(logins)).toBe('v1');
  });

  it('connecting again tries a password that was repaired on the server at once, for that account only', async () => {
    const logins = new FtpLogins();
    const other = FtpLogins.id(`127.0.0.1:${port}`, 'u2', 'old');
    await logins.login(other, () => Promise.reject(new FTPError({ code: 530, message: '530 Login incorrect.' }))).catch(() => undefined);
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    good = 'old'; // support restores the password the connector has
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    logins.reconnect(`127.0.0.1:${port}`, 'u');
    expect(await read(logins)).toBe('v1');
    expect(refused).toBe(1);
    expect(() => logins.check(other)).toThrow(/contact support/);
  });

  it('connecting again and again with a password that is still wrong does not add up on the server', async () => {
    let now = 0;
    const logins = new FtpLogins(undefined, () => now);
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    for (; now < 3_600_000; now += 60_000) {
      logins.reconnect(`127.0.0.1:${port}`, 'u');
      await expect(read(logins)).rejects.toMatchObject(loginRefused);
    }
    expect(refused).toBe(4); // the first, and one every 20 minutes; the server's firewall blocks after 10
  });

  describe('connecting again, several sites of one server', () => {
    const wrong = () => Promise.reject(new FTPError({ code: 530, message: '530 Login incorrect.' }));
    /** One try per site, all at once; how many reached the server. */
    const tryAll = async (logins: FtpLogins, host: string, n: number, attempt: () => Promise<unknown> = wrong) => {
      let attempts = 0;
      await Promise.allSettled(Array.from({ length: n }, (_, i) => logins.login(FtpLogins.id(host, `u${i}`, 'old'), () => (attempts++, attempt()))));
      return attempts;
    };
    const reconnectAll = (logins: FtpLogins, host: string, n: number) => {
      for (let i = 0; i < n; i++) logins.reconnect(host, `u${i}`);
    };

    it('extra tries never bring the server above five refusals, also when tried much later; another server is not affected', async () => {
      let now = 0;
      const logins = new FtpLogins(undefined, () => now);
      let total = await tryAll(logins, 'a:21', 4);
      for (; now < 3_600_000; now += 60_000) {
        reconnectAll(logins, 'a:21', 4);
        if (now >= 2_400_000) total += await tryAll(logins, 'a:21', 4);
      }
      expect(total).toBe(5);
      expect(await tryAll(logins, 'b:21', 1)).toBe(1);
      logins.reconnect('b:21', 'u0');
      expect(await tryAll(logins, 'b:21', 1)).toBe(1);
    });

    it('every site of a repaired service works again after one reconnect', async () => {
      const logins = new FtpLogins();
      await tryAll(logins, 'a:21', 4);
      reconnectAll(logins, 'a:21', 4);
      for (let i = 0; i < 4; i++) await logins.login(FtpLogins.id('a:21', `u${i}`, 'old'), async () => undefined);
    });
  });

  it('connecting again too early does not make the wait longer, and no answer from the server costs nothing', async () => {
    let now = 0;
    const logins = new FtpLogins(undefined, () => now);
    const [host, id] = [`127.0.0.1:${port}`, FtpLogins.id(`127.0.0.1:${port}`, 'u', 'old')];
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    now = 3_000_000;
    logins.reconnect(host, 'u');
    await expect(logins.login(id, () => Promise.reject(new Error('connect ECONNREFUSED')))).rejects.toThrow('ECONNREFUSED');
    await expect(read(logins)).rejects.toMatchObject(loginRefused); // the extra try is still there, and is refused
    expect(refused).toBe(2);
    good = 'old';
    now = 3_599_999;
    await expect(read(logins)).rejects.toMatchObject(loginRefused);
    now = 3_600_000;
    expect(await read(logins)).toBe('v1');
  });

  it('an unsuspend during the extra try is not lost, and an ordinary refusal does not allow the next extra try sooner', async () => {
    let now = 0;
    const logins = new FtpLogins(undefined, () => now);
    const id = FtpLogins.id('a:21', 'u', 'old');
    const wrong = () => Promise.reject(new FTPError({ code: 530, message: '530 Login incorrect.' }));
    await logins.login(id, wrong).catch(() => undefined);
    logins.reconnect('a:21', 'u');
    let fail!: (e: Error) => void;
    const running = logins.login(id, () => new Promise((_, no) => (fail = no))).catch(() => undefined);
    logins.forget('a:21', 'u');
    fail(new Error('connection lost'));
    await running;
    for (let i = 0; i < 5; i++) await logins.login(FtpLogins.id('a:21', `x${i}`, 'old'), wrong).catch(() => undefined); // the server is at the limit
    expect(() => logins.check(id)).not.toThrow();

    const other = FtpLogins.id('b:21', 'u', 'old');
    await logins.login(other, wrong).catch(() => undefined);
    now = 3_540_000;
    logins.reconnect('b:21', 'u');
    await logins.login(other, wrong).catch(() => undefined);
    now = 3_600_000;
    await logins.login(other, wrong).catch(() => undefined);
    logins.reconnect('b:21', 'u');
    expect(() => logins.check(other)).toThrow(/contact support/);
    now = 3_540_000 + 1_200_000;
    logins.reconnect('b:21', 'u');
    expect(() => logins.check(other)).not.toThrow();
  });

  it('a login that worked and is then refused stops as well', async () => {
    const logins = new FtpLogins();
    expect(await read(logins, 'new')).toBe('v1');
    good = 'changed';
    for (let i = 0; i < 5; i++) await expect(read(logins, 'new')).rejects.toMatchObject(loginRefused);
    expect(refused).toBe(1);
  });

  it('30 parallel reads after a password that worked is changed: one attempt', async () => {
    let now = 0;
    const logins = new FtpLogins(undefined, () => now);
    expect(await read(logins, 'new')).toBe('v1');
    now = 60_000;
    good = 'changed';
    const got = await Promise.allSettled(Array.from({ length: 30 }, () => read(logins, 'new')));
    expect(got.every((r) => r.status === 'rejected' && r.reason.code === 'login_refused')).toBe(true);
    expect(refused).toBe(1);
  });

  it.each(['during the upload', 'at the last look'] as const)('a login refused on a reconnect %s keeps its own code: trying again is the wrong advice', async (when) => {
    writeFileSync(join(root, 'index.html'), 'v1');
    const logins = new FtpLogins();
    const core = newCore();
    const fs = site(logins, 'new');
    const d = await core.startDraft('s', fs, 'test');
    await core.writeFiles(d.id, 's', fs, [{ path: 'index.html', content: Buffer.from('v2') }]);
    await core.preview(d.id, 's', fs);
    // The password changes and the connection drops at the upload, or at the last look before the first rename.
    const inner = fs as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const op = when === 'during the upload' ? 'write' : 'stat';
    const real = inner[op]!.bind(fs);
    inner[op] = (...a) => {
      good = 'changed';
      void inner.disconnect!();
      return real(...a);
    };
    await expect(core.publish(d.id, 's', fs, 'test')).rejects.toMatchObject({ code: 'login_refused', paths: [], message: expect.stringContaining(when === 'during the upload' ? 'nothing on the live site changed' : 'rolled back') });
    await fs.close();
    good = 'new';
    expect(await read(new FtpLogins(), 'new')).toBe('v1');
  });

  it('an account that no longer exists counts as refused, whatever the wording', async () => {
    answer = 'no such user found';
    const logins = new FtpLogins();
    for (let i = 0; i < 3; i++) await expect(read(logins)).rejects.toMatchObject(loginRefused);
    expect(refused).toBe(1);
  });

  it('too many sessions, or no answer, is not a refused login: the next call tries again', async () => {
    const logins = new FtpLogins();
    const id = FtpLogins.id('h', 'u', 'p');
    const failures = [new FTPError({ code: 530, message: '530 Sorry, the maximum number of clients (10) for this user are already connected.' }), new Error('connect ECONNREFUSED')];
    for (const e of failures) {
      const waiting = [1, 2, 3].map(() => logins.login(id, () => Promise.reject(e)));
      for (const r of await Promise.allSettled(waiting)) expect(r).toMatchObject({ status: 'rejected', reason: e });
    }
    let tried = 0;
    await logins.login(id, async () => void tried++);
    expect(tried).toBe(1);
  });

  it('does not keep passwords', () => {
    expect(FtpLogins.id('h', 'u', 'hunter2')).not.toContain('hunter2');
  });
});
