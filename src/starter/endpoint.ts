import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { openSiteSetup, verifySigned } from '../auth/sitesetup.js';
import type { SupportLog } from '../db/support.js';
import type { SiteFs } from '../deploy/sitefs.js';
import type { SiteKind, SiteRepo } from '../sites.js';
import { HELPER_INPUT_MAX, type StarterHelpers } from './helpers.js';
import { checkFacts, checkOwnPhoto, StarterError, type StarterSiteService } from './site.js';
import type { OwnPhoto, Renderer } from './templates.js';

/**
 * POST /client-area/starter-site: the client area's "Cree su sitio web" wizard asks the connector to publish the
 * starter site (docs/ARCHITECTURE.md, "Starter sites"). Signed with REQ_KEY like /client-area/events
 * (X-Crs-Signature, `at` within 5 minutes, single-use `nonce`). Not an MCP tool.
 *
 * Body: { at, nonce, service_id, client_id?, action?: "publish" (default) | "check", facts: {…facts v1…} (publish),
 *         photo_files?: { "hero.jpg": base64, … } (publish with facts.photo "own": the client's cover photo),
 *         registration: { account_id?, domain, kind?, protected_dirs?, site_setup? } }  (one ClientAreaSite entry)
 * suggest: { lang, text, name, area? } → { ok: true, description: string | null, outcome }   (chat intake, no site access)
 * parse:   { lang, field: "hours" | "address", text } → { ok: true, hours? | location?, outcome }
 *   outcome "ai" when a field came back; otherwise null/absent fields and the reason (off, service_cap, monthly_limit,
 *   rejected, failed): the client area continues without the helper.
 * check: { ok: true, state: "placeholder" | "starter_unchanged" | "changed" | "unknown", frozen?, and for
 *          starter_unchanged release_id, release_number, url, template, draft, languages, photo? }. No draft, no publish.
 *   registration carries what the consent exchange carries today: the domain, its layout, and (first time) the
 *   deploy user sealed as in the code exchange (node host, user, password; src/auth/sitesetup.ts).
 * Answer: { ok: true, release_id, release_number, draft: "ai" | "plain", url, languages }
 *   `languages` is what was published: the second language is left out when the draft gave no text for it.
 *      or { ok: false, error: "not_placeholder" | "bad_facts" | "registration_failed" | "publish_failed" | "site_frozen" | "busy" | "photo_missing" | "replay" | "bad_request", detail }
 */
export interface StarterEndpointDeps {
  pool: Pool;
  sites: SiteRepo;
  reqKey: Buffer;
  renderer: Renderer;
  service: StarterSiteService;
  openFs: (siteId: string) => Promise<SiteFs>;
  support?: Pick<SupportLog, 'record'>;
  /** Chat-intake helpers (spec decision 19); without them suggest/parse answer 404. */
  helpers?: StarterHelpers;
}

/** Body size limit: facts (a few KB), the sealed deploy user and, when the client uploaded one, the cover photo's five files. */
export const STARTER_BODY_LIMIT = '2500kb';

const KINDS: SiteKind[] = ['main', 'secondary', 'subdomain'];
const STATUS: Record<string, number> = { not_placeholder: 409, bad_facts: 400, site_frozen: 409, busy: 409, photo_missing: 409, publish_failed: 502, registration_failed: 502 };

export function starterSiteEndpoint(d: StarterEndpointDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const j = verifySigned(d.reqKey, body, req.get('x-crs-signature') ?? '');
    if (!j) return void res.status(401).json({ ok: false });
    const serviceId = Number(j.service_id);
    const action = j.action === undefined ? 'publish' : j.action;
    const reg = (j.registration ?? {}) as Record<string, unknown>;
    const domain = typeof reg.domain === 'string' ? reg.domain.toLowerCase() : '';
    const kind = reg.kind === undefined ? undefined : (reg.kind as SiteKind);
    const dirs = reg.protected_dirs === undefined ? [] : reg.protected_dirs;
    if (
      !Number.isInteger(serviceId) || serviceId <= 0 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) || domain.length > 253 ||
      (kind !== undefined && !KINDS.includes(kind)) || !Array.isArray(dirs) || !dirs.every((x) => typeof x === 'string' && x.length <= 255) ||
      (reg.site_setup !== undefined && typeof reg.site_setup !== 'string') ||
      // registration is one ClientAreaSite entry of the consent exchange: its account_id is the service.
      (reg.account_id !== undefined && Number(reg.account_id) !== serviceId) ||
      !['publish', 'check', 'suggest', 'parse'].includes(String(action))
    ) {
      return void res.status(400).json({ ok: false, error: 'bad_request', detail: 'service_id, registration.domain (and registration.account_id = service_id when sent) are required; action is publish, check, suggest or parse' });
    }
    const fresh = await d.pool.query('INSERT INTO client_area_events (nonce, service_id, event) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [j.nonce, serviceId, 'starter_site']);
    if (fresh.rowCount === 0) return void res.status(409).json({ ok: false, error: 'replay' });

    // Chat-intake helpers: no site access at all, only one free answer in and a fact field out (helpers.ts).
    if (action === 'suggest' || action === 'parse') {
      const lang = j.lang === 'en' ? 'en' : j.lang === 'es' ? 'es' : null;
      const text = typeof j.text === 'string' && j.text.length <= 4 * HELPER_INPUT_MAX ? j.text : null;
      const field = j.field === 'hours' || j.field === 'address' ? j.field : null;
      const name = typeof j.name === 'string' ? j.name : '';
      if (!d.helpers || !lang || text === null || (action === 'parse' && !field) || (action === 'suggest' && !name.trim())) {
        return void res.status(d.helpers ? 400 : 404).json({ ok: false, error: 'bad_request', detail: 'suggest needs lang, text and name; parse needs lang, text and field (hours or address)' });
      }
      // A known site that is suspended or terminated gets no helpers (a new service may not be registered yet).
      // Any site of the service suspended or terminated (events freeze every site of the service): no helpers.
      const frozen = (await d.sites.byService(serviceId)).some((s) => s.status !== 'active');
      if (frozen) return void res.json({ ok: true, ...(action === 'suggest' ? { description: null } : {}), outcome: 'off' });
      if (action === 'suggest') {
        const r = await d.helpers.suggest({ serviceId, lang, text, name, ...(typeof j.area === 'string' ? { area: j.area } : {}) });
        return void res.json({ ok: true, description: r.description, outcome: r.outcome });
      }
      const r = await d.helpers.parse({ serviceId, lang, field: field!, text });
      return void res.json({ ok: true, ...(r.hours ? { hours: r.hours } : {}), ...(r.location ? { location: r.location } : {}), outcome: r.outcome });
    }

    const fail = (code: string, detail: string, siteIds: string[] = []) => {
      log({ service_id: serviceId, ok: false, error: code });
      d.support?.record({ kind: 'starter_site', ok: false, error: `${code}: ${detail}`, serviceId, siteIds });
      res.status(STATUS[code] ?? 500).json({ ok: false, error: code, detail });
    };

    let facts;
    let ownPhoto: OwnPhoto | undefined;
    if (action === 'publish') {
      try {
        facts = checkFacts(d.renderer, j.facts, domain);
        ownPhoto = checkOwnPhoto(d.renderer, facts, j.photo_files);
      } catch (e) {
        if (e instanceof StarterError) return fail(e.code, e.detail);
        throw e;
      }
    }

    // Registration, as in the consent exchange: (re)store the deploy user when sent, then the site must exist.
    if (typeof reg.site_setup === 'string') {
      try {
        const s = openSiteSetup(d.reqKey, reg.site_setup);
        await d.sites.upsertSetup({ serviceId, domain, ...(kind ? { kind } : {}), ftpHost: s.ftpHost, ftpUser: s.ftpUser, ftpPassword: s.ftpPassword });
      } catch (e) {
        // The reason stays in the log line only: a parse error could quote decrypted bytes.
        console.error(JSON.stringify({ t: new Date().toISOString(), event: 'starter_site_setup_failed', service_id: serviceId, error: (e as Error).name }));
        return fail('registration_failed', 'Site setup could not be opened');
      }
    }
    const site = await d.sites.byAccount(serviceId, domain);
    if (!site && action === 'check') return void res.json({ ok: true, state: 'unknown' });
    if (!site) return fail('registration_failed', 'No deploy user registered for this site; send registration.site_setup');
    if (kind) {
      await d.sites.setLayout(site.id, kind, dirs as string[]);
      site.kind = kind;
      site.protectedDirs = dirs as string[];
    }

    if (action === 'check') {
      // What the site holds now, without publishing or drafting. `unknown`: the connector can't list the site.
      try {
        // `busy` while a starter publish runs (the lock is probed, not taken), so a check never reads a half-written site.
        // A reused answer needs no FTP connection, so it never waits for (or takes) one of the capped slots.
        const c = (await d.service.reusedCheck(site)) ?? (await withSiteFs(d, site.id, (fs) => d.service.check(site, fs)));
        const st = c.kind === 'starter_unchanged' ? c.state : null;
        const draft = st && Object.values(st.given).some((g) => g && Object.entries(g).some(([k, v]) => k !== 'items' && typeof v === 'string')) ? 'ai' : 'plain';
        log({ service_id: serviceId, ok: true, check: c.kind });
        return void res.json({
          ok: true, state: c.kind, ...(site.status !== 'active' ? { frozen: true } : {}),
          ...(st ? { release_id: st.releaseId, release_number: st.releaseNumber, url: `https://${site.domain}/`, template: st.template, draft, languages: st.facts.languages, ...(st.facts.photo ? { photo: st.facts.photo } : {}) } : {}),
        });
      } catch (e) {
        if (e instanceof StarterError && e.code === 'busy') return fail('busy', e.detail, [site.id]);
        log({ service_id: serviceId, ok: false, check: 'unknown', error: (((e as Error).cause as Error | undefined) ?? (e as Error)).message.slice(0, 120) });
        return void res.json({ ok: true, state: 'unknown' });
      }
    }

    try {
      const r = await withSiteFs(d, site.id, (fs) => d.service.publish({ site, fs, facts: facts!, ...(ownPhoto ? { ownPhoto } : {}) }));
      log({ service_id: serviceId, ok: true, release: r.releaseNumber, draft: r.draft, draft_outcome: r.draftOutcome, mode: r.mode, template: facts!.template, languages: r.languages.length });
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

/** Starter calls holding an FTP connection at once, across all sites; more answer `busy` (the client area retries). */
export const MAX_STARTER_FTP = 4;
let ftpInUse = 0;

/**
 * Opens the site's FTP connection for one starter call and always closes it, errors included. A shared hosting
 * server allows a fixed number of FTP sessions for all its sites (30 on iwx41): a connection left open idles there
 * for minutes and, in a burst, keeps every other client out (incident 2026-12-23). At most MAX_STARTER_FTP at once.
 */
export async function withSiteFs<T>(d: Pick<StarterEndpointDeps, 'openFs'>, siteId: string, fn: (fs: SiteFs) => Promise<T>): Promise<T> {
  if (ftpInUse >= MAX_STARTER_FTP) throw new StarterError('busy', 'Too many starter-site calls are reaching hosting servers right now; try again in a minute');
  ftpInUse++;
  let fs: SiteFs | undefined;
  try {
    fs = await d.openFs(siteId);
    return await fn(fs);
  } finally {
    ftpInUse--;
    await fs?.close().catch(() => undefined);
  }
}
