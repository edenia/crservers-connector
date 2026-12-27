import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error ftp-srv ships no types we rely on
import { FtpSrv } from 'ftp-srv';
import { DeployCore } from '../src/deploy/core.js';
import { FtpSiteFs } from '../src/deploy/ftpfs.js';
import { MemoryBlobStore, MemoryDraftStore, MemoryReleaseStore } from '../src/deploy/stores.js';
import type { Site } from '../src/sites.js';
import { MemoryDraftLedger } from '../src/starter/budget.js';
import { StarterDrafter } from '../src/starter/draft.js';
import { checkFacts, MemoryStarterStore, memoryServiceLock, StarterSiteService } from '../src/starter/site.js';
import { loadRenderer } from '../src/starter/templates.js';
import { claimFtpPorts } from './ftp-ports.js';
import { fullSkeletonFiles } from './fixtures/skeleton.js';

/** Starter publish and re-publish over real FTP (local ftp-srv): hidden files, the guide and the unchanged check. */
const DOMAIN = 'tallerlosrobles.example';
let root: string;
let server: { listen(): Promise<unknown>; close(): Promise<unknown>; on(e: string, cb: (...a: any[]) => void): void };
let port: number;
const noop = () => undefined;
const quietLog: Record<string, unknown> = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
quietLog.child = () => quietLog;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'crs-starter-ftp-'));
  for (const [p, data] of Object.entries(fullSkeletonFiles(DOMAIN))) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), data);
  }
  writeFileSync(join(root, '.htaccess'), 'Options -Indexes');
  const { port: control, ...pasv } = await claimFtpPorts();
  port = control;
  server = new FtpSrv({ url: `ftp://127.0.0.1:${port}`, pasv_url: '127.0.0.1', ...pasv, anonymous: false, greeting: 'test', log: quietLog });
  server.on('login', ({ username, password }: { username: string; password: string }, resolve: (o: { root: string }) => void, reject: (e: Error) => void) => {
    if (username === 'deploy' && password === 'pw') resolve({ root });
    else reject(new Error('bad login'));
  });
  await server.listen();
});

afterAll(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

describe('starter site over FTP', () => {
  it('publishes over the placeholder, re-publishes while unchanged, refuses after an outside change', async () => {
    const r = await loadRenderer();
    const fs = new FtpSiteFs({ host: '127.0.0.1', port, user: 'deploy', password: 'pw', secure: false });
    const core = new DeployCore({ drafts: new MemoryDraftStore(), releases: new MemoryReleaseStore(), blobs: new MemoryBlobStore() });
    const ledger = new MemoryDraftLedger();
    const drafter = new StarterDrafter({ renderer: r, ledger, provider: null, settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 0.5, monthlyUsd: 10, timeoutMs: 2000, priceInPerMTok: 4, priceOutPerMTok: 20 } });
    const svc = new StarterSiteService({ renderer: r, core, drafter, ledger, store: new MemoryStarterStore(), lock: memoryServiceLock() });
    const site: Site = { id: 'site-ftp', serviceId: 15, domain: DOMAIN, kind: 'main', status: 'active', approveEveryPublish: false, protectedDirs: [], layoutCheckedAt: null };
    const base = JSON.parse(readFileSync(new URL('../vendor/site-templates/fixtures/general-full.json', import.meta.url), 'utf8'));

    const first = await svc.publish({ site, fs, facts: checkFacts(r, base, DOMAIN) });
    expect(first.mode).toBe('first');
    expect(existsSync(join(root, '.htcrservers-guide.md'))).toBe(true);
    expect(existsSync(join(root, 'crservers-welcome-assets', 'og.jpg'))).toBe(false);
    expect(readFileSync(join(root, '.htaccess'), 'utf8')).toBe('Options -Indexes');

    const second = await svc.publish({ site, fs, facts: checkFacts(r, { ...base, languages: ['es'] }, DOMAIN) });
    expect(second.mode).toBe('update');
    expect(existsSync(join(root, 'en', 'index.html'))).toBe(false);

    writeFileSync(join(root, '.htcrservers-guide.md'), 'Mis propias reglas');
    await expect(svc.publish({ site, fs, facts: checkFacts(r, base, DOMAIN) })).rejects.toMatchObject({ code: 'not_placeholder' });
  }, 60_000); // three full publishes over FTP: CI runners need more than vitest's 5 s default
});
