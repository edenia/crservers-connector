import pg, { type Pool } from 'pg';
import { DeployError, NotAllowed, sha256, type DeployCore } from '../deploy/core.js';
import { SITE_GUIDE, SITE_GUIDE_MAX_BYTES } from '../deploy/paths.js';
import type { SiteEntry, SiteFs } from '../deploy/sitefs.js';
import { isSkeletonPath, matchesSkeleton } from '../deploy/skeleton.js';
import type { Site } from '../sites.js';
import type { DraftLedger } from './budget.js';
import { keepsFacts, shownSlots } from './prompt.js';
import { stripMarkup } from './sanitize.js';
import { inServiceTx } from './servicetx.js';
import type { Drafter, DraftResult } from './draft.js';
import { type Facts, type GivenSlots, type Lang, type LangTexts, type Renderer, type Template } from './templates.js';

/**
 * Publishing a starter site (docs/ARCHITECTURE.md, "Starter sites"). The rendered site becomes an ordinary
 * release of the deploy core, so history, undo and the placeholder cleanup work as for any publish. It is
 * refused unless the site holds only the hosting placeholder files, or is exactly what the last starter
 * publish left (template change, facts edit): it never overwrites a client's work.
 */

/** Author of starter releases, as release history and the activity log show it. */
export const STARTER_RELEASE_BY = 'Sitio inicial / Starter site';
/** Author of the draft changes inside the starter release. */
const STARTER_DRAFT_BY = 'CR Servers';

export type StarterErrorCode = 'not_placeholder' | 'bad_facts' | 'site_frozen' | 'busy' | 'publish_failed' | 'draft_gone' | 'draft_changed' | 'cap' | 'changes_used' | 'not_available' | 'prepare_failed';

export class StarterError extends Error {
  constructor(
    readonly code: StarterErrorCode,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'StarterError';
  }
}

export interface StarterState {
  siteId: string;
  serviceId: number;
  template: string;
  facts: Facts;
  /** Draft texts used by the last publish (empty: plain substitution). */
  given: GivenSlots;
  /** Every file the last starter publish wrote: path → sha256. */
  files: Record<string, string>;
  /** The listing of those files right after that publish: path → "size|modified" (cheap change check). */
  listing?: Record<string, string>;
  releaseId: string;
  releaseNumber: number;
}

export interface StarterStore {
  get(siteId: string): Promise<StarterState | null>;
  put(s: StarterState, startedAt: Date): Promise<boolean>;
  /**
   * A terminated service or an owner change (src/auth/events.ts): the stored facts and texts go. Only an owner
   * change (`releaseDraft`) frees the client draft for the new owner; a terminated service that is re-created
   * keeps its one draft used.
   */
  forgetService(serviceId: number, opts?: { releaseDraft?: boolean }): Promise<void>;
  /** The store's clock: a publish takes it when it starts, and passes it to put. */
  now(): Promise<Date>;
  /** Whether the service's starter data was forgotten (terminate or owner change) at or after `at`. */
  forgottenSince(serviceId: number, at: Date): Promise<boolean>;
  /** The site's status as stored now (the caller's copy may be stale). */
  siteActive(siteId: string): Promise<boolean>;
  /** Records the listing for a site whose files a full check found exactly as `releaseId` wrote them. */
  saveListing(siteId: string, releaseId: string, listing: Record<string, string>): Promise<void>;
}

export class PgStarterStore implements StarterStore {
  constructor(private readonly pool: Pool) {}

  async get(siteId: string): Promise<StarterState | null> {
    const r = (await this.pool.query('SELECT site_id, service_id, template, facts, given, files, listing, release_id, release_number FROM starter_sites WHERE site_id = $1', [siteId])).rows[0];
    return r ? { siteId: r.site_id, serviceId: r.service_id, template: r.template, facts: r.facts, given: r.given, files: r.files, ...(r.listing ? { listing: r.listing } : {}), releaseId: r.release_id, releaseNumber: r.release_number } : null;
  }

  /**
   * Saves the starter state, unless the service's starter data was forgotten (terminate or owner change) after the
   * publish started: a late write never brings back what a forget removed. A suspend (no forget) does not block
   * it. Returns whether it was saved.
   */
  async put(s: StarterState, startedAt: Date): Promise<boolean> {
    const r = await inServiceTx(this.pool, s.serviceId, (c) => c.query(
      `INSERT INTO starter_sites (site_id, service_id, template, facts, given, files, release_id, release_number, listing)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $10 WHERE NOT EXISTS (SELECT 1 FROM starter_forgets WHERE service_id = $2 AND at >= $9)
       ON CONFLICT (site_id) DO UPDATE SET template = EXCLUDED.template, facts = EXCLUDED.facts, given = EXCLUDED.given, files = EXCLUDED.files,
         release_id = EXCLUDED.release_id, release_number = EXCLUDED.release_number, listing = EXCLUDED.listing, updated_at = now()`,
      [s.siteId, s.serviceId, s.template, JSON.stringify(s.facts), JSON.stringify(s.given), JSON.stringify(s.files), s.releaseId, s.releaseNumber, startedAt, s.listing ? JSON.stringify(s.listing) : null],
    ));
    return (r.rowCount ?? 0) > 0;
  }

  async now(): Promise<Date> {
    return (await this.pool.query('SELECT now() AS t')).rows[0].t;
  }

  async forgottenSince(serviceId: number, at: Date): Promise<boolean> {
    return (await this.pool.query('SELECT 1 FROM starter_forgets WHERE service_id = $1 AND at >= $2', [serviceId, at])).rowCount! > 0;
  }

  async siteActive(siteId: string): Promise<boolean> {
    return (await this.pool.query(`SELECT 1 FROM sites WHERE id = $1 AND status = 'active'`, [siteId])).rowCount! > 0;
  }

  async saveListing(siteId: string, releaseId: string, listing: Record<string, string>): Promise<void> {
    await this.pool.query('UPDATE starter_sites SET listing = $3 WHERE site_id = $1 AND release_id = $2', [siteId, releaseId, JSON.stringify(listing)]);
  }

  async forgetService(serviceId: number, opts: { releaseDraft?: boolean } = {}): Promise<void> {
    await inServiceTx(this.pool, serviceId, async (c) => {
      // clock_timestamp: later than now() of any draft or publish that started before this forget.
      await c.query('INSERT INTO starter_forgets (service_id, at) VALUES ($1, clock_timestamp()) ON CONFLICT (service_id) DO UPDATE SET at = EXCLUDED.at', [serviceId]);
      await c.query('DELETE FROM starter_sites WHERE service_id = $1', [serviceId]);
      await c.query('DELETE FROM starter_previews WHERE service_id = $1', [serviceId]); // its files go too, and its preview links stop working
      await c.query('UPDATE starter_drafts SET slots = NULL, facts = NULL WHERE service_id = $1', [serviceId]);
      // Owner change: the client draft is released so the new owner can get one (its cost stays in the month).
      if (opts.releaseDraft) await c.query('UPDATE starter_drafts SET released_at = now() WHERE service_id = $1 AND NOT staff AND released_at IS NULL', [serviceId]);
    });
  }
}

export class MemoryStarterStore implements StarterStore {
  readonly rows = new Map<string, StarterState>();
  async get(siteId: string) {
    return this.rows.get(siteId) ?? null;
  }
  readonly forgets = new Map<number, Date>();
  async put(s: StarterState, startedAt: Date) {
    const f = this.forgets.get(s.serviceId);
    if (f && f >= startedAt) return false;
    this.rows.set(s.siteId, structuredClone(s));
    return true;
  }
  async forgetService(serviceId: number, _opts?: { releaseDraft?: boolean }) {
    this.forgets.set(serviceId, new Date());
    for (const [k, v] of this.rows) if (v.serviceId === serviceId) this.rows.delete(k);
  }
  async now() {
    return new Date();
  }
  async forgottenSince(serviceId: number, at: Date) {
    const f = this.forgets.get(serviceId);
    return Boolean(f && f >= at);
  }
  async siteActive(_siteId: string) {
    return true;
  }
  async saveListing(siteId: string, releaseId: string, listing: Record<string, string>) {
    const r = this.rows.get(siteId);
    if (r && r.releaseId === releaseId) r.listing = { ...listing };
  }
}

/** One starter publish per service at a time. `held`: whether the lock is still ours (its connection can drop meanwhile). */
export type ServiceLock = (<T>(serviceId: number, fn: (held: () => boolean) => Promise<T>) => Promise<T>) & {
  /** Whether a starter publish holds the service's lock right now (a quick probe). */
  isHeld(serviceId: number): Promise<boolean>;
};

/** Starter publishes running at once in this process; more answer `busy` (the client area retries). */
export const MAX_CONCURRENT_STARTER = 3;

/**
 * Advisory lock per service on its own connection, never one of the app pool's: a publish holds the lock for
 * up to the draft time and also needs pool connections, so holding pool connections for locks could starve
 * every MCP tool. At most MAX_CONCURRENT_STARTER at once.
 */
export function pgServiceLock(connectionString: string, pool?: Pool, max = MAX_CONCURRENT_STARTER): ServiceLock {
  let running = 0;
  const lock = async <T>(serviceId: number, fn: (held: () => boolean) => Promise<T>): Promise<T> => {
    if (running >= max) throw new StarterError('busy', 'Too many starter sites are being published right now; try again in a minute');
    running++;
    const c = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000, keepAlive: true });
    let held = true;
    // Without a listener, a dropped connection would stop the whole process. It also releases the lock.
    c.on('error', (e: Error) => {
      held = false;
      bookkeepingFailed('starter_lock_lost', serviceId, e);
    });
    try {
      await c.connect();
      const got = (await c.query('SELECT pg_try_advisory_lock(727005, $1) AS ok', [serviceId])).rows[0].ok;
      if (!got) throw new StarterError('busy', 'Another starter publish for this service is running');
      return await fn(() => held); // closing the connection below releases the lock
    } finally {
      running--;
      await c.end().catch(() => undefined);
    }
  };
  // Probe: take and drop the lock at once on a pooled connection (held for two quick queries only).
  const isHeld = async (serviceId: number): Promise<boolean> => {
    if (!pool) return false;
    const c = await pool.connect();
    try {
      const got = (await c.query('SELECT pg_try_advisory_lock(727005, $1) AS ok', [serviceId])).rows[0].ok;
      if (got) await c.query('SELECT pg_advisory_unlock(727005, $1)', [serviceId]);
      return !got;
    } finally {
      c.release();
    }
  };
  return Object.assign(lock, { isHeld });
}

export function memoryServiceLock(): ServiceLock {
  const held = new Set<number>();
  const lock = async <T>(serviceId: number, fn: (held: () => boolean) => Promise<T>): Promise<T> => {
    if (held.has(serviceId)) throw new StarterError('busy', 'Another starter publish for this service is running');
    held.add(serviceId);
    try {
      return await fn(() => true);
    } finally {
      held.delete(serviceId);
    }
  };
  return Object.assign(lock, { isHeld: async (serviceId: number) => held.has(serviceId) });
}

export interface StarterDeps {
  renderer: Renderer;
  core: DeployCore;
  drafter: Drafter;
  ledger: DraftLedger;
  store: StarterStore;
  lock: ServiceLock;
  audit?: { add(siteId: string, clientId: string, action: string, detail?: Record<string, unknown>): Promise<void> };
}

export interface Classified {
  kind: 'placeholder' | 'starter_unchanged' | 'changed';
  state: StarterState | null;
  live: Set<string>;
  /** sha256 of every page file (and the guide) as read for the check. */
  hashes: Map<string, string>;
}

export interface StarterResult {
  releaseId: string;
  releaseNumber: number;
  draft: 'ai' | 'plain';
  /** What happened to the AI draft (for logs and support): ai, partial, failed, used, off, over_cap… */
  draftOutcome: string;
  url: string;
  mode: 'first' | 'update';
  /** Languages published. The second language is left out when it has no written text (draft off or failed). */
  languages: Lang[];
}

/** Hidden files (.htaccess, .well-known/) are not site pages; the guide is checked on its own. */
const isHidden = (p: string) => p.split('/').some((s) => s.startsWith('.'));
const inside = (p: string, dirs: string[]) => dirs.some((d) => p === d || p.startsWith(`${d}/`));

/** Validates the facts the way the endpoint and the CLI both need (throws StarterError bad_facts). */
export function checkFacts(r: Renderer, raw: unknown, domain: string): Facts {
  let facts: Facts;
  try {
    facts = r.validateFacts(structuredClone(raw));
  } catch (e) {
    throw new StarterError('bad_facts', (e as Error).message.slice(0, 200));
  }
  if (!r.available().includes(facts.template)) throw new StarterError('bad_facts', `Template "${facts.template}" is not available yet`);
  if (facts.business.domain && facts.business.domain.toLowerCase() !== domain.toLowerCase()) throw new StarterError('bad_facts', 'business.domain is not the site being published');
  // The domain comes from the site registration, not from what the client typed.
  facts.business.domain = domain.toLowerCase();
  return facts;
}


/** A draft of the website form, published exactly as it was previewed. */
export interface PreparedSite {
  facts: Facts;
  given: GivenSlots;
  files: Map<string, Buffer>;
  /** The starter release it was made on ('' = the hosting placeholder). */
  baseRelease: string;
}

export class StarterSiteService {
  constructor(private readonly d: StarterDeps) {}

  /**
   * Publishes (or re-publishes) the starter site of `site`. `staff` marks a staff draft (paid setup); `given`
   * replaces the draft with texts staff reviewed (CLI). Throws StarterError.
   */
  // The owner's "approve every publish" setting is for assistants' publishes; this one is the owner's own action in
  // the client area (or staff's, after talking to the client), so it publishes directly. Undo works as usual.
  async publish(input: { site: Site; fs: SiteFs; staff?: boolean; given?: GivenSlots } & ({ facts: Facts; prepared?: undefined; live?: undefined } | { facts?: undefined; prepared: () => Promise<PreparedSite>; live: (r: StarterResult) => Promise<void> })): Promise<StarterResult> {
    const { site, fs } = input;
    if (site.status !== 'active') throw new StarterError('site_frozen', 'Publishing is paused for this service');
    return this.d.lock(site.serviceId, async (held) => {
      // Any check that started before this publish took the lock must not keep its answer, even if this publish
      // fails half-way (it is bumped again once the new release is live).
      this.bump(site.serviceId);
      // A forget (terminate or owner change) after this moment wins over this publish's late writes.
      const startedAt = await this.d.store.now();
      // The caller's copy of the site may be stale: read its status again, now that the publish holds the lock.
      if (!(await this.d.store.siteActive(site.id))) throw new StarterError('site_frozen', 'Publishing is paused for this service');
      // Read under the lock: no change to the draft can slip in between.
      const prepared = input.prepared ? await input.prepared() : undefined;
      let facts = prepared ? prepared.facts : input.facts!;
      const tpl = this.d.renderer.loadTemplate(facts.template);
      const checked = await this.classify(site, fs);
      const { kind, state, live } = checked;
      if (kind === 'changed') {
        throw new StarterError('not_placeholder', 'The site has files that are not the hosting placeholder, and it changed since its starter release');
      }
      if (prepared && prepared.baseRelease !== (kind === 'starter_unchanged' ? state!.releaseId : '')) {
        // These very files are live: an earlier try published them and could not note it. Its answer, and no second release.
        if (kind === 'starter_unchanged' && sameFiles(prepared.files, state!.files)) {
          const live: StarterResult = { releaseId: state!.releaseId, releaseNumber: state!.releaseNumber, draft: Object.values(prepared.given).some((g) => g && Object.keys(g).length > 0) ? 'ai' : 'plain', draftOutcome: 'form_draft', url: `https://${site.domain}/`, mode: 'update', languages: facts.languages };
          await input.live?.(live);
          return live;
        }
        throw new StarterError('not_placeholder', 'The site was published again after this draft was made');
      }
      const mode: StarterResult['mode'] = kind === 'starter_unchanged' ? 'update' : 'first';

      // Texts: staff-reviewed ones; else the last starter publish's (update); else the one AI draft.
      let given: GivenSlots;
      let outcome: string;
      let draftPhoto: string | undefined;
      if (prepared) {
        given = prepared.given;
        outcome = 'form_draft';
      } else if (input.given) {
        given = sanitizeGiven(input.given);
        outcome = 'staff_texts';
      } else if (mode === 'update' && state) {
        given = reuseTexts(this.d.renderer, tpl, state.given, state.facts, facts);
        outcome = 'reused';
      } else {
        const res: DraftResult = await this.d.drafter.draft({ serviceId: site.serviceId, staff: Boolean(input.staff), tpl, facts });
        given = res.given;
        outcome = res.outcome;
        draftPhoto = res.photo;
        if (res.outcome === 'used') {
          const stored = await this.d.ledger.get(site.serviceId, Boolean(input.staff));
          given = stored?.slots && stored.facts ? reuseTexts(this.d.renderer, tpl, stored.slots, stored.facts, facts) : {};
          draftPhoto = stored?.facts?.photo;
          outcome = 'used';
        }
      }
      if (!prepared) {
        // Hero photo: the client's pick; else the one kept from the last starter publish (update) or the draft's;
        // else the keyword pre-selection. Only ids the template offers.
        const offered = (id: string | undefined) => (id && tpl.photos.some((p) => p.id === id) ? id : undefined);
        const photo = offered(facts.photo) ?? (mode === 'update' ? offered(state?.facts.photo) : undefined) ?? offered(draftPhoto) ?? this.d.renderer.suggestPhoto(tpl, facts);
        facts = { ...facts, photo };
        given = onlyLanguages(given, facts.languages);
        // Plain substitution can only repeat the facts as the client typed them, in one language: without written
        // text for the second language, publish the main language only (the client area tells the client).
        const second = facts.languages[1];
        if (second && !hasText(given[second])) facts = { ...facts, languages: [facts.languages[0]!] };
      }
      const usedAi = Object.values(given).some((g) => g && Object.keys(g).length > 0);

      const files = prepared?.files ?? this.d.renderer.renderSite(facts, given);
      const guide = files.get(SITE_GUIDE);
      if (guide && guide.length > SITE_GUIDE_MAX_BYTES) throw new StarterError('publish_failed', 'The rendered site guide is over the guide size limit');
      const stale = mode === 'update' && state ? Object.keys(state.files).filter((p) => !files.has(p) && live.has(p)) : [];

      // The draft can take up to the AI timeout: the client (or their assistant, or FTP) may have changed the site
      // meanwhile. Look again, refuse if anything changed, and base every write on what was checked, so a change
      // after this point is a conflict at publish instead of being overwritten.
      const again = await this.classify(site, fs);
      if (again.kind !== kind || again.hashes.size !== checked.hashes.size || [...again.hashes].some(([p, h]) => checked.hashes.get(p) !== h)) {
        throw new StarterError('not_placeholder', 'The site changed while the starter site was being prepared');
      }

      // Terminated or changed owner while the texts were prepared (the AI draft can take seconds): publish nothing,
      // and clear what the draft may have stored after the forget (its row was claimed after this publish started).
      if (await this.d.store.forgottenSince(site.serviceId, startedAt)) {
        await this.d.store.forgetService(site.serviceId);
        throw new StarterError('site_frozen', 'The service was terminated or changed owner while the starter site was prepared');
      }

      const draft = await this.d.core.startDraft(site.id, fs, STARTER_RELEASE_BY);
      try {
        const wrote = await this.d.core.writeFiles(draft.id, site.id, fs, [...files].map(([path, content]) => ({ path, content, baseHash: again.hashes.get(path) ?? '' })), STARTER_DRAFT_BY);
        const bad = wrote.filter((w) => !w.ok);
        if (bad.length) throw new StarterError('publish_failed', `Rendered files refused: ${bad.slice(0, 5).map((w) => `${w.path} (${w.error})`).join(', ')}`);
        if (stale.length) {
          const del = await this.d.core.deleteFiles(draft.id, site.id, fs, stale, STARTER_DRAFT_BY);
          if (del.some((x) => !x.ok)) throw new StarterError('publish_failed', 'Could not remove files of the previous starter version');
        }
        const pv = await this.d.core.preview(draft.id, site.id, fs);
        if (pv.conflicts.length) throw new StarterError('publish_failed', 'The site changed while publishing; try again');
        const release = await this.d.core.publish(draft.id, site.id, fs, STARTER_RELEASE_BY, undefined, site.protectedDirs, () => this.checkMayGoLive(site, startedAt, held));
        this.bump(site.serviceId);
        // What the listing shows for the files just written, so a later `check` can compare listings only.
        const listing = await liveEntries(fs, site.protectedDirs)
          .then((m) => listingOf(m, new Map([...files].filter(([p]) => (!isHidden(p) || p === SITE_GUIDE) && !inside(p, site.protectedDirs)).map(([p, b]) => [p, b.length]))))
          .catch(() => undefined);
        // The site is live from here: bookkeeping failures are logged and retried once, never reported as a
        // failed publish (the client would see an error for a site that is up).
        const record: StarterState = {
          siteId: site.id,
          serviceId: site.serviceId,
          template: facts.template,
          facts,
          given,
          files: Object.fromEntries([...files].map(([p, b]) => [p, sha256(b)])),
          releaseId: release.id,
          releaseNumber: release.number,
          ...(listing && Object.keys(listing).length ? { listing } : {}),
        };
        const saved = await this.d.store.put(record, startedAt).catch(() => this.d.store.put(record, startedAt)).catch((e: Error) => {
          bookkeepingFailed('starter_state_save_failed', site.serviceId, e);
          return true;
        });
        // The service was terminated or changed owner while this publish ran: its starter data stays forgotten.
        if (!saved) bookkeepingFailed('starter_state_skipped_forgotten', site.serviceId, new Error('forgotten during the publish'));
        await this.d.audit
          ?.add(site.id, input.staff ? STARTER_DRAFT_BY : 'owner', 'starter_site', { release: release.number, template: facts.template, template_version: tpl.manifest.version, languages: facts.languages, draft: usedAi ? 'ai' : 'plain', mode, staff: Boolean(input.staff) })
          .catch((e: Error) => bookkeepingFailed('starter_audit_failed', site.serviceId, e));
        const result: StarterResult = { releaseId: release.id, releaseNumber: release.number, draft: usedAi ? 'ai' : 'plain', draftOutcome: outcome, url: `https://${site.domain}/`, mode, languages: facts.languages };
        await input.live?.(result);
        return result;
      } catch (e) {
        await this.d.core.discardDraft(draft.id, site.id).catch(() => undefined);
        if (e instanceof StarterError) throw e;
        if (e instanceof NotAllowed) throw new StarterError(e.code === 'paused' ? 'site_frozen' : 'publish_failed', e.message);
        if (e instanceof DeployError) throw new StarterError('publish_failed', e.message.slice(0, 300));
        throw e;
      }
    });
  }

  /** Right before the first change to the live site: the texts and uploads take a while, and the service may be gone or paused by now. */
  private async checkMayGoLive(site: Site, startedAt: Date, held: () => boolean): Promise<void> {
    try {
      if (await this.d.store.forgottenSince(site.serviceId, startedAt)) {
        await this.d.store.forgetService(site.serviceId); // as in publish: what the draft stored after the forget goes too
        throw new NotAllowed('paused', 'The service was terminated or changed owner while the starter site was prepared');
      }
      if (!(await this.d.store.siteActive(site.id))) throw new NotAllowed('paused', 'Publishing was paused for this service while the starter site was prepared');
    } catch (e) {
      if (e instanceof NotAllowed) throw e;
      bookkeepingFailed('starter_publish_check_failed', site.serviceId, e as Error); // the database's own message stays in the log
      throw new NotAllowed('publish_failed', 'Could not confirm that the site is still active; nothing on the live site changed');
    }
    if (!held()) throw new NotAllowed('publish_failed', 'The connection that keeps other starter publishes out was lost; nothing on the live site changed');
  }

  /**
   * `classify` for the client area's `check`: `busy` while a starter publish for the service runs. It only probes
   * the lock (no connection held, not counted against the publish cap), so dashboards never queue behind publishes.
   */
  async check(site: Site, fs: SiteFs): Promise<Classified> {
    // Registered (and the generation read) before the lock probe: a publish that takes the lock right after the
    // probe still sees this check and makes it drop its answer.
    const key = checkKey(site);
    this.runningFor.set(site.serviceId, (this.runningFor.get(site.serviceId) ?? 0) + 1);
    const generation = this.gens.get(site.serviceId) ?? 0;
    let p: Promise<Classified> | undefined;
    try {
      if (await this.d.lock.isHeld(site.serviceId)) throw new StarterError('busy', 'A starter publish for this service is running');
      // A publish took the lock while the probe was answering: it counts as running.
      if ((this.gens.get(site.serviceId) ?? 0) !== generation) throw new StarterError('busy', 'A starter publish for this service is running');
      // Repeat checks within a few seconds (dashboard reloads, wizard steps) reuse the answer: every check reaches
      // the hosting server over FTP, and bursts of connections can get the connector's address blocked.
      const reused = this.reusedCheck(site);
      if (reused) return await reused;
      p = this.classify(site, fs, { light: true });
      this.running.set(key, { serviceId: site.serviceId, p });
      const result = await p;
      // Keep the answer only if no publish or forget (terminate, owner change) ran meanwhile and none runs now.
      if ((this.gens.get(site.serviceId) ?? 0) === generation && !(await this.d.lock.isHeld(site.serviceId))) {
        for (const [k, v] of this.checked) if (Date.now() - v.at >= CHECK_REUSE_MS) this.checked.delete(k);
        this.checked.set(key, { at: Date.now(), serviceId: site.serviceId, result });
      }
      return result;
    } finally {
      // Only this check's own entry: a publish may have dropped it and a newer check of the site set its own.
      if (p && this.running.get(key)?.p === p) this.running.delete(key);
      const n = (this.runningFor.get(site.serviceId) ?? 1) - 1;
      // The service's counter matters only while a check of it runs; dropping it keeps the map small.
      if (n > 0) this.runningFor.set(site.serviceId, n);
      else {
        this.runningFor.delete(site.serviceId);
        this.gens.delete(site.serviceId);
      }
    }
  }

  /**
   * A check answer that needs no FTP connection: one given less than CHECK_REUSE_MS ago, or the walk another
   * request of the same site is doing now (checks that arrive together share it). The endpoint asks this before
   * opening a connection, so reused answers never take one of the FTP slots.
   */
  reusedCheck(site: Site): Promise<Classified> | undefined {
    const key = checkKey(site);
    const hit = this.checked.get(key);
    if (hit && Date.now() - hit.at < CHECK_REUSE_MS) return Promise.resolve(hit.result);
    return this.running.get(key)?.p;
  }

  /** Forgets a service's starter data (lifecycle events) and every check answer reused for it. */
  async forgetService(serviceId: number, opts?: { releaseDraft?: boolean }): Promise<void> {
    this.bump(serviceId);
    await this.d.store.forgetService(serviceId, opts);
  }

  /** A publish or forget changed what a check would answer: drop reused answers, and any check now running. */
  private bump(serviceId: number) {
    // Only a check running now can be overtaken; with none, there is nothing to count.
    if (this.runningFor.has(serviceId)) this.gens.set(serviceId, (this.gens.get(serviceId) ?? 0) + 1);
    for (const [k, v] of this.checked) if (v.serviceId === serviceId) this.checked.delete(k);
    // A walk running now may be overtaken: later requests must not share it (they get `busy` or walk afresh).
    for (const [k, v] of this.running) if (v.serviceId === serviceId) this.running.delete(k);
  }

  private readonly checked = new Map<string, { at: number; serviceId: number; result: Classified }>();
  private readonly running = new Map<string, { serviceId: number; p: Promise<Classified> }>();
  private readonly runningFor = new Map<number, number>();
  private readonly gens = new Map<number, number>();

  /**
   * What the site holds now (the client area's `check`, and the gate of every publish):
   * placeholder (only untouched placeholder files, or nothing), starter_unchanged (exactly the last starter
   * publish), or changed (anything else).
   */
  async classify(site: Site, fs: SiteFs, opts: { light?: boolean } = {}): Promise<Classified> {
    const state = await this.d.store.get(site.id);
    const entries = await liveEntries(fs, site.protectedDirs);
    const live = new Set(entries.keys());
    // Decide from the file list first: a site with any file that is neither a placeholder file nor one the last
    // starter publish wrote is `changed`, without downloading anything (most sites in use).
    const latest = state ? (await this.d.core.listReleases(site.id))[0] : undefined;
    const mayBeStarter = Boolean(state && latest?.id === state.releaseId && [...live].every((p) => p in state.files || (p !== SITE_GUIDE && isSkeletonPath(p))));
    const mayBePlaceholder = [...live].every((p) => p !== SITE_GUIDE && isSkeletonPath(p));
    if (!mayBeStarter && !mayBePlaceholder) return { kind: 'changed', state, live, hashes: new Map() };
    // `check` only: when every file the last starter publish wrote still lists with the same size and modification
    // time, compare listings instead of downloading the site. Extra files (leftover placeholder files) are still
    // read. A publish never takes this path: it reads and hashes everything, and the deploy core checks again.
    if (opts.light && mayBeStarter && state?.listing) {
      const want = Object.keys(state.files).filter((p) => (!isHidden(p) || p === SITE_GUIDE) && !inside(p, site.protectedDirs));
      const same = want.every((p) => entries.has(p) && state.listing![p] !== undefined && entryKey(entries.get(p)!) === state.listing![p]);
      if (same) {
        let extrasOk = true;
        for (const p of live) {
          if (!(p in state.files) && (p === SITE_GUIDE || !isSkeletonPath(p) || !matchesSkeleton(p, await fs.read(p)))) {
            extrasOk = false;
            break;
          }
        }
        if (extrasOk) return { kind: 'starter_unchanged', state, live, hashes: new Map(Object.entries(state.files)) };
      }
    }
    // Every page file is read once: its hash is what the publish later bases its writes on (overwrite guard).
    const data = new Map<string, Buffer>();
    for (const p of live) data.set(p, await fs.read(p));
    const hashes = new Map([...data].map(([p, b]) => [p, sha256(b)]));
    if (mayBeStarter && state && (await this.unchangedSinceStarter(site, data, state))) {
      // Sites published before listings were kept (or whose listing changed, e.g. a server move): record it now,
      // so the next check can compare listings instead of downloading again.
      if (opts.light) {
        const listing = listingOf(entries, new Map([...data].filter(([p]) => p in state.files).map(([p, b]) => [p, b.length])));
        if (listing && JSON.stringify(listing) !== JSON.stringify(state.listing ?? null)) {
          await this.d.store.saveListing(site.id, state.releaseId, listing).catch(() => undefined);
        }
      }
      return { kind: 'starter_unchanged', state, live, hashes };
    }
    if (mayBePlaceholder && placeholderOnly(data)) return { kind: 'placeholder', state, live, hashes };
    return { kind: 'changed', state, live, hashes };
  }

  /** The newest release is the starter one, and every page file (and the guide) is exactly what it wrote. */
  private async unchangedSinceStarter(site: Site, data: Map<string, Buffer>, state: StarterState): Promise<boolean> {
    const latest = (await this.d.core.listReleases(site.id))[0];
    if (!latest || latest.id !== state.releaseId) return false;
    const want = Object.keys(state.files).filter((p) => (!isHidden(p) || p === SITE_GUIDE) && !inside(p, site.protectedDirs));
    for (const p of want) {
      const b = data.get(p);
      if (!b || sha256(b) !== state.files[p]) return false;
    }
    // Anything else must be an untouched placeholder file: the core's cleanup skips a site that has other sites'
    // folders in it, so those can stay next to the starter site.
    for (const [p, b] of data) if (!(p in state.files) && (p === SITE_GUIDE || !isSkeletonPath(p) || !matchesSkeleton(p, b))) return false;
    return true;
  }
}

/** Page files of the site (not hidden, not in another site's folder), plus the guide when it exists. */
async function liveEntries(fs: SiteFs, protectedDirs: string[]): Promise<Map<string, SiteEntry>> {
  const out = new Map<string, SiteEntry>();
  for (const e of await fs.walk()) {
    if (e.type !== 'file' || inside(e.path, protectedDirs)) continue;
    if (!isHidden(e.path) || e.path === SITE_GUIDE) out.set(e.path, e);
  }
  return out;
}

/** Reused check answers are per site and per layout (a changed list of other sites' folders changes the answer). */
const checkKey = (site: Site) => `${site.id}|${site.protectedDirs.join('\n')}`;

/** What a listing says about a file, compared between the last starter publish and a later check. */
const entryKey = (e: SiteEntry) => `${e.size}|${e.modified}`;

/**
 * The listing keys of the given files (path → length), or undefined when it can't be trusted: every file must list
 * with its real size and an exact MLSD time (ISO, to the second). The LIST fallback's "Dec 23 14:05" (local time,
 * to the minute) is not kept, so such servers always take the full check.
 */
function listingOf(entries: Map<string, SiteEntry>, sizes: Map<string, number>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [p, size] of sizes) {
    const e = entries.get(p);
    if (!e || e.size !== size || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(e.modified)) return undefined;
    out[p] = entryKey(e);
  }
  return Object.keys(out).length ? out : undefined;
}

/** How long a `check` answer is reused for the same site. */
export const CHECK_REUSE_MS = 30_000;

/** Only the hosting placeholder files (exact content), or nothing. A site guide means someone set the site up. */
function placeholderOnly(data: Map<string, Buffer>): boolean {
  for (const [p, b] of data) if (p === SITE_GUIDE || !isSkeletonPath(p) || !matchesSkeleton(p, b)) return false;
  return true;
}

/** Whether these are exactly the files of a release (path and hash). */
export const sameFiles = (files: Map<string, Buffer>, released: Record<string, string>) => files.size === Object.keys(released).length && [...files].every(([p, b]) => released[p] === sha256(b));

export const hasText = (g: LangTexts | undefined) => Boolean(g && Object.entries(g).some(([k, v]) => k !== 'items' && typeof v === 'string' && v.trim()));

export function onlyLanguages(given: GivenSlots, langs: Lang[]): GivenSlots {
  const out: GivenSlots = {};
  for (const l of langs) if (given[l]) out[l] = given[l];
  return out;
}

/**
 * Texts kept from an earlier draft for new facts: a slot whose facts changed gets plain substitution, and item
 * translations go when the items changed (their names or texts, not a price). A template change keeps the slots both
 * templates share.
 */
export function reuseTexts(r: Renderer, tpl: Template, given: GivenSlots, oldFacts: Facts, newFacts: Facts): GivenSlots {
  // Kept texts are checked again against the new facts: a text may mention a fact its slot doesn't list.
  const allowed = keepsFacts(r, tpl, oldFacts, newFacts);
  // Prices never go to the draft, so a new price leaves its texts valid.
  const drafted = (f: Facts) => JSON.stringify((f.items ?? []).map(({ name, text }) => [name, text ?? '']));
  const itemsSame = drafted(oldFacts) === drafted(newFacts);
  const same = (p: string) => (p === 'items' ? itemsSame : JSON.stringify(r.fact(oldFacts, p) ?? null) === JSON.stringify(r.fact(newFacts, p) ?? null));
  const ids = new Map(tpl.manifest.slots.map((s) => [s.id, s]));
  const out: GivenSlots = {};
  for (const lang of newFacts.languages) {
    const g = given[lang];
    if (!g) continue;
    const keep: LangTexts = {};
    for (const [id, text] of Object.entries(g)) {
      if (id === 'items' || typeof text !== 'string') continue;
      const spec = ids.get(id);
      if (spec && ['business.name', ...spec.facts].every(same) && allowed(text, lang)) keep[id] = text;
    }
    if (g.items && itemsSame) keep.items = g.items;
    if (Object.keys(keep).length) out[lang] = keep;
  }
  return out;
}

/** Staff-edited texts skip the validator (staff reviewed them) but still become plain text. */
function sanitizeGiven(given: GivenSlots): GivenSlots {
  const out: GivenSlots = {};
  for (const [lang, g] of Object.entries(given ?? {}) as [Lang, LangTexts | undefined][]) {
    if ((lang !== 'es' && lang !== 'en') || !g || typeof g !== 'object') continue;
    const t: LangTexts = {};
    for (const [id, v] of Object.entries(g)) {
      if (id === 'items' && Array.isArray(v)) t.items = v.map((it) => ({ name: stripMarkup((it as { name?: unknown })?.name), text: stripMarkup((it as { text?: unknown })?.text) }));
      else if (typeof v === 'string' && stripMarkup(v)) t[id] = stripMarkup(v);
    }
    out[lang] = t;
  }
  return out;
}

export function bookkeepingFailed(event: string, serviceId: number, e: Error): void {
  console.error(JSON.stringify({ t: new Date().toISOString(), event, service_id: serviceId, error: e.message.slice(0, 200) }));
}
