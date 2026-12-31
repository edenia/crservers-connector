import type { Pool } from 'pg';

/**
 * Data retention (docs/ARCHITECTURE.md, "Data retention"). Runs daily. Each period here is also
 * stated in the public privacy policy, so change both together.
 */
export const RETENTION = {
  /** Activity log entries. */
  activityDays: 365,
  /** Revoked connections and their tokens and codes, counted from revocation. */
  revokedConnectionDays: 90,
  /** Finished or expired approval requests. */
  approvalDays: 90,
  /** Support records of tool calls and session starts (src/db/support.ts). */
  supportDays: 30,
  /** Undo copies of a terminated service, counted from the termination. The policy doesn't name this one yet. */
  terminatedCopiesDays: 7,
  /** Feedback sent from the chat (src/feedback/feedback.ts). */
  feedbackDays: 365,
} as const;

/**
 * Deletes the undo copies (releases and the earlier files they hold) of the terminated services that match. Blob keys
 * start with the site's id (src/deploy/core.ts), so copies whose release was never recorded go too.
 */
const forgetUndoCopies = (which: string) => `
  WITH gone AS (SELECT id FROM sites WHERE terminated_at IS NOT NULL AND status = 'frozen' AND ${which}),
       files AS (DELETE FROM blobs WHERE split_part(key, '/', 1) IN (SELECT id::text FROM gone))
  DELETE FROM releases WHERE site_id IN (SELECT id FROM gone)`;

/** Every day, days after the termination ($1): until then one made by mistake can be put right. */
const FORGET_TERMINATED = forgetUndoCopies('terminated_at < now() - make_interval(days => $1)');

/** A terminated service ($1) that moves to another client: at once, the new owner must not get the old one's files. */
export const FORGET_ON_OWNER_CHANGE = forgetUndoCopies('service_id = $1');

export type CleanupCounts = Record<string, number>;

/** Deletes what's past its retention period. Safe to run concurrently (advisory lock) and repeatedly. */
export async function cleanup(pool: Pool): Promise<CleanupCounts> {
  const client = await pool.connect();
  const counts: CleanupCounts = {};
  const run = async (name: string, sql: string, params: unknown[] = []) => {
    counts[name] = (await client.query(sql, params)).rowCount ?? 0;
  };
  try {
    const locked = (await client.query('SELECT pg_try_advisory_lock(727002) AS ok')).rows[0]?.ok;
    if (!locked) return { skipped: 1 };
    try {
      // Short-lived flow state: useless once expired or used.
      await run('auth_requests', `DELETE FROM auth_requests WHERE expires_at < now() - interval '1 day'`);
      await run('auth_codes', `DELETE FROM auth_codes WHERE expires_at < now() - interval '1 day'`);
      await run('approval_signins', `DELETE FROM approval_signins WHERE expires_at < now() - interval '1 day'`);
      await run('manage_signins', `DELETE FROM manage_signins WHERE expires_at < now() - interval '1 day'`);
      await run('manage_sessions', `DELETE FROM manage_sessions WHERE expires_at < now() - interval '1 day'`);
      await run('client_area_events', `DELETE FROM client_area_events WHERE received_at < now() - interval '1 day'`);
      await run('preview_links', `DELETE FROM preview_links WHERE expires_at < now()`);
      await run('upload_links', `DELETE FROM upload_links WHERE expires_at < now()`);
      // Expired drafts (their staged files and preview links go with them).
      await run('drafts', `DELETE FROM drafts WHERE expires_at < now()`);
      // Drafts of the website form: 7 days after their last change (src/starter/wizardstore.ts).
      await run('starter_previews', `DELETE FROM starter_previews WHERE expires_at < now()`);
      await run('releases_terminated', FORGET_TERMINATED, [RETENTION.terminatedCopiesDays]);
      // Tokens: expired ones are dead weight.
      await run('tokens_expired', `DELETE FROM tokens WHERE expires_at < now() - interval '1 day'`);
      // Revoked connections, 90 days after revocation, with everything that points at them.
      const revoked = `SELECT id FROM grants WHERE revoked_at < now() - make_interval(days => $1)`;
      await run('tokens_revoked', `DELETE FROM tokens WHERE grant_id IN (${revoked})`, [RETENTION.revokedConnectionDays]);
      await run('auth_codes_revoked', `DELETE FROM auth_codes WHERE grant_id IN (${revoked})`, [RETENTION.revokedConnectionDays]);
      await run('grants', `DELETE FROM grants WHERE revoked_at < now() - make_interval(days => $1)`, [RETENTION.revokedConnectionDays]);
      // Approvals that were decided or expired long ago.
      await run('approvals', `DELETE FROM approvals WHERE COALESCE(decided_at, expires_at) < now() - make_interval(days => $1)`, [RETENTION.approvalDays]);
      // Support records.
      await run('support_events', `DELETE FROM support_events WHERE at < now() - make_interval(days => $1)`, [RETENTION.supportDays]);
      // Feedback text.
      await run('feedback', `DELETE FROM feedback WHERE at < now() - make_interval(days => $1)`, [RETENTION.feedbackDays]);
      // Activity log.
      await run('audit_log', `DELETE FROM audit_log WHERE at < now() - make_interval(days => $1)`, [RETENTION.activityDays]);
    } finally {
      await client.query('SELECT pg_advisory_unlock(727002)').catch(() => undefined);
    }
  } finally {
    client.release();
  }
  return counts;
}

/** Runs cleanup now and every 24 hours; logs what it removed. Returns a stop function. */
export function scheduleCleanup(pool: Pool, everyMs = 24 * 3600 * 1000): () => void {
  const tick = () =>
    cleanup(pool)
      .then((c) => console.log(JSON.stringify({ t: new Date().toISOString(), event: 'retention_cleanup', removed: c })))
      .catch((e: Error) => console.error(JSON.stringify({ t: new Date().toISOString(), event: 'retention_cleanup_failed', error: e.message })));
  const first = setTimeout(tick, 60_000);
  const timer = setInterval(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
