import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error ftp-srv ships no types we rely on
import { FtpSrv } from 'ftp-srv';
import { FtpSiteFs, type FtpSiteConfig } from '../src/deploy/ftpfs.js';
import { FtpSlots } from '../src/deploy/ftplimit.js';
import { FtpLogins } from '../src/deploy/ftplogins.js';
import { ConnectTimer } from '../src/deploy/ftptiming.js';
import { claimFtpPorts } from './ftp-ports.js';

const noop = () => undefined;
const quietLog: Record<string, unknown> = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
quietLog.child = () => quietLog;

let root: string;
let ftp: InstanceType<typeof FtpSrv>;
let port: number;
let lines: string[];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'crs-ftptiming-'));
  writeFileSync(join(root, 'index.html'), 'v1');
  const { port: control, ...pasv } = await claimFtpPorts();
  port = control;
  ftp = new FtpSrv({ url: `ftp://127.0.0.1:${port}`, pasv_url: '127.0.0.1', ...pasv, anonymous: false, greeting: 'test', log: quietLog });
  ftp.on('login', (d: { password: string }, resolve: (o: { root: string }) => void, reject: (e: Error) => void) =>
    d.password === 'pw' ? resolve({ root }) : reject(Object.assign(new Error('Login incorrect.'), { code: 530 })));
  await ftp.listen();
});
afterAll(async () => {
  await ftp.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((l: string) => void lines.push(l));
  vi.spyOn(console, 'error').mockImplementation(noop);
});
afterEach(() => vi.restoreAllMocks());

const read = async (cfg: Partial<FtpSiteConfig>) => {
  const fs = new FtpSiteFs({ host: 'localhost', port, user: 'deploy', password: 'pw', secure: false, ...cfg }, new FtpSlots(), new FtpLogins());
  try {
    return (await fs.read('index.html')).toString();
  } finally {
    await fs.close();
  }
};
const logged = () => lines.filter((l) => l.includes('"ftp_connect"')).map((l) => JSON.parse(l));

describe('FTP connection timing (FTP_TIMING=on)', () => {
  it('logs one line per connection, with every step and the address that answered', async () => {
    expect(await read({ timing: { configMs: 12.4 } })).toBe('v1');
    const [line, ...more] = logged();
    expect(more).toEqual([]);
    expect(line).toMatchObject({ ok: true, host: 'localhost', config_ms: 12 });
    for (const k of ['slot_ms', 'login_wait_ms', 'lookup_ms', 'connect_ms', 'greeting_ms', 'login_ms', 'total_ms']) expect(line[k], k).toBeTypeOf('number');
    expect(line.attempts.at(-1)).toMatchObject({ address: '127.0.0.1', result: 'connected' });
  });

  it('a refused login is logged as such, without the user or the password', async () => {
    await expect(read({ password: 'wrong', timing: { configMs: 0 } })).rejects.toMatchObject({ code: 'login_refused' });
    expect(logged()).toMatchObject([{ ok: false }]);
    expect(lines.join('\n')).not.toMatch(/wrong|"deploy|deploy"/);
  });

  it('parallel calls that share one refused login log one line: only one connection was opened', async () => {
    const logins = new FtpLogins();
    const sites = [1, 2, 3].map(() => new FtpSiteFs({ host: 'localhost', port, user: 'deploy', password: 'wrong', secure: false, timing: { configMs: 1 } }, new FtpSlots(), logins));
    const got = await Promise.allSettled(sites.map((s) => s.read('index.html')));
    await Promise.all(sites.map((s) => s.close()));
    expect(got.every((r) => r.status === 'rejected')).toBe(true);
    expect(logged()).toHaveLength(1);
  });

  it('each step gets its own time, also when the first address does not answer', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const at = (t: number, f: () => void) => ((now = 1000 + t), f());
    const socket = Object.assign(new EventEmitter(), { remoteAddress: '192.0.2.2' });
    const t = new ConnectTimer('server.example.com', 3);
    at(5, () => t.slotTaken());
    at(7, () => t.watch(socket as unknown as Socket));
    at(18, () => socket.emit('lookup'));
    at(18, () => socket.emit('connectionAttempt', '192.0.2.1'));
    at(268, () => socket.emit('connectionAttemptTimeout', '192.0.2.1'));
    at(268, () => socket.emit('connectionAttempt', '192.0.2.2'));
    at(298, () => socket.emit('connect'));
    at(338, () => socket.emit('data'));
    at(438, () => t.done(true));
    expect(logged()).toMatchObject([{
      config_ms: 3, slot_ms: 5, login_wait_ms: 2, lookup_ms: 11, connect_ms: 280, greeting_ms: 40, login_ms: 100, total_ms: 438,
      attempts: [{ address: '192.0.2.1', ms: 250, result: 'timeout' }, { address: '192.0.2.2', ms: 30, result: 'connected' }],
    }]);
  });

  it('logs nothing when it is off', async () => {
    expect(await read({})).toBe('v1');
    expect(logged()).toEqual([]);
  });
});
