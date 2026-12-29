import type { DraftLedger, DraftOutcome, HelperKind } from './budget.js';
import { buildRequest, factsForDraft, shownSlots, type DraftRequest } from './prompt.js';
import { ProviderError, type DraftProvider } from './providers.js';
import { stripMarkup } from './sanitize.js';
import type { Facts, GivenSlots, Lang, Renderer, SlotSpec, Template } from './templates.js';
import { checkText, contradicts, fold, indexFacts } from './validate.js';

/**
 * The AI first draft (docs/ARCHITECTURE.md, "Starter sites"): one per service, capped, validated, and never
 * an error for the client. Any failure (off, over the cap or the monthly limit, timeout, refusal, bad output)
 * returns no texts and the renderer uses plain substitution. Logs carry ids, model, tokens, cost and outcome
 * only: never the key, the facts or the generated text.
 */

export interface DraftSettings {
  enabled: boolean;
  maxOutputTokens: number;
  maxUsdPerDraft: number;
  monthlyUsd: number;
  timeoutMs: number;
  priceInPerMTok: number;
  priceOutPerMTok: number;
}

/** A draft of the website form: its own cap per service instead of "one draft", texts kept with the draft, languages asked together. */
export interface FormCall {
  kind: Extract<HelperKind, 'prepare' | 'revise'>;
  round: number;
  maxCalls: number;
  maxUsd: number;
}

export type DraftSkip = 'off' | 'no_key' | 'used' | 'service_cap' | 'over_cap' | 'monthly_limit' | 'no_slots';

export interface DraftResult {
  /** Texts to give the renderer (empty: plain substitution). */
  given: GivenSlots;
  outcome: DraftOutcome | DraftSkip;
  /** Slots rejected by the validator, per language (ids only). */
  rejected: number;
  costUsd: number;
  /** Hero photo the draft picked (one of the template's ids), when the client picked none. */
  photo?: string;
}

export interface Drafter {
  draft(input: { serviceId: number; staff: boolean; tpl: Template; facts: Facts; form?: FormCall }): Promise<DraftResult>;
}

export type BudgetAlert = (e: { spentUsd: number; limitUsd: number; level: 'warn' | 'stop' }) => void;

const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), event: 'starter_draft', ...o }));

/** Rough upper bound of input tokens: 1 token per 3 characters (real ratio is lower), plus room for the schema. */
export function estimateInputTokens(req: DraftRequest): number {
  return Math.ceil((req.system.length + req.user.length + JSON.stringify(req.schema).length) / 3) + 200;
}

export function worstCaseUsd(reqs: DraftRequest[], s: Pick<DraftSettings, 'maxOutputTokens' | 'priceInPerMTok' | 'priceOutPerMTok'>): number {
  return reqs.reduce((sum, r) => sum + (estimateInputTokens(r) * s.priceInPerMTok + s.maxOutputTokens * s.priceOutPerMTok) / 1e6, 0);
}

export class StarterDrafter implements Drafter {
  constructor(
    private readonly d: { renderer: Renderer; ledger: DraftLedger; provider: DraftProvider | null; settings: DraftSettings; alert?: BudgetAlert },
  ) {}

  async draft({ serviceId, staff, tpl, facts, form }: { serviceId: number; staff: boolean; tpl: Template; facts: Facts; form?: FormCall }): Promise<DraftResult> {
    const s = this.d.settings;
    const none = (outcome: DraftSkip): DraftResult => {
      log({ service_id: serviceId, staff, outcome });
      return { given: {}, outcome, rejected: 0, costUsd: 0 };
    };
    if (!s.enabled) return none('off');
    if (!this.d.provider) return none('no_key');
    const provider = this.d.provider;
    const slots = shownSlots(this.d.renderer, tpl, facts);
    if (!slots.length) return none('no_slots');
    const reqs = facts.languages.map((lang) => buildRequest(this.d.renderer, tpl, facts, lang, slots));
    const reserved = worstCaseUsd(reqs, s);
    if (reserved > s.maxUsdPerDraft) return none('over_cap');

    const claimed = { serviceId, provider: provider.name, model: provider.model, reservedUsd: reserved, monthlyLimitUsd: s.monthlyUsd };
    const claim = form ? await this.d.ledger.claimHelper({ ...claimed, ...form }) : await this.d.ledger.claim({ ...claimed, staff });
    if (!claim.ok) {
      if (claim.reason === 'monthly_limit') {
        this.d.alert?.({ spentUsd: claim.spent, limitUsd: s.monthlyUsd, level: 'stop' });
        return none('monthly_limit');
      }
      return none(claim.reason);
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), s.timeoutMs);
    let inTok = 0;
    let outTok = 0;
    let unknownCost = 0;
    const given: GivenSlots = {};
    let photo: string | undefined;
    const errors: string[] = [];
    let rejected = 0;
    try {
      // A failure in one language keeps the other.
      const ask = async (req: DraftRequest): Promise<void> => {
        try {
          const res = await provider.call(req, s.maxOutputTokens, ctrl.signal);
          inTok += res.inputTokens;
          outTok += res.outputTokens;
          const r = this.accept(req, res.json, facts);
          rejected += r.rejected;
          if (Object.keys(r.slots).length || r.items) given[req.lang] = { ...r.slots, ...(r.items ? { items: r.items } : {}) };
          // Only one of the template's photo ids is accepted; anything else is dropped.
          const ph = (res.json as Record<string, unknown> | null)?.photo;
          if (typeof ph === 'string' && req.photoIds.includes(ph)) photo = ph;
        } catch (e) {
          if (e instanceof ProviderError) {
            inTok += e.inputTokens;
            outTok += e.outputTokens;
            // An HTTP error answer is not billed. A timeout or a dropped connection may have been: count that call at
            // its worst case.
            if (!e.inputTokens && !e.outputTokens && !e.reason.startsWith('http_')) unknownCost += worstCaseUsd([req], s);
            errors.push(e.reason);
          } else {
            unknownCost += worstCaseUsd([req], s);
            errors.push('internal');
          }
        }
      };
      if (form) await Promise.all(reqs.map(ask)); // someone is waiting for the preview
      else for (const req of reqs) if (!ctrl.signal.aborted) await ask(req); // out of time: the next one is never sent (and costs nothing)
    } finally {
      clearTimeout(timer);
    }

    rejected += crossCheck(given, facts, slots);
    const costUsd = round6((inTok * s.priceInPerMTok + outTok * s.priceOutPerMTok) / 1e6 + unknownCost);
    const langsDone = Object.keys(given).length;
    const outcome: DraftOutcome = langsDone === 0 ? 'failed' : langsDone < facts.languages.length || rejected > 0 ? 'partial' : 'ai';
    await this.d.ledger.finish(claim.id, { outcome, costUsd, inputTokens: inTok, outputTokens: outTok, slots: langsDone && !form ? given : null, facts: langsDone && !form ? { ...facts, ...(photo ? { photo } : {}) } : null });
    // A draft that failed without costing anything (provider down, key refused) doesn't use up the service's draft.
    if (outcome === 'failed' && costUsd === 0) await this.d.ledger.release(claim.id);
    log({ service_id: serviceId, staff, provider: provider.name, model: provider.model, input_tokens: inTok, output_tokens: outTok, cost_usd: costUsd, outcome, rejected, ...(errors.length ? { errors } : {}) });

    const warnAt = s.monthlyUsd * 0.8;
    const after = claim.spentBefore + costUsd;
    if (this.d.alert && claim.spentBefore < warnAt && after >= warnAt) this.d.alert({ spentUsd: round6(after), limitUsd: s.monthlyUsd, level: after >= s.monthlyUsd ? 'stop' : 'warn' });
    return { given, outcome, rejected, costUsd, ...(photo ? { photo } : {}) };
  }

  /** Sanitizes and validates one language's answer; keeps the slots that pass. */
  private accept(req: DraftRequest, json: unknown, facts: Facts): { slots: Record<string, string>; items?: { name: string; text: string }[]; rejected: number } {
    const obj = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
    const idx = indexFacts(factsForDraft(this.d.renderer, facts, [...req.keys.values()], req.wantItems));
    const slots: Record<string, string> = {};
    let rejected = 0;
    for (const [key, spec] of req.keys) {
      const v = stripMarkup(obj[key]);
      if (!v) continue;
      // The renderer clips long texts at the end, which in the title is the business name: use the fallback instead.
      const tooLong = spec.id === 'meta.title' && [...v].length > spec.max;
      if (tooLong || checkText(v, idx, req.lang, { heading: spec.type === 'heading' })) {
        rejected++;
        continue;
      }
      slots[spec.id] = v;
    }
    let items: { name: string; text: string }[] | undefined;
    if (req.wantItems && Array.isArray(obj.items) && obj.items.length === facts.items!.length) {
      const out = obj.items.map((it: unknown, i: number) => {
        const o = (it ?? {}) as Record<string, unknown>;
        const name = stripMarkup(o.name);
        const text = stripMarkup(o.text);
        const src = facts.items![i]!;
        return { name: name && !checkText(name, idx, req.lang) ? name : '', text: src.text && text && !checkText(text, idx, req.lang) ? text : '' };
      });
      // All or nothing: half-translated items read worse than the items as the client typed them.
      if (out.every((x, i) => x.name && (x.text || !facts.items![i]!.text))) items = out;
      else rejected++;
    }
    return { slots, ...(items ? { items } : {}), rejected };
  }
}

/**
 * With two languages, a slot that says other numbers or emails in one than in the other is dropped in both. A version that
 * only leaves some out stays: each was checked on its own. An English heading isn't checked for names (title case), so it
 * goes when the Spanish one names the business or its area and it doesn't: it may name another place.
 */
function crossCheck(given: GivenSlots, facts: Facts, slots: SlotSpec[]): number {
  const [a, b] = facts.languages as [Lang, Lang?];
  if (!b || !given[a] || !given[b]) return 0;
  const names = [facts.business.name, facts.location?.area].filter((v): v is string => !!v && v.trim().length > 1).map((v) => fold(v.trim()));
  let n = 0;
  for (const { id, type } of slots) {
    const x = given[a]![id];
    const y = given[b]![id];
    if (typeof x !== 'string' || typeof y !== 'string') continue;
    if (contradicts(x, y)) {
      delete given[a]![id];
      delete given[b]![id];
      n++;
    } else if (type === 'heading' && given.es && given.en) {
      const [es, en] = [fold(String(given.es[id])), fold(String(given.en[id]))];
      if (names.some((v) => es.includes(v) && !en.includes(v))) {
        delete given.en[id];
        n++;
      }
    }
  }
  return n;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
