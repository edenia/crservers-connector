import type { Pool } from 'pg';
import type { Config } from '../config.js';
import type { SupportLog } from '../db/support.js';
import type { DeployCore } from '../deploy/core.js';
import { PgDraftLedger } from './budget.js';
import { StarterDrafter, type BudgetAlert, type DraftSettings } from './draft.js';
import { StarterHelpers, type HelperSettings } from './helpers.js';
import { makeProvider } from './providers.js';
import { PgStarterStore, pgServiceLock, StarterSiteService, type StarterDeps } from './site.js';
import { StarterForm } from './wizard.js';
import { PgFormStore } from './wizardstore.js';
import { DEFAULT_TEMPLATES_DIR, loadRenderer, type Lang, type Renderer } from './templates.js';

/** Why drafts are off from configuration alone, or null when everything they need is set. No budget values live in the code. */
export function draftsOffReason(cfg: Config): string | null {
  if (cfg.STARTER_AI_DRAFTS !== 'on') return 'switched off';
  const missing = [
    !cfg.STARTER_AI_KEY && 'STARTER_AI_KEY',
    !cfg.STARTER_AI_MODEL && 'STARTER_AI_MODEL',
    !(cfg.STARTER_AI_PRICE_INPUT_PER_MTOK > 0) && 'STARTER_AI_PRICE_INPUT_PER_MTOK',
    !(cfg.STARTER_AI_PRICE_OUTPUT_PER_MTOK > 0) && 'STARTER_AI_PRICE_OUTPUT_PER_MTOK',
    !(cfg.STARTER_AI_MAX_USD_PER_DRAFT > 0) && 'STARTER_AI_MAX_USD_PER_DRAFT',
    !(cfg.STARTER_AI_MONTHLY_USD > 0) && 'STARTER_AI_MONTHLY_USD',
  ].filter(Boolean);
  return missing.length ? `not configured: ${missing.join(', ')}` : null;
}

/** Why the chat-intake helpers are off, or null when they may run. */
export function helpersOffReason(cfg: Config): string | null {
  const draft = draftsOffReason(cfg);
  if (draft) return draft;
  if (cfg.STARTER_AI_HELPERS !== 'on') return 'helpers switched off';
  const missing = [!(cfg.STARTER_AI_HELPER_MAX_CALLS > 0) && 'STARTER_AI_HELPER_MAX_CALLS', !(cfg.STARTER_AI_HELPER_MAX_USD > 0) && 'STARTER_AI_HELPER_MAX_USD'].filter(Boolean);
  if (missing.length) return `not configured: ${missing.join(', ')}`;
  // A per-service cap below one call's worst-case output alone would refuse every call.
  const oneCall = (cfg.STARTER_AI_HELPER_MAX_OUTPUT_TOKENS * cfg.STARTER_AI_PRICE_OUTPUT_PER_MTOK) / 1e6;
  if (cfg.STARTER_AI_HELPER_MAX_USD < oneCall) return `misconfigured: STARTER_AI_HELPER_MAX_USD is below one call's worst case (${oneCall.toFixed(4)})`;
  return null;
}

export function helperSettings(cfg: Config): HelperSettings {
  return {
    enabled: helpersOffReason(cfg) === null,
    maxOutputTokens: cfg.STARTER_AI_HELPER_MAX_OUTPUT_TOKENS,
    timeoutMs: cfg.STARTER_AI_HELPER_TIMEOUT_MS,
    maxCallsPerService: cfg.STARTER_AI_HELPER_MAX_CALLS,
    maxUsdPerService: cfg.STARTER_AI_HELPER_MAX_USD,
    monthlyUsd: cfg.STARTER_AI_MONTHLY_USD,
    priceInPerMTok: cfg.STARTER_AI_PRICE_INPUT_PER_MTOK,
    priceOutPerMTok: cfg.STARTER_AI_PRICE_OUTPUT_PER_MTOK,
  };
}

export function draftSettings(cfg: Config): DraftSettings {
  return {
    enabled: draftsOffReason(cfg) === null,
    maxOutputTokens: cfg.STARTER_AI_MAX_OUTPUT_TOKENS,
    maxUsdPerDraft: cfg.STARTER_AI_MAX_USD_PER_DRAFT,
    monthlyUsd: cfg.STARTER_AI_MONTHLY_USD,
    timeoutMs: cfg.STARTER_AI_TIMEOUT_MS,
    priceInPerMTok: cfg.STARTER_AI_PRICE_INPUT_PER_MTOK,
    priceOutPerMTok: cfg.STARTER_AI_PRICE_OUTPUT_PER_MTOK,
  };
}

/**
 * Monthly limit alert: a warning log line and a support record at 80 % (and at 100 %, when drafts stop).
 * The log event `starter_budget` is what monitoring should alert on.
 */
export function budgetAlert(support?: Pick<SupportLog, 'record'>): BudgetAlert {
  // Once per month and level: every refused draft or helper call at the limit would otherwise alert again.
  const sent = new Set<string>();
  return ({ spentUsd, limitUsd, level }) => {
    const key = `${new Date().toISOString().slice(0, 7)}:${level}`;
    if (sent.has(key)) return;
    sent.add(key);
    console.warn(JSON.stringify({ t: new Date().toISOString(), event: 'starter_budget', level, spent_usd: spentUsd, limit_usd: limitUsd }));
    support?.record({ kind: 'starter_budget', ok: level !== 'stop', error: `${level}: ${spentUsd.toFixed(2)} of ${limitUsd.toFixed(2)} USD this month` });
  };
}

export async function createStarter(d: { cfg: Config; pool: Pool; core: DeployCore; support?: SupportLog; audit?: StarterDeps['audit']; formLink?: (siteId: string, draftId: string, lang?: Lang) => Promise<{ url: string; expiresAt: Date }> }): Promise<{ renderer: Renderer; service: StarterSiteService; deps: StarterDeps; helpers: StarterHelpers; form?: StarterForm }> {
  const renderer = await loadRenderer(d.cfg.STARTER_TEMPLATES_DIR || DEFAULT_TEMPLATES_DIR);
  renderer.available(); // a bundle that can't even list its templates fails here, where only starter sites are turned off
  const ledger = new PgDraftLedger(d.pool);
  const provider = makeProvider(d.cfg);
  const drafter = new StarterDrafter({ renderer, ledger, provider, settings: draftSettings(d.cfg), alert: budgetAlert(d.support) });
  const helpers = new StarterHelpers({ renderer, ledger, provider, settings: helperSettings(d.cfg), alert: budgetAlert(d.support) });
  const deps: StarterDeps = { renderer, core: d.core, drafter, ledger, store: new PgStarterStore(d.pool), lock: pgServiceLock(d.cfg.DATABASE_URL, d.pool), ...(d.audit ? { audit: d.audit } : {}) };
  const service = new StarterSiteService(deps);
  // Needs a number of included changes: without it the form's drafts stay off (no default on purpose).
  const form = d.formLink && d.cfg.STARTER_DRAFT_CHANGES > 0
    ? new StarterForm({
        renderer, service, drafter, ledger, provider, ai: draftSettings(d.cfg), store: new PgFormStore(d.pool), sites: deps.store, lock: pgServiceLock(d.cfg.DATABASE_URL, d.pool), link: d.formLink,
        settings: { changes: d.cfg.STARTER_DRAFT_CHANGES, maxCalls: d.cfg.STARTER_DRAFT_MAX_CALLS, maxUsd: d.cfg.STARTER_DRAFT_MAX_USD },
        releasedAt: async (siteId, id) => (await d.core.listReleases(siteId)).find((r) => r.id === id)?.createdAt, alert: budgetAlert(d.support),
      })
    : undefined;
  return { renderer, service, deps, helpers, ...(form ? { form } : {}) };
}
