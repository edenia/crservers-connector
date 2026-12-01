import type { Pool } from 'pg';
import type { Config } from '../config.js';
import type { SupportLog } from '../db/support.js';
import type { DeployCore } from '../deploy/core.js';
import { PgDraftLedger } from './budget.js';
import { StarterDrafter, type BudgetAlert, type DraftSettings } from './draft.js';
import { makeProvider } from './providers.js';
import { PgStarterStore, pgServiceLock, StarterSiteService, type StarterDeps } from './site.js';
import { DEFAULT_TEMPLATES_DIR, loadRenderer, type Renderer } from './templates.js';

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
  return ({ spentUsd, limitUsd, level }) => {
    console.warn(JSON.stringify({ t: new Date().toISOString(), event: 'starter_budget', level, spent_usd: spentUsd, limit_usd: limitUsd }));
    support?.record({ kind: 'starter_budget', ok: level !== 'stop', error: `${level}: ${spentUsd.toFixed(2)} of ${limitUsd.toFixed(2)} USD this month` });
  };
}

export async function createStarter(d: { cfg: Config; pool: Pool; core: DeployCore; support?: SupportLog; audit?: StarterDeps['audit'] }): Promise<{ renderer: Renderer; service: StarterSiteService; deps: StarterDeps }> {
  const renderer = await loadRenderer(d.cfg.STARTER_TEMPLATES_DIR || DEFAULT_TEMPLATES_DIR);
  const ledger = new PgDraftLedger(d.pool);
  const drafter = new StarterDrafter({ renderer, ledger, provider: makeProvider(d.cfg), settings: draftSettings(d.cfg), alert: budgetAlert(d.support) });
  const deps: StarterDeps = { renderer, core: d.core, drafter, ledger, store: new PgStarterStore(d.pool), lock: pgServiceLock(d.cfg.DATABASE_URL, d.pool), ...(d.audit ? { audit: d.audit } : {}) };
  return { renderer, service: new StarterSiteService(deps), deps };
}
