import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { inServiceTx } from './servicetx.js';
import type { Facts, GivenSlots } from './templates.js';

/**
 * Unpublished drafts of the client area's website form (starter_previews): one row per site with its newest call
 * and its current draft. Rows go 7 days after the last change (src/db/cleanup.ts), and at once when the service is
 * terminated or changes owner (PgStarterStore.forgetService). The client's messages are never stored.
 */

export const FORM_DRAFT_DAYS = 7;

/** One question to the client: values to confirm, and the other changes of the same message, which wait with it. */
export interface Proposal {
  id: string;
  proposed: { path: string; from: unknown; to: unknown; plain?: true }[];
  waiting: Changes;
}

/** Changes to a draft that need no confirmation. */
export interface Changes {
  texts: { lang: 'es' | 'en'; slot: string; text: string }[];
  template?: string;
  photo?: string;
  color?: string;
  /** Names and texts of the items in the site's second language, when the items change. */
  itemsSecond?: { name: string; text: string }[];
}

export interface FormDraft {
  draftId: string;
  /** The prepare that made it. */
  request: string;
  /** The client it was made for: nobody else sees, changes or publishes it. */
  clientId: number;
  revision: number;
  facts: Facts;
  given: GivenSlots;
  kind: 'ai' | 'plain' | 'live';
  designUpdated: boolean;
  /** The starter release it was made on ('' = the hosting placeholder). */
  baseRelease: string;
  /** Changes by message that worked, since the last publish. */
  changesUsed: number;
  proposal?: Proposal;
}

export interface Published {
  draftId: string;
  revision: number;
  clientId: number;
  answer: Record<string, unknown>;
}

export interface FormRow {
  callKind: 'prepare' | 'revise';
  callState: 'working' | 'ready' | 'failed';
  lastRequest: string;
  lastClient: number;
  draft?: FormDraft & { expiresAt: Date };
  changesUsed: number;
  published?: Published;
}

export type Call = { kind: 'prepare'; request: string; clientId: number } | { kind: 'revise' };

export interface FormStore {
  get(siteId: string): Promise<FormRow | null>;
  /** The newest call starts working. A prepare leaves the current draft as it is until the new one is ready. */
  begin(siteId: string, serviceId: number, call: Call): Promise<void>;
  /** This call ended without a new draft. A call that lost its lock says nothing about the newer one. */
  end(siteId: string, state: 'ready' | 'failed', call: Call): Promise<void>;
  /**
   * Saves the draft and its files. False, and nothing saved, when the service's data was forgotten (terminate, owner
   * change) since `startedAt`, or when something newer took its place: any newer call for a prepare; a prepare or another revision for a change.
   */
  save(siteId: string, serviceId: number, d: FormDraft, files: Map<string, Buffer>, startedAt: Date): Promise<boolean>;
  /** Keeps the question open on the draft (null: closes it). The draft's new end, or null when that revision is no longer the current one. */
  ask(siteId: string, draftId: string, revision: number, proposal: Proposal | null): Promise<Date | null>;
  files(siteId: string, draftId: string): Promise<Map<string, Buffer>>;
  /** The draft went live: its texts and files go, the answer stays for a repeated publish_draft. */
  published(siteId: string, serviceId: number, p: Published): Promise<void>;
}

const LIFE = `now() + interval '${FORM_DRAFT_DAYS} days'`;
const NO_DRAFT = `draft_id = NULL, request = NULL, client_id = NULL, revision = 0, facts = NULL, given = NULL, draft_kind = NULL, design_updated = false, base_release = '', proposal = NULL`;
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));

export class PgFormStore implements FormStore {
  constructor(private readonly pool: Pool) {}

  async get(siteId: string): Promise<FormRow | null> {
    const r = (await this.pool.query('SELECT * FROM starter_previews WHERE site_id = $1 AND expires_at > now()', [siteId])).rows[0];
    if (!r) return null;
    return {
      callKind: r.call_kind,
      callState: r.call_state,
      lastRequest: r.last_request,
      lastClient: r.last_client,
      changesUsed: r.changes_used,
      ...(r.published ? { published: r.published } : {}),
      ...(r.draft_id
        ? {
            draft: {
              draftId: r.draft_id, request: r.request, clientId: r.client_id, revision: r.revision, facts: r.facts, given: r.given, kind: r.draft_kind,
              designUpdated: r.design_updated, baseRelease: r.base_release, changesUsed: r.changes_used, ...(r.proposal ? { proposal: r.proposal } : {}), expiresAt: r.expires_at,
            },
          }
        : {}),
    };
  }

  async begin(siteId: string, serviceId: number, call: Call): Promise<void> {
    if (call.kind === 'revise') {
      await this.pool.query(`UPDATE starter_previews SET call_kind = 'revise', call_state = 'working' WHERE site_id = $1`, [siteId]);
      return;
    }
    await inServiceTx(this.pool, serviceId, async (c) => {
      // A row past its time is a new start: nothing of the old draft may show again.
      await c.query('DELETE FROM starter_previews WHERE site_id = $1 AND expires_at <= now()', [siteId]);
      await c.query(
        `INSERT INTO starter_previews (site_id, service_id, call_kind, call_state, last_request, last_client, expires_at) VALUES ($1, $2, 'prepare', 'working', $3, $4, ${LIFE})
         ON CONFLICT (site_id) DO UPDATE SET service_id = EXCLUDED.service_id, call_kind = 'prepare', call_state = 'working', last_request = EXCLUDED.last_request, last_client = EXCLUDED.last_client,
           expires_at = CASE WHEN starter_previews.draft_id IS NULL THEN EXCLUDED.expires_at ELSE starter_previews.expires_at END`,
        [siteId, serviceId, call.request, call.clientId],
      );
    });
  }

  async end(siteId: string, state: 'ready' | 'failed', call: Call): Promise<void> {
    await this.pool.query(`UPDATE starter_previews SET call_state = $2 WHERE site_id = $1 AND call_state = 'working' AND call_kind = $3 AND ($4::text IS NULL OR last_request = $4)`, [siteId, state, call.kind, call.kind === 'prepare' ? call.request : null]);
  }

  async save(siteId: string, serviceId: number, d: FormDraft, files: Map<string, Buffer>, startedAt: Date): Promise<boolean> {
    return inServiceTx(this.pool, serviceId, async (c) => {
      const r = await c.query(
        `UPDATE starter_previews SET call_state = 'ready', draft_id = $3, request = $4, client_id = $5, revision = $6, facts = $7, given = $8, draft_kind = $9, design_updated = $10,
           base_release = $11, changes_used = $12, proposal = NULL, published = NULL, expires_at = ${LIFE}
         WHERE site_id = $1 AND NOT EXISTS (SELECT 1 FROM starter_forgets WHERE service_id = $2 AND at >= $13)
           AND CASE WHEN $6 = 1 THEN last_request = $4 AND call_kind = 'prepare' AND call_state = 'working' ELSE call_kind = 'revise' AND draft_id = $3 AND revision = $6 - 1 END`,
        [siteId, serviceId, d.draftId, d.request, d.clientId, d.revision, json(d.facts), json(d.given), d.kind, d.designUpdated, d.baseRelease, d.changesUsed, startedAt],
      );
      if (!r.rowCount) return false;
      const paths = [...files.keys()];
      await c.query('DELETE FROM starter_preview_files WHERE site_id = $1 AND path <> ALL($2)', [siteId, paths]);
      await c.query(
        `INSERT INTO starter_preview_files (site_id, path, content) SELECT $1, f.path, f.content FROM unnest($2::text[], $3::bytea[]) AS f (path, content)
         ON CONFLICT (site_id, path) DO UPDATE SET content = EXCLUDED.content`,
        [siteId, paths, [...files.values()]],
      );
      return true;
    });
  }

  async ask(siteId: string, draftId: string, revision: number, proposal: Proposal | null): Promise<Date | null> {
    const r = await this.pool.query(`UPDATE starter_previews SET proposal = $4, call_state = 'ready', expires_at = ${LIFE} WHERE site_id = $1 AND draft_id = $2 AND revision = $3 AND call_kind = 'revise' RETURNING expires_at`, [siteId, draftId, revision, proposal && json(proposal)]);
    return r.rows[0]?.expires_at ?? null;
  }

  async files(siteId: string, draftId: string): Promise<Map<string, Buffer>> {
    const r = await this.pool.query('SELECT f.path, f.content FROM starter_preview_files f JOIN starter_previews p ON p.site_id = f.site_id WHERE p.site_id = $1 AND p.draft_id = $2 ORDER BY f.path', [siteId, draftId]);
    return new Map(r.rows.map((x) => [x.path, x.content]));
  }

  async published(siteId: string, serviceId: number, p: Published): Promise<void> {
    await inServiceTx(this.pool, serviceId, async (c) => {
      const r = await c.query(`UPDATE starter_previews SET ${NO_DRAFT}, call_state = 'ready', changes_used = 0, published = $3, expires_at = ${LIFE} WHERE site_id = $1 AND draft_id = $2`, [siteId, p.draftId, json(p)]);
      if (r.rowCount) await c.query('DELETE FROM starter_preview_files WHERE site_id = $1', [siteId]);
    });
  }
}

/** In-memory store for tests. */
export class MemoryFormStore implements FormStore {
  readonly rows = new Map<string, FormRow & { serviceId: number; content: Map<string, Buffer> }>();
  readonly forgets = new Map<number, Date>();

  async get(siteId: string) {
    const r = this.rows.get(siteId);
    return r ? structuredClone({ ...r, content: undefined } as FormRow) : null;
  }
  async begin(siteId: string, serviceId: number, call: Call) {
    const r = this.rows.get(siteId);
    if (call.kind === 'prepare') this.rows.set(siteId, { changesUsed: 0, content: new Map(), ...r, serviceId, callKind: 'prepare', callState: 'working', lastRequest: call.request, lastClient: call.clientId });
    else if (r) this.rows.set(siteId, { ...r, callKind: 'revise', callState: 'working' });
  }
  async end(siteId: string, state: 'ready' | 'failed', call: Call) {
    const r = this.rows.get(siteId);
    if (r?.callState === 'working' && r.callKind === call.kind && (call.kind === 'revise' || r.lastRequest === call.request)) r.callState = state;
  }
  async save(siteId: string, serviceId: number, d: FormDraft, files: Map<string, Buffer>, startedAt: Date) {
    const r = this.rows.get(siteId);
    const f = this.forgets.get(serviceId);
    if (!r || (f && f >= startedAt) || (d.revision === 1 ? r.lastRequest !== d.request || r.callKind !== 'prepare' || r.callState !== 'working' : r.callKind !== 'revise' || r.draft?.draftId !== d.draftId || r.draft.revision !== d.revision - 1)) return false;
    const { proposal: _p, ...draft } = structuredClone(d);
    this.rows.set(siteId, { ...r, callState: 'ready', changesUsed: d.changesUsed, draft: { ...draft, expiresAt: new Date(Date.now() + FORM_DRAFT_DAYS * 86_400_000) }, published: undefined, content: new Map(files) });
    return true;
  }
  async ask(siteId: string, draftId: string, revision: number, proposal: Proposal | null) {
    const r = this.rows.get(siteId);
    if (r?.callKind !== 'revise' || r.draft?.draftId !== draftId || r.draft.revision !== revision) return null;
    r.draft.proposal = structuredClone(proposal) ?? undefined;
    r.callState = 'ready';
    return (r.draft.expiresAt = new Date(Date.now() + FORM_DRAFT_DAYS * 86_400_000));
  }
  async files(siteId: string, draftId: string) {
    const r = this.rows.get(siteId);
    return r?.draft?.draftId === draftId ? new Map(r.content) : new Map<string, Buffer>();
  }
  async published(siteId: string, _serviceId: number, p: Published) {
    const r = this.rows.get(siteId);
    if (r?.draft?.draftId === p.draftId) this.rows.set(siteId, { ...r, draft: undefined, callState: 'ready', changesUsed: 0, published: structuredClone(p), content: new Map() });
  }
}

export const newId = () => randomUUID();
