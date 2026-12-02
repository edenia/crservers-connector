import type pg from 'pg';
import type { Pool } from 'pg';

/**
 * Runs `fn` in a transaction holding the service's starter-data lock. Forgetting a service and the late writes of
 * a draft or publish (which keep texts only for an active site) take it, so a terminate (freeze, then forget) and
 * a late write never interleave: either the write commits first and the forget removes it, or it sees the freeze.
 */
export async function inServiceTx<T>(pool: Pool, serviceId: number, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(727006, $1)', [serviceId]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
