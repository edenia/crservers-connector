import { createHash } from 'node:crypto';
import { FTPError } from 'basic-ftp';
import { DeployError } from './core.js';

/**
 * Remembers FTP logins the server refused, so a wrong password is not tried again and again.
 *
 * A hosting server's firewall blocks an address after a few refused logins (10 in an hour on our nodes), for every
 * site and every port. The connector reaches all sites from one address, so one site's outdated password could cut
 * off all of them. After a refusal the same login is not tried again until its password changes, or for
 * LOGIN_RETRY_MS (a suspended account comes back with the same password), or until the client area says the service
 * is active again, or until the owner connects an app again (support restored the same password: nothing else says so). A login that hasn't worked in the last LOGIN_TRUST_MS is tried by one call at a time; the others
 * wait for its result.
 */
export const LOGIN_RETRY_MS = 3_600_000;
/** How long a login that worked is trusted: after that, parallel calls share one attempt again. */
export const LOGIN_TRUST_MS = 60_000;

/** An account that just came back may still refuse logins for a moment, so for BACK_MS its first BACK_SHORT
 * refusals count for only BACK_RETRY_MS each. */
const BACK_MS = 300_000;
const BACK_RETRY_MS = 60_000;
const BACK_SHORT = 2;

export const LOGIN_REFUSED_TEXT = 'The site\'s server refused the connector\'s login. Trying again does not help: contact support to renew this site\'s access';

export function loginRefused(cause?: unknown): DeployError {
  const e = new DeployError('login_refused', LOGIN_REFUSED_TEXT);
  if (cause !== undefined) e.cause = cause;
  return e;
}

/** 530 is a refused login, except when the server says it has too many sessions: that passes by itself. */
function isRefusal(e: unknown): boolean {
  return e instanceof FTPError && e.code === 530 && !/maximum|too many|connections/i.test(e.message);
}

/** How often connecting again may try one refused login once more. */
export const RECONNECT_EVERY_MS = 1_200_000;
/** The firewall counts every site of a server together: no such extra try once the server refused this many in REFUSALS_MS. */
export const RECONNECT_MAX_REFUSALS = 5;
const REFUSALS_MS = 3_600_000;

/** `retry`: one try before `until` is allowed (reconnect); `retriedAt`: when the last such try was refused. */
type Refused = { is: 'refused'; until: number; retry?: boolean; retriedAt?: number };
type State = { is: 'works'; at: number } | Refused | { is: 'trying'; result: Promise<unknown> };

/** The server of a login id (FtpLogins.id). */
const hostOf = (id: string): string => id.slice(0, id.indexOf(' '));

export class FtpLogins {
  private readonly logins = new Map<string, State>();
  /** Accounts (server and user) that came back: when, and how many refusals may still count for the short time. */
  private readonly back = new Map<string, { at: number; short: number }>();
  /** When each server refused a login, whichever site's, in the last REFUSALS_MS. */
  private readonly refusals = new Map<string, number[]>();
  /** Extra tries running now, per server. */
  private readonly retrying = new Map<string, number>();

  constructor(
    private readonly retryMs = LOGIN_RETRY_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** One entry per server, user and password: a renewed password starts afresh. */
  static id(host: string, user: string, password: string): string {
    return `${host} ${user} ${createHash('sha256').update(password).digest('hex')}`;
  }

  /** The account is back (unsuspended): its refused logins may be tried again. */
  forget(host: string, user: string): void {
    for (const [k, b] of this.back) if (this.now() - b.at >= BACK_MS) this.back.delete(k);
    this.back.set(`${host} ${user}`, { at: this.now(), short: BACK_SHORT });
    for (const [id, s] of this.logins) if (s.is === 'refused' && id.startsWith(`${host} ${user} `)) this.logins.delete(id);
  }

  /**
   * The owner connected an app to this site again: a refused login gets one more try, at most every RECONNECT_EVERY_MS.
   * Refused again, it waits for as long as it would have without the try.
   */
  reconnect(host: string, user: string): void {
    for (const [id, s] of this.logins) {
      if (s.is !== 'refused' || this.now() >= s.until || !id.startsWith(`${host} ${user} `)) continue;
      if (s.retriedAt === undefined || this.now() - s.retriedAt >= RECONNECT_EVERY_MS) s.retry = true;
    }
  }

  private recentRefusals(host: string): number[] {
    const recent = (this.refusals.get(host) ?? []).filter((t) => this.now() - t < REFUSALS_MS);
    if (recent.length) this.refusals.set(host, recent);
    else this.refusals.delete(host);
    return recent;
  }

  /** Throws when the server refused this login recently, unless it may be tried once more (reconnect). */
  check(id: string): void {
    const s = this.waiting(id);
    const host = hostOf(id);
    if (s && !(s.retry && this.recentRefusals(host).length + (this.retrying.get(host) ?? 0) < RECONNECT_MAX_REFUSALS)) throw loginRefused();
  }

  /** The refusal this login still waits for, if any. */
  private waiting(id: string): Refused | undefined {
    const s = this.logins.get(id);
    return s?.is === 'refused' && this.now() < s.until ? s : undefined;
  }

  /** Runs `attempt` (connect and log in), unless this login was refused recently, or joins the first attempt's result. */
  async login(id: string, attempt: () => Promise<unknown>): Promise<void> {
    const s = this.logins.get(id);
    if (s?.is === 'trying') {
      const failure = await s.result;
      if (failure !== undefined) throw failure;
    }
    this.check(id);
    const known = this.logins.get(id);
    if (known?.is === 'works' && this.now() - known.at < LOGIN_TRUST_MS) return this.attempt(id, attempt);
    const run = this.attempt(id, attempt, this.waiting(id), known?.is === 'refused' ? known.retriedAt : undefined);
    this.logins.set(id, { is: 'trying', result: run.then(() => undefined, (e: unknown) => e) });
    return run;
  }

  /** `early`: the refusal this try doesn't wait for (reconnect). `retriedAt`: when the last such try was refused. */
  private async attempt(id: string, attempt: () => Promise<unknown>, early?: Refused, retriedAt?: number): Promise<void> {
    const host = hostOf(id);
    const started = this.now();
    if (early) this.retrying.set(host, (this.retrying.get(host) ?? 0) + 1);
    try {
      await attempt();
      this.logins.set(id, { is: 'works', at: this.now() });
    } catch (e) {
      if (isRefusal(e)) {
        this.refusals.set(host, [...this.recentRefusals(host), this.now()]);
        const back = this.back.get(id.slice(0, id.lastIndexOf(' ')));
        const justBack = back !== undefined && back.short > 0 && this.now() - back.at < BACK_MS;
        if (justBack) back.short--;
        const until = this.now() + (justBack ? Math.min(BACK_RETRY_MS, this.retryMs) : this.retryMs);
        this.logins.set(id, { is: 'refused', until: early ? Math.min(early.until, until) : until, retriedAt: early ? this.now() : retriedAt });
        throw loginRefused(e);
      }
      // The server didn't answer the login: nothing learned about it.
      if (this.logins.get(id)?.is === 'trying') {
        // Unless the account came back meanwhile (forget): then nothing is left to wait for.
        const back = this.back.get(id.slice(0, id.lastIndexOf(' ')));
        if (early && !(back && back.at >= started)) this.logins.set(id, early);
        else this.logins.delete(id);
      }
      throw e;
    } finally {
      if (early) {
        const n = this.retrying.get(host)! - 1;
        if (n) this.retrying.set(host, n);
        else this.retrying.delete(host);
      }
    }
  }
}

/** The process-wide memory every FtpSiteFs uses. */
export const ftpLogins = new FtpLogins();
