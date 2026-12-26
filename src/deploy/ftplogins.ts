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

/** How often connecting again may free one account's refused login: each time costs one more refusal if it is still wrong. */
export const RECONNECT_EVERY_MS = 1_200_000;
/** The firewall counts every site of a server together: after this many refusals there in REFUSALS_MS, connecting again frees none. */
export const RECONNECT_MAX_REFUSALS = 5;
const REFUSALS_MS = 3_600_000;

type State = { is: 'works'; at: number } | { is: 'refused'; until: number } | { is: 'trying'; result: Promise<unknown> };

export class FtpLogins {
  private readonly logins = new Map<string, State>();
  /** Accounts (server and user) that came back: when, and how many refusals may still count for the short time. */
  private readonly back = new Map<string, { at: number; short: number }>();
  /** Accounts whose refused login was freed by connecting again, and when. */
  private readonly reconnected = new Map<string, number>();
  /** When each server refused a login, whichever site's, in the last REFUSALS_MS. */
  private readonly refusals = new Map<string, number[]>();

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

  /** The owner connected an app to this site again: a refused login may be tried once more, at most every RECONNECT_EVERY_MS. */
  reconnect(host: string, user: string): void {
    const account = `${host} ${user}`;
    for (const [k, at] of this.reconnected) if (this.now() - at >= RECONNECT_EVERY_MS) this.reconnected.delete(k);
    if (this.reconnected.has(account)) return;
    // Logins freed lately count as well as refusals: some may not have been tried yet, and all of them may be refused.
    const freed = [...this.reconnected.keys()].filter((k) => k.startsWith(`${host} `)).length;
    if (this.recentRefusals(host).length + freed >= RECONNECT_MAX_REFUSALS) return;
    for (const [id, s] of this.logins) {
      if (s.is !== 'refused' || !id.startsWith(`${account} `)) continue;
      this.logins.delete(id);
      this.reconnected.set(account, this.now());
    }
  }

  private recentRefusals(host: string): number[] {
    const recent = (this.refusals.get(host) ?? []).filter((t) => this.now() - t < REFUSALS_MS);
    if (recent.length) this.refusals.set(host, recent);
    else this.refusals.delete(host);
    return recent;
  }

  /** Throws when the server refused this login recently. */
  check(id: string): void {
    const s = this.logins.get(id);
    if (s?.is === 'refused' && this.now() < s.until) throw loginRefused();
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
    const run = this.attempt(id, attempt);
    this.logins.set(id, { is: 'trying', result: run.then(() => undefined, (e: unknown) => e) });
    return run;
  }

  private async attempt(id: string, attempt: () => Promise<unknown>): Promise<void> {
    try {
      await attempt();
      this.logins.set(id, { is: 'works', at: this.now() });
    } catch (e) {
      if (isRefusal(e)) {
        const host = id.slice(0, id.indexOf(' '));
        this.refusals.set(host, [...this.recentRefusals(host), this.now()]);
        const back = this.back.get(id.slice(0, id.lastIndexOf(' ')));
        const justBack = back !== undefined && back.short > 0 && this.now() - back.at < BACK_MS;
        if (justBack) back.short--;
        this.logins.set(id, { is: 'refused', until: this.now() + (justBack ? Math.min(BACK_RETRY_MS, this.retryMs) : this.retryMs) });
        throw loginRefused(e);
      }
      // The server didn't answer the login: nothing learned about it.
      if (this.logins.get(id)?.is === 'trying') this.logins.delete(id);
      throw e;
    }
  }
}

/** The process-wide memory every FtpSiteFs uses. */
export const ftpLogins = new FtpLogins();
