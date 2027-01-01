import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { FORGET_ON_OWNER_CHANGE } from '../db/cleanup.js';
import { ftpLogins, type FtpLogins } from '../deploy/ftplogins.js';
import type { SiteRepo } from '../sites.js';
import type { ConnectorOAuthProvider } from './provider.js';
import { verifyEvent } from './sitesetup.js';

/**
 * POST /client-area/events: service lifecycle from the client area, signed with REQ_KEY
 * (docs/ARCHITECTURE.md, "Automatic site setup").
 * Each event applies to every site (domain) of the hosting service.
 * - suspend: publishing paused (the client area also suspends the deploy user);
 * - unsuspend: resumed;
 * - terminate: paused for good and every connection revoked;
 * - revoke: the service changed owner; its sites are taken out of every connection.
 * terminate also marks the sites: the daily clean-up deletes their undo copies 7 days later (src/db/cleanup.ts). A new
 * owner keeps them, with the site they belong to, unless the service was terminated: then they go at the event.
 * terminate and revoke also drop the stored starter-site facts and draft texts (src/starter/site.ts).
 */
export function clientAreaEvents(d: { pool: Pool; sites: SiteRepo; provider: Pick<ConnectorOAuthProvider, 'revokeSite'>; reqKey: Buffer; logins?: FtpLogins; forgetStarter?: (serviceId: number, opts: { releaseDraft: boolean }) => Promise<void> }) {
  return async (req: Request, res: Response): Promise<void> => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const ev = verifyEvent(d.reqKey, body, req.get('x-crs-signature') ?? '');
    if (!ev) return void res.status(401).json({ ok: false });
    const fresh = await d.pool.query('INSERT INTO client_area_events (nonce, service_id, event) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [ev.nonce, ev.serviceId, ev.event]);
    if (fresh.rowCount === 0) return void res.json({ ok: true, replay: true });

    // Every domain of the hosting service follows the service.
    const sites = await d.sites.byService(ev.serviceId);
    let revoked = 0;
    if (ev.event === 'suspend') await d.sites.setStatus(ev.serviceId, 'frozen');
    if (ev.event === 'terminate') await d.sites.setTerminated(ev.serviceId);
    if (ev.event === 'unsuspend') {
      await d.sites.setStatus(ev.serviceId, 'active');
      // The same password works again: a login refused while suspended must not keep the site locked out.
      for (const x of await d.sites.ftpUsers(ev.serviceId)) (d.logins ?? ftpLogins).forget(x.host, x.user);
    }
    if (ev.event === 'terminate' || ev.event === 'revoke') for (const site of sites) revoked += await d.provider.revokeSite(site.id);
    // Starter-site facts and draft texts are kept only while the service lives (or stays with its owner).
    // A failure here must not fail the event (its nonce is already spent): logged, the rows stay until a retry by hand.
    if ((ev.event === 'terminate' || ev.event === 'revoke') && d.forgetStarter) {
      // Only an owner change frees the one AI draft for the new owner; a terminated service re-created keeps it used.
      await d.forgetStarter(ev.serviceId, { releaseDraft: ev.event === 'revoke' }).catch((e: Error) => console.error(JSON.stringify({ t: new Date().toISOString(), event: 'starter_forget_failed', service_id: ev.serviceId, error: e.message.slice(0, 200) })));
    }
    if (ev.event === 'revoke') {
      // A failure must not fail the event: logged, and the daily clean-up does it on day 7, unless the site is active again before.
      await d.pool.query(FORGET_ON_OWNER_CHANGE, [ev.serviceId]).catch((e: Error) => console.error(JSON.stringify({ t: new Date().toISOString(), event: 'undo_copies_forget_failed', service_id: ev.serviceId, error: e.message.slice(0, 200) })));
    }
    console.log(JSON.stringify({ t: new Date().toISOString(), event: `client_area_${ev.event}`, service_id: ev.serviceId, sites: sites.length, revoked }));
    res.json({ ok: true });
  };
}
