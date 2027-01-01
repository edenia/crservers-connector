import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { open, seal } from './crypto.js';
import type { FtpSiteConfig } from './deploy/ftpfs.js';
import { NotAllowed } from './deploy/core.js';

/**
 * Sites the connector can publish to: one per domain of a hosting service (main domain, secondary
 * domains and subdomains), each with its own jailed deploy FTP user. Registered by automatic site
 * setup on the first connection (src/auth/sitesetup.ts), or by hand (src/cli/site-add.ts).
 */
export type SiteKind = 'main' | 'secondary' | 'subdomain';

export interface Site {
  id: string;
  serviceId: number;
  domain: string;
  kind: SiteKind;
  status: 'active' | 'frozen';
  /** The client asked to approve every publish in the browser ("Aprobar cada publicación"). */
  approveEveryPublish: boolean;
  /** Folders of this site that hold other sites (a subdomain's files live inside its parent's folder). */
  protectedDirs: string[];
  /** When the client area last confirmed kind and protectedDirs (null: only stored at sign-in). */
  layoutCheckedAt: Date | null;
}

const COLS = 'id, service_id, domain, kind, status, approve_every_publish, protected_dirs, layout_checked_at';

export class SiteRepo {
  constructor(
    private readonly pool: Pool,
    private readonly encryptionKey: Buffer,
  ) {}

  /** One site of a service: the given domain, or the main domain when none is given. */
  async byAccount(serviceId: number, domain?: string): Promise<Site | undefined> {
    const r = domain
      ? await this.pool.query(`SELECT ${COLS} FROM sites WHERE service_id = $1 AND domain = $2`, [serviceId, domain.toLowerCase()])
      : await this.pool.query(`SELECT ${COLS} FROM sites WHERE service_id = $1 ORDER BY (kind = 'main') DESC, created_at LIMIT 1`, [serviceId]);
    return r.rows[0] && toSite(r.rows[0]);
  }

  /** Every site of a service. */
  async byService(serviceId: number): Promise<Site[]> {
    const r = await this.pool.query(`SELECT ${COLS} FROM sites WHERE service_id = $1 ORDER BY (kind = 'main') DESC, domain`, [serviceId]);
    return r.rows.map(toSite);
  }

  async byId(id: string): Promise<Site | undefined> {
    const r = await this.pool.query(`SELECT ${COLS} FROM sites WHERE id = $1`, [id]);
    return r.rows[0] && toSite(r.rows[0]);
  }

  /**
   * Right before a publish or revert goes live: the site must still be active and the connection must still have it.
   * Both can change after the call started, while it waits for the hosting layout or uploads. Throws NotAllowed.
   * An approval knows the app, not the connection: only connections made before the app asked count, so that a new
   * owner who connects the same app doesn't revive a request made under the previous one.
   */
  async checkMayPublish(siteId: string, app: { grantId: string } | { clientId: string; connectedBy?: Date }): Promise<void> {
    const [column, value, by] = 'grantId' in app ? ['g.id::text', app.grantId, null] : ['g.client_id::text', app.clientId, app.connectedBy ?? null];
    let row: { status: Site['status']; connected: boolean } | undefined;
    try {
      row = (await this.pool.query(
        `SELECT s.status, EXISTS (
           SELECT 1 FROM grant_sites gs JOIN grants g ON g.id = gs.grant_id
           WHERE gs.site_id = s.id AND g.revoked_at IS NULL AND g.permission = 'publish' AND ${column} = $2
             AND ($3::timestamptz IS NULL OR date_trunc('milliseconds', g.created_at) <= $3)
         ) AS connected FROM sites s WHERE s.id = $1`,
        [siteId, value, by],
      )).rows[0];
    } catch (e) {
      console.error(JSON.stringify({ t: new Date().toISOString(), event: 'publish_check_failed', site_id: siteId, error: (e as Error).message.slice(0, 160) }));
      throw new NotAllowed('publish_failed', 'Could not confirm that the site is still active; nothing on the live site changed');
    }
    if (!row?.connected) throw new NotAllowed('disconnected', 'Nothing on the live site changed');
    if (row.status !== 'active') throw new NotAllowed('paused', 'Nothing on the live site changed');
  }

  async byIds(ids: string[]): Promise<Site[]> {
    if (!ids.length) return [];
    const r = await this.pool.query(`SELECT ${COLS} FROM sites WHERE id = ANY($1::uuid[]) ORDER BY domain`, [ids]);
    return r.rows.map(toSite);
  }

  async add(input: { serviceId: number; domain: string; ftpHost: string; ftpUser: string; ftpPassword: string; kind?: SiteKind }): Promise<Site> {
    const id = randomUUID();
    const r = await this.pool.query(
      `INSERT INTO sites (id, service_id, domain, kind, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLS}`,
      [id, input.serviceId, input.domain.toLowerCase(), input.kind ?? 'main', input.ftpHost, input.ftpUser, seal(this.encryptionKey, input.ftpPassword)],
    );
    return toSite(r.rows[0]);
  }

  /**
   * Automatic setup: registers the site, or replaces its deploy credentials when the client area
   * created or reset the deploy user. Leaves a frozen site frozen (the lifecycle events decide that).
   * `kind` is for a new site only: a known site's kind changes with its folders, in setLayout.
   */
  async upsertSetup(input: { serviceId: number; domain: string; kind?: SiteKind; ftpHost: string; ftpUser: string; ftpPassword: string }): Promise<Site> {
    const r = await this.pool.query(
      `INSERT INTO sites (id, service_id, domain, kind, ftp_host, ftp_user, ftp_password_enc) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (service_id, domain) DO UPDATE SET ftp_host = EXCLUDED.ftp_host, ftp_user = EXCLUDED.ftp_user, ftp_password_enc = EXCLUDED.ftp_password_enc
       RETURNING ${COLS}`,
      [randomUUID(), input.serviceId, input.domain.toLowerCase(), input.kind ?? 'main', input.ftpHost, input.ftpUser, seal(this.encryptionKey, input.ftpPassword)],
    );
    return toSite(r.rows[0]);
  }

  /**
   * The hosting layout as the client area saw it at this connection (subdomains can come and go).
   * `ifStill`: store it only if the layout wasn't confirmed again since that time (null: never confirmed).
   */
  async setLayout(siteId: string, kind: SiteKind, protectedDirs: string[], ifStill?: Date | null): Promise<void> {
    await this.pool.query(
      `UPDATE sites SET kind = $2, protected_dirs = $3, layout_checked_at = now()
       WHERE id = $1 AND ($4 OR date_trunc('milliseconds', layout_checked_at) IS NOT DISTINCT FROM $5::timestamptz)`,
      [siteId, kind, protectedDirs, ifStill === undefined, ifStill ?? null],
    );
  }

  /** Every site of the service (lifecycle events apply to the whole hosting service). A service that is or was active until now isn't terminated: also when it was set active by hand, with the mark still there. */
  async setStatus(serviceId: number, status: Site['status']): Promise<Site[]> {
    const r = await this.pool.query(`UPDATE sites SET status = $2, terminated_at = CASE WHEN $2 = 'active' OR status = 'active' THEN NULL ELSE terminated_at END WHERE service_id = $1 RETURNING ${COLS}`, [serviceId, status]);
    return r.rows.map(toSite);
  }

  /**
   * The service was terminated: paused, and marked so that its undo copies go 7 days later (src/db/cleanup.ts). The event
   * sent twice doesn't start the wait again; a mark left on a site that was active since (set by hand) doesn't count.
   */
  async setTerminated(serviceId: number): Promise<void> {
    await this.pool.query(`UPDATE sites SET status = 'frozen', terminated_at = CASE WHEN status = 'active' THEN now() ELSE COALESCE(terminated_at, now()) END WHERE service_id = $1`, [serviceId]);
  }

  /** Server (host:port) and user of every site of the service, as src/deploy/ftplogins.ts keys them. No passwords. */
  async ftpUsers(serviceId: number): Promise<{ host: string; user: string }[]> {
    const r = await this.pool.query('SELECT ftp_host, ftp_user FROM sites WHERE service_id = $1', [serviceId]);
    return r.rows.map((row) => ({ host: `${row.ftp_host}:21`, user: row.ftp_user }));
  }

  /** The same for these sites only. */
  async ftpUsersOf(siteIds: string[]): Promise<{ host: string; user: string }[]> {
    const r = await this.pool.query('SELECT ftp_host, ftp_user FROM sites WHERE id = ANY($1::uuid[])', [siteIds]);
    return r.rows.map((row) => ({ host: `${row.ftp_host}:21`, user: row.ftp_user }));
  }

  async ftpConfig(siteId: string): Promise<FtpSiteConfig> {
    const r = await this.pool.query('SELECT ftp_host, ftp_user, ftp_password_enc FROM sites WHERE id = $1', [siteId]);
    const row = r.rows[0];
    if (!row) throw new Error('Unknown site');
    return { host: row.ftp_host, user: row.ftp_user, password: open(this.encryptionKey, row.ftp_password_enc), secure: true };
  }
}

type Row = { id: string; service_id: number; domain: string; kind: SiteKind; status: Site['status']; approve_every_publish: boolean; protected_dirs: string[] | null; layout_checked_at: Date | null };

function toSite(row: Row): Site {
  return {
    id: row.id,
    serviceId: row.service_id,
    domain: row.domain,
    kind: row.kind,
    status: row.status,
    approveEveryPublish: row.approve_every_publish,
    protectedDirs: row.protected_dirs ?? [],
    layoutCheckedAt: row.layout_checked_at ?? null,
  };
}
