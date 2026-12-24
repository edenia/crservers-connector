import { createHash } from 'node:crypto';
import { FTPError } from 'basic-ftp';
import { DeployError } from './core.js';

/**
 * Remembers FTP logins the server refused, so a wrong password is not tried again and again.
 *
 * A hosting server's firewall blocks an address after a few refused logins (10 in an hour on our nodes), for every
 * site and every port. The connector reaches all sites from one address, so one site's outdated password could cut
 * off all of them. After a refusal the same login is not tried again until its password changes, or for
 * LOGIN_RETRY_MS (a suspended account comes back with the same password). A login that hasn't worked yet in this
 * process is tried by one call at a time; the others wait for its result.
 */
export const LOGIN_RETRY_MS = 3_600_000;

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

type State = { is: 'works' } | { is: 'refused'; at: number } | { is: 'trying'; result: Promise<unknown> };

export class FtpLogins {
  private readonly logins = new Map<string, State>();

  constructor(
    private readonly retryMs = LOGIN_RETRY_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** One entry per server, user and password: a renewed password starts afresh. */
  static id(host: string, user: string, password: string): string {
    return `${host} ${user} ${createHash('sha256').update(password).digest('hex')}`;
  }

  /** Throws when the server refused this login recently. */
  check(id: string): void {
    const s = this.logins.get(id);
    if (s?.is === 'refused' && this.now() - s.at < this.retryMs) throw loginRefused();
  }

  /** Runs `attempt` (connect and log in), unless this login was refused recently, or joins the first attempt's result. */
  async login(id: string, attempt: () => Promise<unknown>): Promise<void> {
    const s = this.logins.get(id);
    if (s?.is === 'trying') {
      const failure = await s.result;
      if (failure !== undefined) throw failure;
    }
    this.check(id);
    if (this.logins.get(id)?.is === 'works') return this.attempt(id, attempt);
    const run = this.attempt(id, attempt);
    this.logins.set(id, { is: 'trying', result: run.then(() => undefined, (e: unknown) => e) });
    return run;
  }

  private async attempt(id: string, attempt: () => Promise<unknown>): Promise<void> {
    try {
      await attempt();
      this.logins.set(id, { is: 'works' });
    } catch (e) {
      if (isRefusal(e)) {
        this.logins.set(id, { is: 'refused', at: this.now() });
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
