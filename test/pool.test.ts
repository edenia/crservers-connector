import { afterAll, describe, expect, it, vi } from 'vitest';
import { createPool } from '../src/db/pool.js';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:devonly@127.0.0.1:54329/connector';
const pool = createPool({ connectionString: DB, max: 2 });
const admin = createPool({ connectionString: DB, max: 1 });
afterAll(async () => {
  await pool.end();
  await admin.end();
});

/** An 'error' event nobody listens to is thrown, and vitest fails the run for it, as it would stop the process. */
describe('createPool', () => {
  it('survives the database dropping a connection in use: its query fails, the next one works', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const c = await pool.connect();
    const pid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const gone = new Promise((ok) => c.once('end', ok));
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await gone;
    await expect(c.query('SELECT 1')).rejects.toThrow();
    c.release(true);
    expect((await pool.query('SELECT 1 AS n')).rows[0].n).toBe(1);
    log.mockRestore();
  });

  it('survives the database dropping an idle connection, and logs it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pid = (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await vi.waitFor(() => expect(log.mock.calls.some(([l]) => String(l).includes('db_connection_lost'))).toBe(true), 4000);
    log.mockRestore();
    expect((await pool.query('SELECT 1 AS n')).rows[0].n).toBe(1);
  });
});
