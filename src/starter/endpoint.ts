import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { openSiteSetup, verifySigned } from '../auth/sitesetup.js';
import type { SupportLog } from '../db/support.js';
import type { SiteFs } from '../deploy/sitefs.js';
import type { SiteKind, SiteRepo } from '../sites.js';
import { checkFacts, StarterError, type StarterSiteService } from './site.js';
import type { Renderer } from './templates.js';

/**
 * POST /client-area/starter-site: the client area's "Cree su sitio web" wizard asks the connector to publish the
 * starter site (docs/ARCHITECTURE.md, "Starter sites"). Signed with REQ_KEY like /client-area/events
 * (X-Crs-Signature, `at` within 5 minutes, single-use `nonce`). Not an MCP tool.
 *
 * Body: { at, nonce, service_id, facts: {…facts v1…},
 *         registration: { domain, kind?, protected_dirs?, site_setup? } }
 *   registration carries what the consent exchange carries today: the domain, its layout, and (first time) the
 *   deploy user sealed as in the code exchange (node host, user, password; src/auth/sitesetup.ts).
 * Answer: { ok: true, release_id, release_number, draft: "ai" | "plain", url, languages }
 *   `languages` is what was published: the second language is left out when the draft gave no text for it.
 *      or { ok: false, error: "not_placeholder" | "bad_facts" | "registration_failed" | "publish_failed" | "site_frozen" | "busy" | "replay" | "bad_request", detail }
 */
export interface StarterEndpointDeps {
  pool: Pool;
  sites: SiteRepo;
  reqKey: Buffer;
  renderer: Renderer;
  service: StarterSiteService;
  openFs: (siteId: string) => Promise<SiteFs>;
  support?: Pick<SupportLog, 'record'>;
}

/** Body size limit: facts (a few KB) plus the sealed deploy user. */
export const STARTER_BODY_LIMIT = '64kb';

const KINDS: SiteKind[] = ['main', 'secondary', 'subdomain'];
const STATUS: Record<string, number> = { not_placeholder: 409, bad_facts: 400, site_frozen: 409, busy: 409, publish_failed: 502, registration_failed: 502 };

export function starterSiteEndpoint(d: StarterEndpointDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const j = verifySigned(d.reqKey, body, req.get('x-crs-signature') ?? '');
    if (!j) return void res.status(401).json({ ok: false });
    const serviceId = Number(j.service_id);
    const reg = (j.registration ?? {}) as Record<string, unknown>;
    const domain = typeof reg.domain === 'string' ? reg.domain.toLowerCase() : '';
    const kind = reg.kind === undefined ? undefined : (reg.kind as SiteKind);
    const dirs = reg.protected_dirs === undefined ? [] : reg.protected_dirs;
    if (
      !Number.isInteger(serviceId) || serviceId <= 0 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) || domain.length > 253 ||
      (kind !== undefined && !KINDS.includes(kind)) || !Array.isArray(dirs) || !dirs.every((x) => typeof x === 'string' && x.length <= 255) ||
      (reg.site_setup !== undefined && typeof reg.site_setup !== 'string')
    ) {
      return void res.status(400).json({ ok: false, error: 'bad_request', detail: 'service_id and registration.domain are required' });
    }
    const fresh = await d.pool.query('INSERT INTO client_area_events (nonce, service_id, event) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [j.nonce, serviceId, 'starter_site']);
    if (fresh.rowCount === 0) return void res.status(409).json({ ok: false, error: 'replay' });

    const fail = (code: string, detail: string, siteIds: string[] = []) => {
      log({ service_id: serviceId, ok: false, error: code });
      d.support?.record({ kind: 'starter_site', ok: false, error: `${code}: ${detail}`, serviceId, siteIds });
      res.status(STATUS[code] ?? 500).json({ ok: false, error: code, detail });
    };

    let facts;
    try {
      facts = checkFacts(d.renderer, j.facts, domain);
    } catch (e) {
      if (e instanceof StarterError) return fail(e.code, e.detail);
      throw e;
    }

    // Registration, as in the consent exchange: (re)store the deploy user when sent, then the site must exist.
    if (typeof reg.site_setup === 'string') {
      try {
        const s = openSiteSetup(d.reqKey, reg.site_setup);
        await d.sites.upsertSetup({ serviceId, domain, ...(kind ? { kind } : {}), ftpHost: s.ftpHost, ftpUser: s.ftpUser, ftpPassword: s.ftpPassword });
      } catch (e) {
        return fail('registration_failed', `Site setup could not be opened (${(e as Error).message.slice(0, 80)})`);
      }
    }
    const site = await d.sites.byAccount(serviceId, domain);
    if (!site) return fail('registration_failed', 'No deploy user registered for this site; send registration.site_setup');
    if (kind) {
      await d.sites.setLayout(site.id, kind, dirs as string[]);
      site.kind = kind;
      site.protectedDirs = dirs as string[];
    }

    try {
      const r = await d.service.publish({ site, fs: await d.openFs(site.id), facts });
      log({ service_id: serviceId, ok: true, release: r.releaseNumber, draft: r.draft, draft_outcome: r.draftOutcome, mode: r.mode, template: facts.template, languages: facts.languages.length });
      d.support?.record({ kind: 'starter_site', ok: true, serviceId, siteIds: [site.id] });
      res.json({ ok: true, release_id: r.releaseId, release_number: r.releaseNumber, draft: r.draft, url: r.url, languages: r.languages });
    } catch (e) {
      if (e instanceof StarterError) return fail(e.code, e.detail, [site.id]);
      console.error(JSON.stringify({ t: new Date().toISOString(), event: 'starter_site_error', service_id: serviceId, error: (e as Error).message.slice(0, 200) }));
      return fail('publish_failed', 'Unexpected error while publishing', [site.id]);
    }
  };
}

const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), event: 'starter_site', ...o }));
