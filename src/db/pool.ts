import pg, { type Pool, type PoolConfig } from 'pg';

/**
 * The app's database pool. Without `error` listeners, a connection the database drops (a restart, a failover)
 * would stop the whole process, perhaps in the middle of a publish: idle connections report to the pool, one in
 * use (`pool.connect()`) only to itself. Its running query fails normally; the pool opens a new connection next time.
 */
export function createPool(config: PoolConfig): Pool {
  const pool = new pg.Pool(config);
  pool.on('error', (e) => console.error(JSON.stringify({ t: new Date().toISOString(), event: 'db_connection_lost', error: e.message.slice(0, 160) })));
  pool.on('connect', (c) => void c.on('error', () => undefined)); // reported by the query that fails, or above
  return pool;
}
