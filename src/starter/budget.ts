import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { inServiceTx } from './servicetx.js';
import type { Facts, GivenSlots } from './templates.js';

/**
 * The starter_drafts ledger: one AI draft per service (wizard) and one per service for the staff paid setup,
 * with the worst-case cost reserved before the call, under one lock, so parallel requests can neither draft
 * twice nor pass the monthly limit together. The real cost replaces the reservation when the draft ends.
 */

export type DraftOutcome = 'ai' | 'partial' | 'failed' | 'rejected';

export interface StoredDraft {
  outcome: DraftOutcome | 'pending';
  slots: GivenSlots | null;
  /** The facts the texts were written from (to drop texts of facts changed since). */
  facts: Facts | null;
}

export type Claim =
  | { ok: true; id: string; spentBefore: number }
  | { ok: false; reason: 'used'; existing: StoredDraft }
  | { ok: false; reason: 'monthly_limit'; spent: number };

export interface DraftFinish {
  outcome: DraftOutcome;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  slots: GivenSlots | null;
  facts: Facts | null;
}

export interface DraftLedger {
  claim(input: { serviceId: number; staff: boolean; provider: string; model: string; reservedUsd: number; monthlyLimitUsd: number }): Promise<Claim>;
  finish(id: string, f: DraftFinish): Promise<void>;
  /** The claim no longer counts as the service's draft (its cost still counts toward the month). */
  release(id: string): Promise<void>;
  /** Cost this calendar month (UTC): finished drafts at their real cost, pending ones at their reservation. */
  monthSpend(): Promise<number>;
  get(serviceId: number, staff: boolean): Promise<StoredDraft | null>;
  /**
   * A capped call: reserved under the same lock as drafts, refused past the monthly limit or past the service's cap
   * (calls and dollars, all time) for its group: the chat-intake helpers, or the website form's drafts. Neither
   * uses up the other's cap, and neither counts as the service's one draft.
   */
  claimHelper(input: HelperClaimInput): Promise<HelperClaim>;
}

export type HelperKind = 'suggest' | 'parse' | 'prepare' | 'revise';

export interface HelperClaimInput {
  serviceId: number;
  kind: HelperKind;
  provider: string;
  model: string;
  reservedUsd: number;
  monthlyLimitUsd: number;
  maxCalls: number;
  maxUsd: number;
  /** The draft revision a prepare or revise call works on. */
  round?: number;
}

/** The kinds that share a cap with `kind`. */
const capGroup = (kind: HelperKind): HelperKind[] => (kind === 'suggest' || kind === 'parse' ? ['suggest', 'parse'] : ['prepare', 'revise']);

export type HelperClaim = { ok: true; id: string; spentBefore: number } | { ok: false; reason: 'monthly_limit'; spent: number } | { ok: false; reason: 'service_cap' };

const MONTH = `date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

export class PgDraftLedger implements DraftLedger {
  constructor(private readonly pool: Pool) {}

  async claim(i: { serviceId: number; staff: boolean; provider: string; model: string; reservedUsd: number; monthlyLimitUsd: number }): Promise<Claim> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // One claim at a time across the whole service (the monthly sum is global).
      await c.query('SELECT pg_advisory_xact_lock(727004)');
      // A claim left pending by a crash (pod restart mid-draft) is settled as failed at its reservation.
      await c.query(`UPDATE starter_drafts SET outcome = 'failed', cost_usd = reserved_usd, finished_at = now() WHERE outcome = 'pending' AND created_at < now() - interval '10 minutes'`);
      const ex = (await c.query(`SELECT outcome, slots, facts FROM starter_drafts WHERE service_id = $1 AND staff = $2 AND released_at IS NULL AND kind = 'draft'`, [i.serviceId, i.staff])).rows[0];
      if (ex) {
        await c.query('ROLLBACK');
        return { ok: false, reason: 'used', existing: { outcome: ex.outcome, slots: ex.slots, facts: ex.facts } };
      }
      const spent = Number((await c.query(`SELECT COALESCE(sum(COALESCE(cost_usd, reserved_usd)), 0) AS s FROM starter_drafts WHERE created_at >= ${MONTH}`)).rows[0].s);
      if (spent + i.reservedUsd > i.monthlyLimitUsd) {
        await c.query('ROLLBACK');
        return { ok: false, reason: 'monthly_limit', spent };
      }
      const id = randomUUID();
      await c.query('INSERT INTO starter_drafts (id, service_id, staff, provider, model, reserved_usd) VALUES ($1, $2, $3, $4, $5, $6)', [id, i.serviceId, i.staff, i.provider, i.model, i.reservedUsd]);
      await c.query('COMMIT');
      return { ok: true, id, spentBefore: spent };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async claimHelper(i: HelperClaimInput): Promise<HelperClaim> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(727004)');
      await c.query(`UPDATE starter_drafts SET outcome = 'failed', cost_usd = reserved_usd, finished_at = now() WHERE outcome = 'pending' AND created_at < now() - interval '10 minutes'`);
      // Released rows (an owner change) no longer count toward the service's cap; the month still counts them.
      const used = (await c.query(`SELECT count(*)::int AS n, COALESCE(sum(COALESCE(cost_usd, reserved_usd)), 0) AS usd FROM starter_drafts WHERE service_id = $1 AND kind = ANY($2) AND released_at IS NULL`, [i.serviceId, capGroup(i.kind)])).rows[0];
      if (used.n >= i.maxCalls || Number(used.usd) + i.reservedUsd > i.maxUsd) {
        await c.query('ROLLBACK');
        return { ok: false, reason: 'service_cap' };
      }
      const spent = Number((await c.query(`SELECT COALESCE(sum(COALESCE(cost_usd, reserved_usd)), 0) AS s FROM starter_drafts WHERE created_at >= ${MONTH}`)).rows[0].s);
      if (spent + i.reservedUsd > i.monthlyLimitUsd) {
        await c.query('ROLLBACK');
        return { ok: false, reason: 'monthly_limit', spent };
      }
      const id = randomUUID();
      await c.query('INSERT INTO starter_drafts (id, service_id, staff, provider, model, reserved_usd, kind, round) VALUES ($1, $2, false, $3, $4, $5, $6, $7)', [id, i.serviceId, i.provider, i.model, i.reservedUsd, i.kind, i.round ?? null]);
      await c.query('COMMIT');
      return { ok: true, id, spentBefore: spent };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async finish(id: string, f: DraftFinish): Promise<void> {
    const serviceId = (await this.pool.query('SELECT service_id FROM starter_drafts WHERE id = $1', [id])).rows[0]?.service_id;
    if (serviceId === undefined) return;
    await inServiceTx(this.pool, serviceId, (c) => c.query(
      // Texts and facts are kept unless the service's starter data was forgotten (terminate or owner change) after
      // this draft was claimed: a late write never brings back what a forget removed. Cost and outcome always count.
      `UPDATE starter_drafts d SET outcome = $2, cost_usd = $3, input_tokens = $4, output_tokens = $5,
         slots = CASE WHEN NOT gone.yes THEN $6::jsonb END, facts = CASE WHEN NOT gone.yes THEN $7::jsonb END, finished_at = now()
       FROM (SELECT EXISTS (SELECT 1 FROM starter_drafts x JOIN starter_forgets f ON f.service_id = x.service_id WHERE x.id = $1 AND f.at >= x.created_at) AS yes) gone
       WHERE d.id = $1`,
      [id, f.outcome, f.costUsd, f.inputTokens, f.outputTokens, f.slots ? JSON.stringify(f.slots) : null, f.slots && f.facts ? JSON.stringify(f.facts) : null],
    ));
  }

  async release(id: string): Promise<void> {
    await this.pool.query('UPDATE starter_drafts SET released_at = now() WHERE id = $1', [id]);
  }

  async monthSpend(): Promise<number> {
    return Number((await this.pool.query(`SELECT COALESCE(sum(COALESCE(cost_usd, reserved_usd)), 0) AS s FROM starter_drafts WHERE created_at >= ${MONTH}`)).rows[0].s);
  }

  async get(serviceId: number, staff: boolean): Promise<StoredDraft | null> {
    const r = (await this.pool.query(`SELECT outcome, slots, facts FROM starter_drafts WHERE service_id = $1 AND staff = $2 AND released_at IS NULL AND kind = 'draft'`, [serviceId, staff])).rows[0];
    return r ? { outcome: r.outcome, slots: r.slots, facts: r.facts } : null;
  }
}

/** In-memory ledger for tests and local runs. */
export class MemoryDraftLedger implements DraftLedger {
  readonly rows = new Map<string, { serviceId: number; staff: boolean; reservedUsd: number; at: Date; finish?: DraftFinish; released?: boolean; kind?: HelperKind }>();

  async claim(i: { serviceId: number; staff: boolean; provider: string; model: string; reservedUsd: number; monthlyLimitUsd: number }): Promise<Claim> {
    const ex = [...this.rows.values()].find((r) => r.serviceId === i.serviceId && r.staff === i.staff && !r.released && !r.kind);
    if (ex) return { ok: false, reason: 'used', existing: { outcome: ex.finish?.outcome ?? 'pending', slots: ex.finish?.slots ?? null, facts: ex.finish?.facts ?? null } };
    // No await between the check and the insert: parallel claims see each other, as under the Postgres lock.
    const spent = this.spend();
    if (spent + i.reservedUsd > i.monthlyLimitUsd) return { ok: false, reason: 'monthly_limit', spent };
    const id = randomUUID();
    this.rows.set(id, { serviceId: i.serviceId, staff: i.staff, reservedUsd: i.reservedUsd, at: new Date() });
    return { ok: true, id, spentBefore: spent };
  }

  async claimHelper(i: HelperClaimInput): Promise<HelperClaim> {
    const mine = [...this.rows.values()].filter((r) => r.serviceId === i.serviceId && r.kind && capGroup(i.kind).includes(r.kind) && !r.released);
    const usd = mine.reduce((s, r) => s + (r.finish ? r.finish.costUsd : r.reservedUsd), 0);
    if (mine.length >= i.maxCalls || usd + i.reservedUsd > i.maxUsd) return { ok: false, reason: 'service_cap' };
    const spent = this.spend();
    if (spent + i.reservedUsd > i.monthlyLimitUsd) return { ok: false, reason: 'monthly_limit', spent };
    const id = randomUUID();
    this.rows.set(id, { serviceId: i.serviceId, staff: false, reservedUsd: i.reservedUsd, at: new Date(), kind: i.kind });
    return { ok: true, id, spentBefore: spent };
  }

  async finish(id: string, f: DraftFinish): Promise<void> {
    const r = this.rows.get(id);
    if (r) r.finish = f;
  }

  async release(id: string): Promise<void> {
    const r = this.rows.get(id);
    if (r) r.released = true;
  }

  async monthSpend(): Promise<number> {
    return this.spend();
  }

  private spend(): number {
    const now = new Date();
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    return [...this.rows.values()].filter((r) => r.at.getTime() >= start).reduce((s, r) => s + (r.finish ? r.finish.costUsd : r.reservedUsd), 0);
  }

  async get(serviceId: number, staff: boolean): Promise<StoredDraft | null> {
    const r = [...this.rows.values()].find((x) => x.serviceId === serviceId && x.staff === staff && !x.released && !x.kind);
    return r ? { outcome: r.finish?.outcome ?? 'pending', slots: r.finish?.slots ?? null, facts: r.finish?.facts ?? null } : null;
  }
}
