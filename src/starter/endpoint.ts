import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { openSiteSetup, verifySigned } from '../auth/sitesetup.js';
import type { SupportLog } from '../db/support.js';
import type { SiteFs } from '../deploy/sitefs.js';
import type { SiteKind, SiteRepo } from '../sites.js';
import { HELPER_INPUT_MAX, type StarterHelpers } from './helpers.js';
import { MESSAGE_MAX } from './revise.js';
import { checkFacts, StarterError, type StarterSiteService } from './site.js';
import type { Renderer } from './templates.js';
import type { StarterForm, WithFs } from './wizard.js';

/**
 * POST /client-area/starter-site: the client area's "Cree su sitio web" wizard asks the connector to publish the
 * starter site (docs/ARCHITECTURE.md, "Starter sites"). Signed with REQ_KEY like /client-area/events
 * (X-Crs-Signature, `at` within 5 minutes, single-use `nonce`). Not an MCP tool.
 *
 * Body: { at, nonce, service_id, client_id?, action?: "publish" (default) | "check", facts: {…facts v1…} (publish),
 *         registration: { account_id?, domain, kind?, protected_dirs?, site_setup? } }  (one ClientAreaSite entry)
 * suggest: { lang, text, name, area? } → { ok: true, description: string | null, outcome }   (chat intake, no site access)
 * parse:   { lang, field: "hours" | "address", text } → { ok: true, hours? | location?, outcome }
 *   outcome "ai" when a field came back; otherwise null/absent fields and the reason (off, service_cap, monthly_limit,
 *   rejected, failed): the client area continues without the helper.
 * prepare, revise, preview, publish_draft: the website form's unpublished drafts (wizard.ts; docs/ARCHITECTURE.md,
 *   "Website form drafts"); `not_available` when they are not switched on.
 * check: { ok: true, state: "placeholder" | "starter_unchanged" | "changed" | "unknown", frozen?, and for
 *          starter_unchanged release_id, release_number, url, template, draft, languages, photo? }. No draft, no publish.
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
  /** Chat-intake helpers (spec decision 19); without them suggest/parse answer 404. */
  helpers?: StarterHelpers;
  /** The website form's drafts; without them prepare, revise, preview and publish_draft answer not_available. */
  form?: StarterForm;
}

/** Body size limit: facts (a few KB) plus the sealed deploy user. */
export const STARTER_BODY_LIMIT = '64kb';

const KINDS: SiteKind[] = ['main', 'secondary', 'subdomain'];
const STATUS: Record<string, number> = { not_placeholder: 409, bad_facts: 400, site_frozen: 409, busy: 409, publish_failed: 502, registration_failed: 502, draft_gone: 410, draft_changed: 409, cap: 409, changes_used: 409, not_available: 409, prepare_failed: 502 };
const FORM_ACTIONS = ['prepare', 'revise', 'preview', 'publish_draft'];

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
      !['publish', 'check', 'suggest', 'parse', ...FORM_ACTIONS].includes(String(action))
    ) {
      return void res.status(400).json({ ok: false, error: 'bad_request', detail: 'service_id, registration.domain (and registration.account_id = service_id when sent) are required; action is publish, check, suggest, parse, prepare, revise, preview or publish_draft' });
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

    const formAction = FORM_ACTIONS.includes(String(action));
    const clientId = Number(j.client_id);
    const pageLang = j.lang === 'en' || j.lang === 'es' ? j.lang : undefined;
    if (formAction) {
      if (!d.form) return fail('not_available', 'Website form drafts are not switched on here');
      const wrong = formProblem(String(action), j);
      if (wrong) return void res.status(400).json({ ok: false, error: 'bad_request', detail: wrong });
    }

    let facts;
    if (action === 'publish' || (action === 'prepare' && j.start !== 'live')) {
      try {
        facts = checkFacts(d.renderer, j.facts, domain);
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
    if (!site && action === 'preview') return void res.json({ ok: true, exists: false, state: 'ready' });
    if (!site && action === 'check') return void res.json({ ok: true, state: 'unknown' });
    if (!site) return fail('registration_failed', 'No deploy user registered for this site; send registration.site_setup');
    // Without protected_dirs the caller doesn't know the layout: the stored one stays, and is not marked as confirmed.
    if (kind && reg.protected_dirs !== undefined) {
      await d.sites.setLayout(site.id, kind, dirs as string[]);
      site.kind = kind;
      site.protectedDirs = dirs as string[];
    }

    if (formAction) {
      const form = d.form!;
      const withFs: WithFs = (fn) => withSiteFs(d, site.id, fn);
      const draftId = String(j.draft_id);
      const revision = Number(j.revision);
      try {
        let answer: Record<string, unknown>;
        if (action === 'preview') answer = await form.preview(site, clientId, pageLang);
        else if (action === 'prepare') answer = await form.prepare({ site, withFs, clientId, request: String(j.request), ...(facts ? { facts } : {}), choose: Array.isArray(j.choose) ? j.choose.map(String) : [], ...(pageLang ? { lang: pageLang } : {}) });
        else if (action === 'revise') answer = await form.revise({ site, clientId, draftId, revision, lang: pageLang ?? 'es', ...(j.proposal_id === undefined ? { message: String(j.message) } : { proposalId: String(j.proposal_id), accept: (j.accept as unknown[]).map(String) }) });
        else {
          answer = await form.publishDraft({ site, withFs, clientId, draftId, revision });
          d.support?.record({ kind: 'starter_site', ok: true, serviceId, siteIds: [site.id] });
        }
        // Never the facts, the texts or the message.
        if (action !== 'preview') log({ service_id: serviceId, ok: true, action, ...(answer.outcome ? { outcome: answer.outcome } : {}), ...(answer.revision ? { revision: answer.revision } : {}), ...(answer.draft ? { draft: answer.draft } : {}) });
        return void res.json(answer);
      } catch (e) {
        if (e instanceof StarterError) return fail(e.code, e.detail, [site.id]);
        console.error(JSON.stringify({ t: new Date().toISOString(), event: 'starter_form_error', service_id: serviceId, action, error: (((e as Error).cause as Error | undefined) ?? (e as Error)).message.slice(0, 200) }));
        return fail(action === 'publish_draft' ? 'publish_failed' : 'prepare_failed', action === 'publish_draft' ? 'Unexpected error; check the site before trying again' : 'Unexpected error; the live site was not touched', [site.id]);
      }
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
      const r = await withSiteFs(d, site.id, (fs) => d.service.publish({ site, fs, facts: facts! }));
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

/** What is missing or wrong in a website-form call, or null. */
function formProblem(action: string, j: Record<string, unknown>): string | null {
  // A draft is only for the client it was made for, so the call must say who that is.
  if (typeof j.client_id !== 'number' || !Number.isInteger(j.client_id) || j.client_id <= 0) return `${action} needs client_id, a positive whole number`;
  if (action === 'preview') return null;
  if (action === 'prepare') {
    if (typeof j.request !== 'string' || !/^[0-9a-f]{16}$/.test(j.request)) return 'prepare needs request: 16 lowercase hex characters';
    if (j.start !== undefined && j.start !== 'live') return 'start is "live" or left out';
    return j.choose === undefined || (Array.isArray(j.choose) && j.choose.every((c) => c === 'template' || c === 'photo')) ? null : 'choose lists template and photo';
  }
  if (typeof j.draft_id !== 'string' || !Number.isInteger(j.revision)) return `${action} needs draft_id and revision`;
  if (action === 'publish_draft') return null;
  if (j.proposal_id !== undefined) return typeof j.proposal_id === 'string' && Array.isArray(j.accept) && j.message === undefined ? null : 'an answer needs proposal_id and accept (a list), and no message';
  return typeof j.message === 'string' && j.message.trim() && [...j.message].length <= MESSAGE_MAX ? null : `revise needs a message of at most ${MESSAGE_MAX} characters`;
}

const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), event: 'starter_site', ...o }));

/** Starter calls holding an FTP connection at once, across all sites; more answer `busy` (the client area retries). */
export const MAX_STARTER_FTP = 4;
let ftpInUse = 0;

/**
 * Opens the site's FTP connection for one starter call and always closes it, errors included. A shared hosting
 * server allows a fixed number of FTP sessions for all its sites: a connection left open idles there
 * for minutes and, in a burst, keeps every other client out. At most MAX_STARTER_FTP at once.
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
