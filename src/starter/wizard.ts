import type { SiteFs } from '../deploy/sitefs.js';
import type { Site } from '../sites.js';
import type { DraftLedger } from './budget.js';
import { chooseTemplate } from './choose.js';
import type { BudgetAlert, Drafter, FormCall } from './draft.js';
import { cappedCall, type HelperSettings } from './helpers.js';
import type { DraftProvider } from './providers.js';
import { acceptedParts, applyChanges, buildRevise, missedReply, phrases, readRevise, REPLY, revisedReply, staleTexts, type Applied, type Missed, type Revision } from './revise.js';
import { bookkeepingFailed, hasText, onlyLanguages, sameFiles, StarterError, type ServiceLock, type StarterSiteService, type StarterStore } from './site.js';
import type { Facts, GivenSlots, Lang, Renderer } from './templates.js';
import { newId, type Call, type Changes, type FormDraft, type FormRow, type FormStore } from './wizardstore.js';

/**
 * The client area's website form (docs/ARCHITECTURE.md, "Website form drafts"): prepare a draft without publishing,
 * show it, change it by message, and publish exactly what was shown. Nothing here writes to the site except
 * publishDraft, which goes through StarterSiteService.publish and its overwrite checks.
 */

const textPaths = (c: Changes) => c.texts.map((t) => `texts.${t.lang}.${t.slot}`);

export interface FormSettings {
  /** Changes by message included per site, until it is published or its draft expires; 0 = the form's drafts are not available. */
  changes: number;
  maxCalls: number;
  maxUsd: number;
}

export interface FormDeps {
  renderer: Renderer;
  service: StarterSiteService;
  drafter: Drafter;
  ledger: DraftLedger;
  provider: DraftProvider | null;
  /** AI settings of the draft; the caps come from `settings`. */
  ai: Omit<HelperSettings, 'maxCallsPerService' | 'maxUsdPerService'>;
  settings: FormSettings;
  store: FormStore;
  /** The starter store: clock, forgets and the site's status. */
  sites: Pick<StarterStore, 'now' | 'siteActive' | 'forgottenSince'>;
  /** The service's lock, counted apart from publishes: drafts wait for the AI, and must not make publishes busy. */
  lock: ServiceLock;
  /** `lang`: the language of the page that shows it, for the banner. */
  link: (siteId: string, draftId: string, lang?: Lang) => Promise<{ url: string; expiresAt: Date }>;
  /** When the starter release `id` was published (its year is in the footer). */
  releasedAt: (siteId: string, id: string) => Promise<Date | undefined>;
  alert?: BudgetAlert;
}

/** Opens the site's FTP connection for `fn` only: never held during an AI call. */
export type WithFs = <T>(fn: (fs: SiteFs) => Promise<T>) => Promise<T>;

type Answer = Record<string, unknown>;
type Current = FormDraft & { expiresAt: Date };

/** Time for the call that picks the template, before the texts are written. */
const CHOOSE_TIMEOUT_MS = 10_000;

export class StarterForm {
  constructor(private readonly d: FormDeps) {}

  async prepare(i: { site: Site; withFs: WithFs; request: string; clientId: number; facts?: Facts; choose: string[]; lang?: Lang }): Promise<Answer> {
    this.available();
    const { site } = i;
    return this.d.lock(site.serviceId, async () => {
      // The same request again (its answer was lost): the first one's result, and no second AI call.
      const row = await this.d.store.get(site.id);
      if (row?.lastRequest === i.request) {
        if (row.draft?.request === i.request && row.draft.clientId === i.clientId) return this.answer(site, row.draft, i.lang);
        throw new StarterError('prepare_failed', 'This prepare did not finish; send a new one');
      }
      const startedAt = await this.d.sites.now();
      await this.active(site);
      const call: Call = { kind: 'prepare', request: i.request, clientId: i.clientId };
      await this.d.store.begin(site.id, site.serviceId, call);
      return this.ending(site, call, async () => {
        const now = await i.withFs((fs) => this.d.service.classify(site, fs, { light: true }));
        if (now.kind === 'changed' || (!i.facts && now.kind !== 'starter_unchanged')) {
          throw new StarterError('not_placeholder', i.facts ? 'The site has files that are not the hosting placeholder, and it changed since its starter release' : 'The site is not what its last starter release left');
        }
        const state = now.kind === 'starter_unchanged' ? now.state! : null;
        const made = i.facts ? await this.write(site, i.facts, i.choose) : { facts: this.withPhoto(state!.facts), given: state!.given, kind: 'live' as const };
        const files = this.d.renderer.renderSite(made.facts, made.given);
        const draft: FormDraft = {
          draftId: newId(), request: i.request, clientId: i.clientId, revision: 1, ...made,
          designUpdated: !i.facts && !(await this.asPublished(site, state!.releaseId, made, state!.files)),
          baseRelease: state?.releaseId ?? '',
          // Starting over is not a way to get more changes: the count goes on until the site is published.
          changesUsed: row?.changesUsed ?? 0,
        };
        return this.save(site, draft, files, startedAt, i.lang);
      });
    });
  }

  /** Template, cover and texts for the client's facts; plain substitution without AI. */
  private async write(site: Site, input: Facts, choose: string[]): Promise<{ facts: Facts; given: GivenSlots; kind: 'ai' | 'plain' }> {
    let facts = input;
    if (choose.includes('photo')) facts = { ...facts, photo: undefined };
    if (choose.includes('template')) facts = { ...facts, template: await chooseTemplate({ ...this.ai(CHOOSE_TIMEOUT_MS), renderer: this.d.renderer }, site.serviceId, facts) };
    return this.texts(site, facts, 'prepare', 1);
  }

  private async texts(site: Site, input: Facts, kind: FormCall['kind'], round: number): Promise<{ facts: Facts; given: GivenSlots; kind: 'ai' | 'plain' }> {
    const tpl = this.d.renderer.loadTemplate(input.template);
    const offered = (id: string | undefined) => (id && tpl.photos.some((p) => p.id === id) ? id : undefined);
    const { photo: _drop, ...rest } = input;
    const photo = offered(input.photo);
    let facts: Facts = photo ? { ...rest, photo } : rest;
    const res = await this.d.drafter.draft({ serviceId: site.serviceId, staff: false, tpl, facts, form: { kind, round, maxCalls: this.d.settings.maxCalls, maxUsd: this.d.settings.maxUsd } });
    facts = { ...facts, photo: photo ?? offered(res.photo) ?? this.d.renderer.suggestPhoto(tpl, facts) };
    // Without written text for the second language only the main one is shown, as in a publish.
    const second = facts.languages[1];
    if (second && !hasText(res.given[second])) facts = { ...facts, languages: [facts.languages[0]!] };
    const given = onlyLanguages(res.given, facts.languages);
    return { facts, given, kind: Object.values(given).some(hasText) ? 'ai' : 'plain' };
  }

  /** The published facts, with another photo when the template no longer offers theirs (as in a publish). */
  private withPhoto(facts: Facts): Facts {
    const tpl = this.d.renderer.loadTemplate(facts.template);
    return tpl.photos.some((p) => p.id === facts.photo) ? facts : { ...facts, photo: this.d.renderer.suggestPhoto(tpl, facts) };
  }

  /** Whether today's templates still make exactly the live files (the footer carries the year of the publish). */
  private async asPublished(site: Site, releaseId: string, made: { facts: Facts; given: GivenSlots }, files: Record<string, string>): Promise<boolean> {
    const at = await this.d.releasedAt(site.id, releaseId);
    const then = this.d.renderer.renderSite(made.facts, made.given, at?.getUTCFullYear());
    return sameFiles(then, files);
  }

  /** What the page needs after a reload or a lost answer. Reads the database only: no site access, no AI. */
  async preview(site: Site, clientId: number, lang?: Lang): Promise<Answer> {
    this.available();
    let row = await this.d.store.get(site.id);
    // Working without the service's lock: read again (it may have just ended), else the connector stopped meanwhile.
    if (row?.callState === 'working' && !(await this.d.lock.isHeld(site.serviceId))) {
      row = await this.d.store.get(site.id);
      if (row?.callState === 'working') row = { ...row, callState: 'failed' };
    }
    if (!row || (row.lastClient !== clientId && row.draft?.clientId !== clientId)) return { ok: true, exists: false, state: 'ready' };
    const call = { state: row.callState, ...(row.callState === 'failed' ? { failed_action: row.callKind } : {}), last_request: row.lastRequest };
    if (!row.draft || row.draft.clientId !== clientId) return { ok: true, exists: false, ...call };
    return { ...(await this.answer(site, row.draft, lang, row.callState !== 'working')), ...call, exists: true };
  }

  async revise(i: { site: Site; clientId: number; draftId: string; revision: number; lang: Lang } & ({ message: string } | { proposalId: string; accept: string[] })): Promise<Answer> {
    this.available();
    const { site, lang } = i;
    return this.d.lock(site.serviceId, async () => {
      const startedAt = await this.d.sites.now();
      await this.active(site);
      const cur = this.current(await this.d.store.get(site.id), i);
      await this.d.store.begin(site.id, site.serviceId, { kind: 'revise' });
      return this.ending(site, { kind: 'revise' }, async () => {
        const left = this.d.settings.changes - cur.changesUsed;
        if ('proposalId' in i) {
          const p = cur.proposal;
          if (!p || p.id !== i.proposalId) throw new StarterError('draft_changed', 'That question is no longer open');
          const accepted = acceptedParts(this.d.renderer, cur.facts, cur.given, p.proposed, i.accept);
          const dropped = p.proposed.filter((x) => i.accept.includes(x.path) && !accepted.includes(x)).map((x) => ({ path: x.path, why: 'declined' }));
          return this.change(site, cur, p.waiting, accepted, lang, startedAt, missedReply(lang, dropped, cur.facts.languages, [...accepted.map((x) => x.path), ...textPaths(p.waiting)]));
        }
        const req = buildRevise(this.d.renderer, cur.facts, cur.given, i.message, lang);
        const out = await cappedCall(this.ai(this.d.ai.timeoutMs), { serviceId: site.serviceId, kind: 'revise', round: cur.revision + 1 }, req);
        if (out.outcome === 'service_cap') throw new StarterError('cap', 'The changes by message for this site are used up; the draft can still be published');
        if (!out.json) return this.nothing(cur, REPLY[lang].unavailable);
        let r: Revision;
        try {
          r = readRevise(this.d.renderer, cur.facts, cur.given, i.message, out.json);
        } catch (e) {
          out.done('rejected'); // the call was made: its cost is recorded whatever the answer looks like
          bookkeepingFailed('starter_revise_unreadable', site.serviceId, new Error((e as Error).name));
          return this.nothing(cur, REPLY[lang].nothing);
        }
        out.done(r.rejected.length && !r.proposed.length && !phrases(r.changes, [], lang).length ? 'rejected' : 'ai', r.rejected.map((x) => `${x.path}: ${x.why}`));
        const counts = phrases(r.changes, [], lang).length > 0;
        const noneLeft = left <= 0 && (counts || !!r.waiting?.texts);
        if (counts && left <= 0) {
          if (!r.proposed.length) throw new StarterError('changes_used', 'The changes included with this draft are used up; details can still be corrected');
          r.changes = { texts: [], ...(r.changes.itemsSecond ? { itemsSecond: r.changes.itemsSecond } : {}) };
        }
        // With no changes left only details can be corrected: the rest of the message is not named one by one.
        const isDetail = (x: Missed) => x.path !== 'photo' && !x.path.startsWith('texts.');
        // The model may have said itself that there is no such photo.
        const missed = r.rejected.filter((x) => (noneLeft ? isDetail(x) : x.path !== 'photo' || !/foto|photo|imagen|image/i.test(r.notDone)));
        const waits = r.waiting && (left <= 0 ? r.waiting.description && REPLY[lang].descriptionWaits : REPLY[lang].textsWait);
        const note = [
          r.tooManyItems ? REPLY[lang].tooManyItems : '',
          noneLeft ? REPLY[lang].noneLeft : r.notDone,
          missedReply(lang, missed, cur.facts.languages, [...textPaths(r.changes), ...r.proposed.map((x) => x.path)]),
          waits,
        ].filter(Boolean).join(' ');
        if (r.proposed.length) {
          const proposal = { id: newId(), proposed: r.proposed, waiting: r.changes };
          const until = await this.d.store.ask(site.id, cur.draftId, cur.revision, proposal);
          if (!until) throw new StarterError('draft_gone', 'The draft is gone');
          return { ok: true, outcome: 'confirm', draft_id: cur.draftId, revision: cur.revision, proposal_id: proposal.id, proposed: proposal.proposed, reply: [REPLY[lang].confirm, note].filter(Boolean).join(' '), draft_expires_at: until, changes_left: Math.max(0, left), hidden_sections: [] };
        }
        if (!counts) return this.nothing(cur, note || REPLY[lang].nothing);
        return this.change(site, cur, r.changes, [], lang, startedAt, note);
      });
    });
  }

  /** Applies changes and accepted facts as a new revision. */
  private async change(site: Site, cur: Current, changes: Changes, accepted: { path: string; to: unknown; plain?: true }[], lang: Lang, startedAt: Date, note: string): Promise<Answer> {
    if (changes.template) {
      // Texts for places the new template doesn't have are not applied, so they are not reported either.
      const slots = new Set(this.d.renderer.loadTemplate(changes.template).manifest.slots.map((s) => s.id));
      const texts = changes.texts.filter((t) => slots.has(t.slot));
      const kept = accepted.filter((a) => !a.path.startsWith('texts.') || slots.has(a.path.split('.').slice(2).join('.')));
      // The plain wording that comes with a new fact was not asked for: nothing is said about it.
      const gone: Missed[] = [...textPaths({ texts: changes.texts.filter((t) => !texts.includes(t)) }), ...accepted.filter((a) => !kept.includes(a) && !a.plain).map((a) => a.path)].map((path) => ({ path, why: 'no place' }));
      note = [note, missedReply(lang, gone, cur.facts.languages)].filter(Boolean).join(' ');
      changes = { ...changes, texts };
      accepted = kept;
    }
    const counts = phrases(changes, [], lang).length > 0;
    if (!counts && !accepted.length) {
      const until = await this.d.store.ask(site.id, cur.draftId, cur.revision, null); // answered: the question must not come back
      return this.nothing({ ...cur, expiresAt: until ?? cur.expiresAt }, REPLY[lang].kept);
    }
    let next: Applied;
    try {
      next = applyChanges(this.d.renderer, cur.facts, cur.given, changes, accepted);
    } catch (e) {
      // The facts were valid one by one but not together: nothing changes.
      bookkeepingFailed('starter_revise_refused', site.serviceId, new Error((e as Error).name));
      return this.nothing(cur, REPLY[lang].nothing);
    }
    let { facts, given } = next;
    // Texts that say an old fact and weren't replaced go back to plain wording made from the new facts.
    // The texts just accepted or asked for were checked with the new facts already.
    const fresh = new Set([...accepted.filter((a) => a.to).map((a) => a.path), ...changes.texts.map((t) => `texts.${t.lang}.${t.slot}`)]);
    const stale = accepted.length ? staleTexts(this.d.renderer, cur.facts, facts, given).filter((s) => !fresh.has(`texts.${s.lang}.${s.slot}`)) : [];
    for (const s of stale) delete given[s.lang]![s.slot];
    let kind = cur.kind;
    let rewritten = false;
    let leftover = false;
    if (changes.template) {
      const written = await this.texts(site, facts, 'revise', cur.revision + 1);
      // Without new texts, the ones both templates share stay.
      // A language whose texts failed keeps its old ones too: a change never drops a language.
      facts = { ...facts, photo: written.facts.photo };
      // With a new description, the texts of a language that couldn't be written anew may be about another business.
      const another = accepted.some((a) => a.path === 'business.description');
      leftover = another && facts.languages.some((l) => !(written.kind === 'ai' && written.given[l]) && Object.entries(given[l] ?? {}).some(([id, t]) => typeof t === 'string' && t && !fresh.has(`texts.${l}.${id}`)));
      if (written.kind === 'ai') {
        // Texts asked for in the same message win over the newly written ones.
        const slots = new Set(this.d.renderer.loadTemplate(changes.template).manifest.slots.map((s) => s.id));
        // What the page already says stays where the new template has the same place: the owner has read it, and may have
        // asked for it. The new texts fill the other places. With a new description the business may be another one, and old
        // texts can say so in ordinary words that staleTexts doesn't know: then none of them stays.
        const max = new Map(this.d.renderer.loadTemplate(changes.template).manifest.slots.map((s) => [s.id, s.max]));
        const before = given;
        given = { ...given };
        for (const l of facts.languages) {
          // The items' wording belongs to the items, not to the design (applyChanges drops it when they change).
          const old = Object.entries(before[l] ?? {}).filter(([id, t]) => (id === 'items' ? !!t : typeof t === 'string' && t && [...t].length <= (max.get(id) ?? 0) && !another));
          if (!written.given[l]) continue;
          given[l] = { ...written.given[l], ...Object.fromEntries(old) };
          rewritten ||= Object.entries(written.given[l]!).some(([id, t]) => typeof t === 'string' && t && given[l]![id] === t && before[l]?.[id] !== t);
        }
        for (const t of changes.texts) if (slots.has(t.slot) && facts.languages.includes(t.lang)) (given[t.lang] ??= {})[t.slot] = t.text;
        for (const a of accepted) {
          const [, l, ...slot] = a.path.startsWith('texts.') ? a.path.split('.') : [];
          if (l && a.to && !a.plain && slots.has(slot.join('.')) && facts.languages.includes(l as Lang)) (given[l as Lang] ??= {})[slot.join('.')] = String(a.to);
        }
      }
      kind = Object.values(given).some(hasText) ? 'ai' : 'plain';
    } else if (kind !== 'live' || counts) kind = Object.values(given).some(hasText) ? 'ai' : 'plain';
    const files = this.d.renderer.renderSite(facts, given);
    const { proposal: _closed, expiresAt: _old, ...draft } = cur;
    const saved = await this.save(site, { ...draft, facts, given, kind, revision: cur.revision + 1, changesUsed: cur.changesUsed + (counts ? 1 : 0) }, files, startedAt, lang);
    const { photo, ...others } = changes;
    const changed = phrases({ ...others, ...(photo && photo === facts.photo ? { photo } : {}), texts: [...changes.texts, ...stale] }, accepted.map((a) => a.path), lang);
    return { ...saved, outcome: 'changed', changed, reply: revisedReply(lang, changed, [rewritten ? REPLY[lang].rewritten : '', leftover ? REPLY[lang].leftover : '', note]) };
  }

  /** Nothing changed: the draft and its open question stay as they are, and no change is used up. */
  private async nothing(cur: Current, reply: string): Promise<Answer> {
    return { ok: true, outcome: 'nothing', draft_id: cur.draftId, revision: cur.revision, reply, draft_expires_at: cur.expiresAt, changes_left: this.left(cur), hidden_sections: [] };
  }

  async publishDraft(i: { site: Site; withFs: WithFs; clientId: number; draftId: string; revision: number }): Promise<Answer> {
    this.available();
    const { site } = i;
    const earlier = (row: FormRow | null) => {
      const p = row?.published;
      return p && p.draftId === i.draftId && p.revision === i.revision && p.clientId === i.clientId ? p.answer : undefined;
    };
    const before = earlier(await this.d.store.get(site.id));
    if (before) return before;
    let answer: Answer = {};
    let done: Answer | undefined;
    await i.withFs((fs) =>
      this.d.service.publish({
        site,
        fs,
        prepared: async () => {
          const row = await this.d.store.get(site.id);
          done = earlier(row); // the same call may have finished while this one was on its way to the lock
          const cur = this.current(row, i);
          const files = await this.d.store.files(site.id, cur.draftId);
          if (!files.has('index.html')) throw new StarterError('draft_gone', 'The draft is gone');
          return { facts: cur.facts, given: cur.given, files, baseRelease: cur.baseRelease };
        },
        // Still under the lock, so no change to the draft can come in between.
        live: async (r) => {
          answer = { ok: true, release_id: r.releaseId, release_number: r.releaseNumber, draft: r.draft, url: r.url, languages: r.languages };
          const note = () => this.d.store.published(site.id, site.serviceId, { draftId: i.draftId, revision: i.revision, clientId: i.clientId, answer });
          // The site is live: a failure to note it is tried once more and logged, never reported as a failed publish.
          await note().catch(note).catch((e: Error) => bookkeepingFailed('starter_form_publish_note_failed', site.serviceId, e));
        },
      }),
    ).catch((e: unknown) => {
      if (!done) throw e;
      answer = done;
    });
    return answer;
  }

  private available(): void {
    if (this.d.settings.changes <= 0) throw new StarterError('not_available', 'Website form drafts are not switched on here');
  }

  private async active(site: Site): Promise<void> {
    if (site.status !== 'active' || !(await this.d.sites.siteActive(site.id))) throw new StarterError('site_frozen', 'Publishing is paused for this service');
  }

  /** The draft the caller means, or draft_gone / draft_changed. */
  private current(row: FormRow | null, i: { draftId: string; revision: number; clientId: number }): Current {
    const cur = row?.draft;
    if (!cur || cur.draftId !== i.draftId || cur.clientId !== i.clientId) throw new StarterError('draft_gone', 'The draft expired, was replaced or was published');
    if (cur.revision !== i.revision) throw new StarterError('draft_changed', 'The draft has a newer revision');
    return cur;
  }

  /** Runs the work of a call and records how it ended, whatever happens. */
  private async ending(site: Site, call: Call, work: () => Promise<Answer>): Promise<Answer> {
    try {
      const out = await work();
      await this.d.store.end(site.id, 'ready', call);
      return out;
    } catch (e) {
      // The client's own limits and an outdated page are answers, not failures of the call.
      const answered = e instanceof StarterError && (e.code === 'cap' || e.code === 'changes_used' || e.code === 'draft_changed' || e.code === 'draft_gone');
      await this.d.store.end(site.id, answered ? 'ready' : 'failed', call).catch(() => undefined);
      throw e;
    }
  }

  private async save(site: Site, draft: FormDraft, files: Map<string, Buffer>, startedAt: Date, lang?: Lang): Promise<Answer> {
    if (!(await this.d.store.save(site.id, site.serviceId, draft, files, startedAt))) {
      if (!(await this.d.sites.forgottenSince(site.serviceId, startedAt)) && (await this.d.store.get(site.id))) throw new StarterError('draft_changed', 'Something newer took the place of this change');
      throw new StarterError('site_frozen', 'The service was terminated or changed owner while the draft was made');
    }
    const saved = (await this.d.store.get(site.id))?.draft;
    if (saved?.draftId !== draft.draftId) throw new StarterError('draft_gone', 'The draft is gone');
    return this.answer(site, saved, lang);
  }

  private left(d: FormDraft): number {
    return Math.max(0, this.d.settings.changes - d.changesUsed);
  }

  private async answer(site: Site, d: FormDraft & { expiresAt?: Date }, lang?: Lang, withLink = true): Promise<Answer> {
    const link = withLink ? await this.d.link(site.id, d.draftId, lang) : undefined;
    return {
      ok: true, draft_id: d.draftId, revision: d.revision, request: d.request,
      ...(link ? { preview_url: link.url, preview_expires_at: link.expiresAt } : {}),
      ...(d.expiresAt ? { draft_expires_at: d.expiresAt } : {}),
      facts: d.facts, languages: d.facts.languages, draft: d.kind, design_updated: d.designUpdated, changes_left: this.left(d), hidden_sections: [],
      ...(d.proposal ? { proposal_id: d.proposal.id, proposed: d.proposal.proposed } : {}),
    };
  }

  private ai(timeoutMs: number) {
    const { settings: s } = this.d;
    return {
      ledger: this.d.ledger, provider: this.d.provider, ...(this.d.alert ? { alert: this.d.alert } : {}),
      settings: { ...this.d.ai, timeoutMs, enabled: this.d.ai.enabled && s.maxCalls > 0 && s.maxUsd > 0, maxCallsPerService: s.maxCalls, maxUsdPerService: s.maxUsd },
    };
  }
}
