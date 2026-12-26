import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error ftp-srv ships no types we rely on
import { FtpSrv } from 'ftp-srv';
import { DeployCore, DeployError } from '../src/deploy/core.js';
import { FtpSiteFs } from '../src/deploy/ftpfs.js';
import { FtpSlots, MAX_FTP_PER_HOST, MAX_FTP_PER_SITE, type SlotHolder } from '../src/deploy/ftplimit.js';
import { readContactForm } from '../src/deploy/components.js';
import { readDeployMarker } from '../src/deploy/deploymarker.js';
import { readSiteGuide } from '../src/deploy/siteguide.js';
import { SITE_GUIDE } from '../src/deploy/paths.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';
import { claimFtpPorts } from './ftp-ports.js';

/**
 * A real FTP server behind a proxy that counts control connections and can refuse or cut them, the way a hosting
 * server does when its session limit is reached (it accepts and closes at once: "Server sent FIN packet").
 */
const noop = () => undefined;
const quietLog: Record<string, unknown> = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
quietLog.child = () => quietLog;

let root: string;
let ftp: { listen(): Promise<unknown>; close(): Promise<unknown>; on(e: string, cb: (...a: any[]) => void): void };
let proxy: Server;
let port: number;
let open = 0;
let peak = 0;
let refuseNext = 0;
/** Like the hosting server's MaxInstances: connections above this are refused. */
let serverMax = Infinity;
let refused = 0;
/** Passive data ports that nobody listens on. */
let noData = false;
/** Sees every server answer; true drops the connection before the client gets it. */
let lose: ((answer: string) => boolean) | null = null;
/** Sees every command; true cuts the connection instead of passing it on. */
let cut: ((command: string) => boolean) | null = null;

beforeAll(async () => {
  const { port: back, ...pasv } = await claimFtpPorts();
  ftp = new FtpSrv({ url: `ftp://127.0.0.1:${back}`, pasv_url: '127.0.0.1', ...pasv, anonymous: false, greeting: 'test', log: quietLog });
  ftp.on('login', (_: unknown, resolve: (o: { root: string }) => void) => resolve({ root }));
  await ftp.listen();
  proxy = createServer((c: Socket) => {
    c.on('error', noop);
    if (refuseNext > 0) {
      refuseNext--;
      return void c.end();
    }
    if (open >= serverMax) {
      refused++;
      return void c.end();
    }
    peak = Math.max(peak, ++open);
    const s = connect(back, '127.0.0.1');
    s.on('error', noop);
    s.on('data', (d) => {
      const t = d.toString();
      if (lose?.(t)) return void c.destroy();
      c.write(noData ? t.replace(/\(\|\|\|\d+\|\)/, '(|||1|)').replace(/\((\d+,\d+,\d+,\d+),\d+,\d+\)/, '($1,0,1)') : d);
    });
    c.on('data', (d) => {
      if (cut?.(d.toString())) return void c.destroy();
      s.write(d);
    });
    c.on('close', () => (open--, s.destroy()));
    s.on('close', () => c.destroy());
  });
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
  port = (proxy.address() as AddressInfo).port;
});
afterAll(async () => {
  proxy.close();
  await ftp.close();
});
beforeEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), 'crs-ftplimit-'));
  writeFileSync(join(root, 'index.html'), 'v1');
  writeFileSync(join(root, 'old.html'), 'old');
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'a.css'), 'a{}');
  peak = open;
  refuseNext = 0;
  serverMax = Infinity;
  refused = 0;
  noData = false;
  lose = null;
  cut = null;
});

const site = (slots?: FtpSlots) => new FtpSiteFs({ host: '127.0.0.1', port, user: 'u', password: 'p', secure: false }, slots);
const newCore = () => new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore(), restoreDelaysMs: [20, 20] });
const live = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null);
const unavailable = { code: 'unavailable' };

describe('FTP connections per hosting server', () => {
  it('60 files read at once all arrive, and a server with little room to spare never refuses one', async () => {
    serverMax = MAX_FTP_PER_HOST * 2;
    const core = newCore();
    const got = await Promise.all(
      Array.from({ length: 60 }, async () => {
        const fs = site();
        try {
          return (await core.readFile('s', fs, 'index.html')).text;
        } finally {
          await fs.close();
        }
      }),
    );
    expect(got).toEqual(Array(60).fill('v1'));
    expect(refused).toBe(0);
    expect(peak).toBeGreaterThan(1);
  });

  it('uses at most 8 places on a server and 4 for one site', async () => {
    expect([MAX_FTP_PER_HOST, MAX_FTP_PER_SITE]).toEqual([8, 4]);
    const held = new Map<object, string>();
    let most = 0;
    let mostOfOne = 0;
    class Counted extends FtpSlots {
      override async acquire(host: string, x: SlotHolder) {
        await super.acquire(host, x);
        held.set(x, x.site);
        most = Math.max(most, held.size);
        mostOfOne = Math.max(mostOfOne, [...held.values()].filter((s) => s === x.site).length);
      }
      override release(host: string, x: SlotHolder) {
        held.delete(x);
        super.release(host, x);
      }
    }
    const slots = new Counted();
    const readAll = (n: number, sites: number) =>
      Promise.all(
        Array.from({ length: n }, async (_, i) => {
          const fs = new FtpSiteFs({ host: '127.0.0.1', port, user: `u${i % sites}`, password: 'p', secure: false }, slots);
          await fs.read('index.html');
          await fs.close();
        }),
      );
    await readAll(15, 1);
    expect([most, mostOfOne]).toEqual([4, 4]);
    await readAll(45, 3);
    expect([most, mostOfOne, held.size]).toEqual([8, 4, 0]);
  });

  it('never gives out more places than the limit, in order, and counts each server apart', async () => {
    const slots = new FtpSlots(2, 2, 5_000, 60_000);
    const h = () => ({ site: 'x', idleMs: () => 0, yieldSlot: () => undefined });
    const [a, b, c, d, other] = [h(), h(), h(), h(), h()];
    const got: string[] = [];
    await slots.acquire('one', a);
    await slots.acquire('one', b);
    const waitC = slots.acquire('one', c).then(() => got.push('c'));
    const waitD = slots.acquire('one', d).then(() => got.push('d'));
    await slots.acquire('two', other);
    expect(got).toEqual([]);
    slots.release('one', a);
    slots.release('one', a); // twice changes nothing
    await waitC;
    expect(got).toEqual(['c']);
    slots.release('one', b);
    await waitD;
    expect(got).toEqual(['c', 'd']);
  });

  it('one site cannot take every place: another site gets in at once', async () => {
    const slots = new FtpSlots(3, 2, 5_000, 60_000);
    const h = (site: string) => ({ site, idleMs: () => 0, yieldSlot: () => undefined });
    const a1 = h('a');
    await slots.acquire('one', a1);
    await slots.acquire('one', h('a'));
    let third = false;
    const wait = slots.acquire('one', h('a')).then(() => (third = true));
    await slots.acquire('one', h('b')); // at once, past the waiting call of site a
    expect(third).toBe(false);
    slots.release('one', a1);
    await wait;
  });

  it('a call that never gets its turn fails with "try again", and the place is free afterwards', async () => {
    const slots = new FtpSlots(1, 1, 60, 60_000);
    const a = site(slots);
    const b = site(slots);
    await a.read('index.html');
    await expect(b.stat('index.html')).rejects.toMatchObject(unavailable);
    await a.close();
    expect((await b.read('index.html')).toString()).toBe('v1');
    await b.close();
  });

  it('an idle connection gives its place to a waiting call, and reconnects when used again', async () => {
    const slots = new FtpSlots(1, 1, 5_000, 40);
    const a = site(slots);
    const b = site(slots);
    await a.read('index.html'); // now idle, as while it waits for a draft lock that b's call holds
    expect((await b.read('index.html')).toString()).toBe('v1');
    expect((await a.read('old.html')).toString()).toBe('old');
    await Promise.all([a.close(), b.close()]);
  });

  it('refused connections do not use up places, and a closed site opens no new connection', async () => {
    const slots = new FtpSlots(1, 1, 100, 60_000);
    const a = site(slots);
    refuseNext = 3;
    for (let i = 0; i < 3; i++) await expect(a.read('index.html')).rejects.toMatchObject(unavailable);
    const b = site(slots);
    expect((await b.read('index.html')).toString()).toBe('v1');
    await b.close();
    await a.close();
    await expect(a.read('index.html')).rejects.toThrow('closed');
  });
});

describe('a refused connection is never a missing file', () => {
  it('stat, read_file, the site guide and the markers say "try again"; a file that is really missing is still not found', async () => {
    const core = newCore();
    const fs = site();
    for (const go of [() => fs.stat('index.html'), () => core.readFile('s', fs, 'index.html'), () => core.readFile('s', fs, 'assets/a.css'), () => readSiteGuide(fs), () => readDeployMarker(fs), () => readContactForm(fs)]) {
      refuseNext = 1;
      await expect(go()).rejects.toMatchObject(unavailable);
    }
    await expect(core.readFile('s', fs, 'no.html')).rejects.toMatchObject({ code: 'not_found' });
    await expect(core.readFile('s', fs, 'no/such/folder.html')).rejects.toMatchObject({ code: 'not_found' });
    await fs.close();
  });

  it('a refused data connection is a connection failure too, not "no guide" or an internal error', async () => {
    writeFileSync(join(root, SITE_GUIDE), 'Always formal.');
    const fs = site();
    noData = true;
    await expect(readSiteGuide(fs)).rejects.toMatchObject(unavailable);
    await expect(fs.read('index.html')).rejects.toMatchObject(unavailable);
    noData = false;
    expect((await readSiteGuide(fs))?.text).toBe('Always formal.');
    await fs.close();
  });

  it('a draft change stops at the first refused connection, marks no file, and works when tried again', async () => {
    const core = newCore();
    const start = site();
    const d = await core.startDraft('s', start, 'test');
    await start.close();
    const fs = site();
    refuseNext = 1;
    const files = ['index.html', 'new.html'].map((path) => ({ path, content: Buffer.from('v2') }));
    const r = await core.writeFiles(d.id, 's', fs, files);
    expect(r.map((x) => x.ok)).toEqual([false, false]);
    expect(r.every((x) => /try again/.test(x.error ?? ''))).toBe(true);
    expect((await core.writeFiles(d.id, 's', fs, files)).every((x) => x.ok)).toBe(true);
    expect((await core.preview(d.id, 's', fs)).conflicts).toEqual([]);
    await fs.close();
  });
});

describe('big drafts', () => {
  const names = Array.from({ length: 40 }, (_, i) => `f${i}.html`);
  const files = [...names.map((n) => `nueva/fotos/${n}`), ...names.map((n) => `assets/${n}`)].map((path) => ({ path, content: Buffer.from('new') }));

  it('looks each folder up once instead of once per file, in folders that exist and in new ones', async () => {
    const core = newCore();
    const fs = site();
    const d = await core.startDraft('s', fs, 'test');
    let listings = 0;
    cut = (cmd) => (/^(MLSD|LIST)/i.test(cmd) && listings++, false);
    expect((await core.writeFiles(d.id, 's', fs, files)).every((r) => r.ok)).toBe(true);
    expect((await core.preview(d.id, 's', fs)).added).toHaveLength(80);
    expect(listings).toBeLessThan(30); // 320 with one lookup per file
    await core.publish(d.id, 's', fs, 'test');
    expect([live('nueva/fotos/f0.html'), live('assets/f39.html')]).toEqual(['new', 'new']);
    await fs.close();
  });

  it('still sees files that others add, change or remove after the draft looked', async () => {
    const core = newCore();
    const fs = site();
    const d = await core.startDraft('s', fs, 'test');
    await core.writeFiles(d.id, 's', fs, [...files, { path: 'index.html', content: Buffer.from('v2') }, { path: 'old.html', content: Buffer.from('v2') }]);
    expect((await core.preview(d.id, 's', fs)).conflicts).toEqual([]);
    mkdirSync(join(root, 'nueva', 'fotos'), { recursive: true });
    writeFileSync(join(root, 'nueva', 'fotos', 'f3.html'), 'someone else');
    writeFileSync(join(root, 'index.html'), 'someone else');
    rmSync(join(root, 'old.html'));
    const conflicts = ['index.html', 'nueva/fotos/f3.html', 'old.html'];
    await expect(core.publish(d.id, 's', fs, 'test')).rejects.toMatchObject({ code: 'conflict', paths: conflicts });
    expect((await core.preview(d.id, 's', fs)).conflicts).toEqual(conflicts);
    expect(live('nueva/fotos/f3.html')).toBe('someone else');
    await fs.close();
  });
});

describe('publish and undo when the server refuses mid-way', () => {
  it('a refusal during the publish check cannot lead an undo to delete a file the client had', async () => {
    const core = newCore();
    const fs = site();
    const d = await core.startDraft('s', fs, 'test');
    await core.writeFiles(d.id, 's', fs, [{ path: 'new.html', content: Buffer.from('from the draft') }]);
    await core.preview(d.id, 's', fs);
    await fs.close();
    // After the preview, the client puts a file of their own at the same path.
    writeFileSync(join(root, 'new.html'), 'the client\'s own');

    const pub = site();
    refuseNext = 1;
    await expect(core.publish(d.id, 's', pub, 'test')).rejects.toMatchObject(unavailable);
    expect(live('new.html')).toBe('the client\'s own');
    expect(await core.listReleases('s')).toEqual([]); // nothing an undo could act on
    // Tried again, the check sees the client's file.
    await expect(core.publish(d.id, 's', pub, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(live('new.html')).toBe('the client\'s own');
    await pub.close();
  });

  it('a connection cut before a deletion rolls the publish back instead of recording the file as deleted', async () => {
    const core = newCore();
    const fs = site();
    const d = await core.startDraft('s', fs, 'test');
    await core.writeFiles(d.id, 's', fs, [{ path: 'index.html', content: Buffer.from('v2') }]);
    await core.deleteFiles(d.id, 's', fs, ['old.html']);
    await core.preview(d.id, 's', fs);
    let renamed = false;
    cut = (cmd) => {
      if (/^RNTO/i.test(cmd)) renamed = true;
      if (!renamed || !/^(MLSD|LIST)/i.test(cmd)) return false;
      cut = null;
      return true;
    };
    await expect(core.publish(d.id, 's', fs, 'test')).rejects.toMatchObject({ code: 'publish_failed' });
    expect(cut).toBeNull(); // the cut happened
    expect(live('index.html')).toBe('v1');
    expect(live('old.html')).toBe('old');
    expect(await core.listReleases('s')).toEqual([]);
    await fs.close();
  });

  /** A draft that changes index.html and deletes old.html, previewed and ready. */
  const ready = async (core: DeployCore, fs: FtpSiteFs) => {
    const d = await core.startDraft('s', fs, 'test');
    await core.writeFiles(d.id, 's', fs, [{ path: 'index.html', content: Buffer.from('v2') }, { path: 'new.html', content: Buffer.from('new') }]);
    await core.deleteFiles(d.id, 's', fs, ['old.html']);
    await core.preview(d.id, 's', fs);
    return d;
  };
  const temps = () => readdirSync(root).filter((f) => f.startsWith('.crs-tmp-'));

  it.each([['rename', /^RNTO/i], ['deletion', /^DELE/i]])('the answer to a %s is lost: the server did it, and the rollback still puts the file back', async (_name, command) => {
    const core = newCore();
    const fs = site();
    const d = await ready(core, fs);
    let sent = false;
    cut = (cmd) => ((sent ||= command.test(cmd)), false);
    lose = () => {
      if (!sent) return false;
      lose = cut = null;
      return true;
    };
    await expect(core.publish(d.id, 's', fs, 'test')).rejects.toMatchObject({ code: 'publish_failed', paths: [], message: expect.stringContaining('rolled back') });
    expect(sent).toBe(true);
    expect([live('index.html'), live('old.html'), live('new.html')]).toEqual(['v1', 'old', null]);
    expect(await core.listReleases('s')).toEqual([]);
    await fs.close();
    expect(temps()).toEqual([]);
  });

  it('a server that keeps refusing: the previous versions are kept as a release, and reverting it brings them back', async () => {
    const core = newCore();
    const fs = site();
    const d = await ready(core, fs);
    let renames = 0;
    cut = (cmd) => {
      if (/^RNTO/i.test(cmd)) renames++;
      if (renames < 2) return false; // index.html is in place, new.html is not
      cut = null;
      refuseNext = 1000;
      return true;
    };
    const err = await core.publish(d.id, 's', fs, 'test').catch((e: DeployError) => e);
    expect(err).toMatchObject({ code: 'publish_failed', message: expect.stringContaining('release #1') });
    expect((err as DeployError).paths).toContain('index.html');
    expect(live('index.html')).toBe('v2');
    await fs.close();
    refuseNext = 0;
    const undo = site();
    await core.revert('s', undo, 1, 'test');
    await undo.close();
    expect([live('index.html'), live('old.html'), live('new.html')]).toEqual(['v1', 'old', null]);
  });

  it('the database fails after the files are live: rolled back from memory, and the draft can be published again', async () => {
    const releases = new MemoryReleaseStore();
    const blobs = new MemoryBlobStore();
    const core = new DeployCore({ drafts: new MemoryDraftStore(), releases, blobs, restoreDelaysMs: [20] });
    const fs = site();
    const d = await ready(core, fs);
    const down = () => Promise.reject(new Error('database down'));
    const spies = [vi.spyOn(releases, 'add').mockImplementation(down), vi.spyOn(blobs, 'get').mockImplementation(down)];
    const err = await core.publish(d.id, 's', fs, 'test').catch((e: DeployError) => e);
    expect(err).toMatchObject({ code: 'publish_failed', paths: [], message: expect.stringContaining('rolled back') });
    expect((err as DeployError).message).not.toContain('database down'); // for the log only
    expect([live('index.html'), live('old.html'), live('new.html')]).toEqual(['v1', 'old', null]);
    for (const s of spies) s.mockRestore();
    // Only the clean-up of old releases fails: the publish is done and says so.
    vi.spyOn(releases, 'prune').mockImplementation(down);
    expect((await core.publish(d.id, 's', fs, 'test')).number).toBe(1);
    expect(live('index.html')).toBe('v2');
    await fs.close();
  });

  it('an undo that lost its connection can simply be repeated, whether or not the server had applied it', async () => {
    for (const applied of [true, false]) {
      writeFileSync(join(root, 'index.html'), 'v1');
      writeFileSync(join(root, 'old.html'), 'old');
      rmSync(join(root, 'new.html'), { force: true });
      const core = newCore();
      const first = site();
      const d = await ready(core, first);
      await core.publish(d.id, 's', first, 'test');
      let sent = false;
      cut = (cmd) => {
        if (!/^RNTO/i.test(cmd)) return false;
        cut = null;
        sent = true;
        refuseNext = applied ? 0 : 1000;
        return !applied;
      };
      if (applied) lose = () => (sent ? ((lose = null), (refuseNext = 1000), true) : false);
      await expect(core.revert('s', first, 1, 'test')).rejects.toMatchObject({ code: 'publish_failed', message: expect.stringContaining('repeat the same revert') });
      await first.close();
      refuseNext = 0;
      expect((await core.listReleases('s'))[0]!.files.every((f) => f.unconfirmed)).toBe(true);
      const again = site();
      await core.revert('s', again, 1, 'test');
      await again.close();
      expect([live('index.html'), live('old.html'), live('new.html')]).toEqual(['v1', 'old', null]);
    }
  });

  it('only the answer of the database is lost: the publish is done, in the history and can be undone', async () => {
    const releases = new MemoryReleaseStore();
    const core = new DeployCore({ drafts: new MemoryDraftStore(), releases, blobs: new MemoryBlobStore(), restoreDelaysMs: [20] });
    const fs = site();
    const d = await ready(core, fs);
    const add = releases.add.bind(releases);
    vi.spyOn(releases, 'add').mockImplementationOnce(async (r) => {
      await add(r);
      throw new Error('connection terminated');
    });
    expect((await core.publish(d.id, 's', fs, 'test')).number).toBe(1);
    expect(live('index.html')).toBe('v2');
    await core.revert('s', fs, 1, 'test');
    expect([live('index.html'), live('old.html'), live('new.html')]).toEqual(['v1', 'old', null]);
    await fs.close();
  });

  it('a failed undo of the oldest release in a full history does not push it out: it can be repeated', async () => {
    const core = newCore();
    const fs = site();
    for (let i = 2; i <= 6; i++) {
      const d = await core.startDraft('s', fs, 'test');
      await core.writeFiles(d.id, 's', fs, [{ path: 'index.html', content: Buffer.from(`v${i}`) }]);
      await core.preview(d.id, 's', fs);
      await core.publish(d.id, 's', fs, 'test');
    }
    cut = (cmd) => {
      if (!/^RNTO/i.test(cmd)) return false;
      cut = null;
      refuseNext = 1000;
      return true;
    };
    await expect(core.revert('s', fs, 1, 'test')).rejects.toMatchObject({ code: 'publish_failed', message: expect.stringContaining('repeat the same revert') });
    refuseNext = 0;
    await core.revert('s', fs, 1, 'test');
    expect(live('index.html')).toBe('v1');
    expect(await core.listReleases('s')).toHaveLength(5);
    await fs.close();
  });

  it('files not put back and no history either: the error says to contact support', async () => {
    const releases = new MemoryReleaseStore();
    const core = new DeployCore({ drafts: new MemoryDraftStore(), releases, blobs: new MemoryBlobStore(), restoreDelaysMs: [20] });
    const fs = site();
    const d = await ready(core, fs);
    vi.spyOn(releases, 'add').mockImplementation(async () => {
      refuseNext = 1000;
      cut = () => true;
      throw new Error('database down');
    });
    await expect(core.publish(d.id, 's', fs, 'test')).rejects.toMatchObject({ code: 'publish_unrecorded', message: expect.stringContaining('contact support') });
    cut = null;
    refuseNext = 0;
    await fs.close();
  });

  it('a rollback leaves alone a file the client changed meanwhile', async () => {
    const core = newCore();
    const fs = site();
    const d = await ready(core, fs);
    cut = (cmd) => {
      if (!/^DELE/i.test(cmd)) return false;
      cut = null;
      writeFileSync(join(root, 'index.html'), 'edited by the client just now');
      return true;
    };
    await expect(core.publish(d.id, 's', fs, 'test')).rejects.toMatchObject({ code: 'publish_failed' });
    expect(live('index.html')).toBe('edited by the client just now');
    expect(live('old.html')).toBe('old');
    await fs.close();
  });

  it('a refusal during an undo changes nothing, and the undo works when tried again', async () => {
    const core = newCore();
    const fs = site();
    const d = await core.startDraft('s', fs, 'test');
    await core.writeFiles(d.id, 's', fs, [{ path: 'index.html', content: Buffer.from('v2') }]);
    await core.preview(d.id, 's', fs);
    const rel = await core.publish(d.id, 's', fs, 'test');
    await fs.close();
    const undo = site();
    refuseNext = 1;
    await expect(core.revert('s', undo, rel.number, 'test')).rejects.toMatchObject(unavailable);
    expect(live('index.html')).toBe('v2');
    await core.revert('s', undo, rel.number, 'test');
    expect(live('index.html')).toBe('v1');
    await undo.close();
  });
});
