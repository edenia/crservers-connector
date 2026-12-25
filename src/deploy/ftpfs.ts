import { Readable, Writable } from 'node:stream';
import { Client, FileType, FTPError, type FileInfo } from 'basic-ftp';
import { DeployError } from './core.js';
import { ftpSlots, isUnavailable, unavailable, type FtpSlots, type SlotHolder } from './ftplimit.js';
import { FtpLogins, ftpLogins } from './ftplogins.js';
import { ConnectTimer } from './ftptiming.js';
import { baseOf, dirOf, type SiteEntry, type SiteFs } from './sitefs.js';

/**
 * SiteFs over FTP(S) to a deploy user jailed to the site's web root.
 * The jail root "/" is the web root, so site paths map to "/<path>".
 *
 * Production: explicit TLS to the node hostname with certificate verification
 * (ProFTPd serves one node-wide certificate, so connect by node hostname, not the domain).
 */
export interface FtpSiteConfig {
  host: string;
  port?: number;
  user: string;
  password: string;
  /** true = explicit FTPS (production). false only for local tests. */
  secure: boolean;
  /** Only for tests with a self-signed server. */
  allowSelfSigned?: boolean;
  timeoutMs?: number;
  /** Set = log how long each step of a new connection takes (ftptiming.ts), with the time spent reading this config. */
  timing?: { configMs: number };
}

const abs = (path: string) => `/${path}`;

/** Server answers that are about the connection, not the file: too busy, no data connection, transfer cut.
 * Anything that isn't a server answer (socket, TLS, timeout, no data port) is about the connection too. */
const CONNECTION_CODES = [421, 425, 426];

export class FtpSiteFs implements SiteFs {
  private client: Client | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** Operations asked for and not finished (waiting ones included). */
  private active = 0;
  private idleSince = Date.now();
  /** The place this connection holds on its server (ftplimit.ts), while it has one. */
  private slot: SlotHolder | null = null;
  private ended = false;
  private readonly loginId: string;
  /** For the timing log's first connection only: a reconnect doesn't read the login again. */
  private configMs: number | undefined;

  constructor(
    private readonly cfg: FtpSiteConfig,
    private readonly slots: FtpSlots = ftpSlots,
    private readonly logins: FtpLogins = ftpLogins,
  ) {
    this.loginId = FtpLogins.id(this.hostKey, cfg.user, cfg.password);
    this.configMs = cfg.timing?.configMs;
  }

  /** basic-ftp is strictly sequential per connection; serialize every operation. */
  private run<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    // After close() nobody would close a new connection, so none is opened.
    if (this.ended) return Promise.reject(new Error('the site connection is closed'));
    this.active++;
    const next = this.queue
      .catch(() => undefined)
      .then(async () => {
        const c = await this.connect();
        try {
          return await fn(c);
        } catch (e) {
          if (!(e instanceof FTPError) || c.closed || CONNECTION_CODES.includes(e.code)) throw this.lost(e);
          throw e;
        }
      })
      .finally(() => {
        this.active--;
        this.idleSince = Date.now();
      });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The connection failed, which says nothing about the site's files. Logged here once, whoever handles it. */
  private lost(err: unknown): Error {
    const refused = err instanceof DeployError && err.code === 'login_refused';
    if (refused && err.cause === undefined) return err; // remembered, not a new attempt
    const e = refused ? err.cause : err;
    const code = e instanceof FTPError ? e.code : undefined;
    console.error(JSON.stringify({ t: new Date().toISOString(), event: refused ? 'ftp_login_refused' : 'ftp_unavailable', host: this.cfg.host, ...(code ? { code } : {}), error: String((e as Error)?.message ?? e).slice(0, 160) }));
    return refused ? err : unavailable(e);
  }

  private get hostKey(): string {
    return `${this.cfg.host}:${this.cfg.port ?? 21}`;
  }

  private async takeSlot(): Promise<void> {
    const slot: SlotHolder = {
      site: this.cfg.user,
      idleMs: () => (this.active || this.slot !== slot ? 0 : Date.now() - this.idleSince),
      yieldSlot: () => this.disconnect(),
    };
    await this.slots.acquire(this.hostKey, slot).catch((e: Error) => {
      throw this.lost(e.cause ?? e);
    });
    this.slot = slot;
  }

  /**
   * Closes the connection and frees its place. The server notices a few milliseconds later, so for that moment it
   * can count slightly more sessions than the limit; MAX_FTP_PER_HOST leaves ample room for that.
   */
  private disconnect(c: Client | null = this.client): void {
    c?.close();
    this.client = null;
    if (this.slot) this.slots.release(this.hostKey, this.slot);
    this.slot = null;
  }

  private async connect(): Promise<Client> {
    if (this.client && !this.client.closed) return this.client;
    this.logins.check(this.loginId); // a login refused recently doesn't even take a place
    const timer = this.cfg.timing && new ConnectTimer(this.cfg.host, this.configMs);
    this.configMs = undefined;
    if (!this.slot) await this.takeSlot();
    timer?.slotTaken();
    const c = new Client(this.cfg.timeoutMs ?? 30_000);
    try {
      await this.logins.login(this.loginId, () => {
        const opening = c.access({
          host: this.cfg.host,
          port: this.cfg.port ?? 21,
          user: this.cfg.user,
          password: this.cfg.password,
          secure: this.cfg.secure,
          secureOptions: this.cfg.secure ? { servername: this.cfg.host, rejectUnauthorized: !this.cfg.allowSelfSigned } : undefined,
        });
        timer?.watch(c.ftp.socket);
        return opening;
      });
      timer?.done(true);
    } catch (e) {
      // A refused login (stale password, TLS failure) leaves the socket open on the server until its own timeout;
      // on a shared hosting server those idle sessions count against the limit for every site (incident 2026-12-23).
      this.disconnect(c);
      timer?.done(false);
      throw this.lost(e);
    }
    this.client = c;
    return c;
  }

  private toEntry(dir: string, f: FileInfo): SiteEntry | null {
    if (f.name === '.' || f.name === '..') return null;
    // Never follow or expose symlinks.
    if (f.type !== FileType.File && f.type !== FileType.Directory) return null;
    return {
      path: dir ? `${dir}/${f.name}` : f.name,
      type: f.type === FileType.Directory ? 'dir' : 'file',
      size: f.size,
      modified: f.rawModifiedAt || (f.modifiedAt ? f.modifiedAt.toISOString() : ''),
    };
  }

  list(dir: string): Promise<SiteEntry[]> {
    return this.run(async (c) => {
      const items = await c.list(dir ? abs(dir) : '/');
      return items
        .map((f) => this.toEntry(dir, f))
        .filter((e): e is SiteEntry => e !== null)
        .sort((a, b) => a.path.localeCompare(b.path));
    });
  }

  async walk(): Promise<SiteEntry[]> {
    const out: SiteEntry[] = [];
    const pending = [''];
    while (pending.length) {
      const dir = pending.pop()!;
      for (const e of await this.list(dir)) (e.type === 'dir' ? pending.push(e.path) : out.push(e));
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async stat(path: string): Promise<SiteEntry | null> {
    const parent = dirOf(path);
    let entries: SiteEntry[];
    try {
      entries = await this.list(parent);
    } catch (e) {
      // Only a folder that doesn't exist means "no such file". A failed connection must never read as one: an
      // assistant would recreate the file, and a publish would record that there was nothing to restore.
      if (await this.folderMissing(parent, e)) return null;
      throw e;
    }
    const e = entries.find((x) => x.path === path);
    return e && e.type === 'file' ? e : null;
  }

  /** Whether listing `dir` failed because the folder isn't there: the server says so, or its parent lists without it. */
  private async folderMissing(dir: string, e: unknown): Promise<boolean> {
    if (isUnavailable(e) || !dir) return false;
    if (e instanceof FTPError && e.code === 550) return true;
    const parent = dirOf(dir);
    try {
      return !(await this.list(parent)).some((x) => x.path === dir && x.type === 'dir');
    } catch (up) {
      if (isUnavailable(up)) throw up;
      return this.folderMissing(parent, up);
    }
  }

  read(path: string): Promise<Buffer> {
    return this.run(async (c) => {
      const chunks: Buffer[] = [];
      const sink = new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          cb();
        },
      });
      await c.downloadTo(sink, abs(path));
      return Buffer.concat(chunks);
    });
  }

  write(path: string, data: Buffer): Promise<void> {
    return this.run(async (c) => {
      await this.mkdirp(c, dirOf(path));
      await c.uploadFrom(Readable.from([data]), abs(path));
    });
  }

  private async mkdirp(c: Client, dir: string): Promise<void> {
    if (!dir) return;
    let cur = '';
    for (const seg of dir.split('/')) {
      cur = cur ? `${cur}/${seg}` : seg;
      try {
        await c.send(`MKD ${abs(cur)}`);
      } catch {
        // Already exists (550). A real failure surfaces on the upload that follows.
      }
    }
  }

  rename(from: string, to: string): Promise<void> {
    return this.run(async (c) => {
      await c.rename(abs(from), abs(to));
    });
  }

  remove(path: string): Promise<void> {
    return this.run(async (c) => {
      await c.remove(abs(path));
    });
  }

  /**
   * Plain RMD: the server refuses it unless the directory is empty (basic-ftp's removeDir is recursive).
   * A folder that is writable by its group or by everyone is kept: an app (PHP uploads, cache) likely writes to
   * it, and a revert would re-create it with the server's default permissions.
   */
  removeEmptyDir(path: string): Promise<void> {
    if (!path) return Promise.reject(new Error('refusing to remove the web root'));
    const removed = this.run(async (c) => {
      const parent = dirOf(path);
      const me = (await c.list(parent ? abs(parent) : '/')).find((f) => f.name === baseOf(path));
      const p = me?.permissions;
      if (p && ((p.group & 2) !== 0 || (p.world & 2) !== 0)) return false;
      await c.send(`RMD ${abs(path)}`);
      return true;
    });
    return removed.then((ok) => {
      if (!ok) throw new Error('kept: writable by group or everyone');
    });
  }

  async close(): Promise<void> {
    this.ended = true;
    await this.queue.catch(() => undefined);
    this.disconnect();
  }

  /** For logs: the file name only, never credentials. */
  toString(): string {
    return `FtpSiteFs(${this.cfg.user}@${this.cfg.host}, ${baseOf('/')})`;
  }
}
