import { DeployError } from './core.js';

/**
 * A limit on the FTP connections this process holds per hosting server, for everything the connector does.
 *
 * A shared hosting server accepts a fixed number of FTP sessions for all its clients together (30 on our nodes)
 * and refuses the rest. An assistant that reads 30 files at once used to open 30 sessions and shut everyone else
 * out for a moment (2026-12-23). Extra connections wait their turn here instead, first come, first served, and one site can't take every place.
 */
export const MAX_FTP_PER_HOST = 8;
/** Of those, how many one site may use at once, so a busy site always leaves places for the others. */
export const MAX_FTP_PER_SITE = 4;
/** How long a connection waits for its turn before the call fails with "try again". */
export const FTP_WAIT_MS = 30_000;
/** While others wait, a connection that has done nothing for this long gives up its place (it reconnects on its next use). */
export const FTP_IDLE_MS = 1_000;

/** What the assistant reads per file; tools add the Spanish text. */
export const UNAVAILABLE_TEXT = 'The site\'s server did not accept the connection; try again in a minute';

/** The site's server can't be reached, or took too long: nothing is known about the site's files. */
export function unavailable(cause?: unknown): DeployError {
  const e = new DeployError('unavailable', UNAVAILABLE_TEXT);
  if (cause !== undefined) e.cause = cause;
  return e;
}

/** The site could not be reached, refused logins included. */
export function isUnavailable(e: unknown): boolean {
  return e instanceof DeployError && (e.code === 'unavailable' || e.code === 'login_refused');
}

/** Something that holds a place: it says how long it has been idle (0 = working) and can be told to give it up. */
export interface SlotHolder {
  /** The site (its FTP user) the connection is for. */
  readonly site: string;
  idleMs(): number;
  /** Close the connection and release the place. Only called while idle. */
  yieldSlot(): void;
}

interface Waiter {
  holder: SlotHolder;
  ok: () => void;
  timer: NodeJS.Timeout;
}

interface Host {
  held: Set<SlotHolder>;
  waiting: Waiter[];
  sweep?: NodeJS.Timeout;
}

export class FtpSlots {
  private readonly hosts = new Map<string, Host>();

  constructor(
    private readonly max = MAX_FTP_PER_HOST,
    private readonly perSite = MAX_FTP_PER_SITE,
    private readonly waitMs = FTP_WAIT_MS,
    private readonly idleMs = FTP_IDLE_MS,
  ) {}

  /** Resolves when `holder` has a place on `host`; rejects with `unavailable` after the wait. */
  acquire(host: string, holder: SlotHolder): Promise<void> {
    let h = this.hosts.get(host);
    if (!h) this.hosts.set(host, (h = { held: new Set(), waiting: [] }));
    const at = h;
    // Whoever still waits is held back by a limit of its own, so nobody is overtaken here.
    if (this.fits(at, holder)) {
      at.held.add(holder);
      return Promise.resolve();
    }
    return new Promise((ok, no) => {
      const w: Waiter = {
        holder,
        ok,
        timer: setTimeout(() => {
          at.waiting = at.waiting.filter((x) => x !== w);
          this.settle(host, at);
          no(unavailable(new Error(`no free FTP connection within ${this.waitMs} ms`)));
        }, this.waitMs),
      };
      at.waiting.push(w);
      // Calls can wait on each other (one holds a connection and waits for a draft's lock, whose owner waits for a
      // connection), so idle connections are taken back while anyone waits.
      at.sweep ??= setInterval(() => this.reclaim(at), Math.max(10, this.idleMs / 4));
    });
  }

  release(host: string, holder: SlotHolder): void {
    const h = this.hosts.get(host);
    if (!h || !h.held.delete(holder)) return;
    for (const w of [...h.waiting]) {
      if (h.held.size >= this.max) break;
      if (!this.fits(h, w.holder)) continue;
      h.waiting = h.waiting.filter((x) => x !== w);
      clearTimeout(w.timer);
      h.held.add(w.holder);
      w.ok();
    }
    this.settle(host, h);
  }

  private fits(h: Host, x: SlotHolder): boolean {
    if (h.held.size >= this.max) return false;
    let same = 0;
    for (const y of h.held) if (y.site === x.site) same++;
    return same < this.perSite;
  }

  private reclaim(h: Host): void {
    let need = h.waiting.length;
    for (const x of [...h.held]) {
      if (need <= 0) return;
      if (x.idleMs() < this.idleMs) continue;
      x.yieldSlot();
      need--;
    }
  }

  private settle(host: string, h: Host): void {
    if (h.waiting.length) return;
    clearInterval(h.sweep);
    h.sweep = undefined;
    if (!h.held.size) this.hosts.delete(host);
  }
}

/** The process-wide limit every FtpSiteFs uses. */
export const ftpSlots = new FtpSlots();
