import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PgClientsStore } from '../src/auth/clients.js';
import type { ClientAreaApi, ClientAreaGrant, FeedbackTicket, LayoutSite } from '../src/auth/clientarea.js';
import { FEEDBACK_PER_DAY, FeedbackService } from '../src/feedback/feedback.js';
import { DEFAULT_REDIRECT_ALLOWLIST } from '../src/config.js';
import { LayoutSync } from '../src/auth/layout.js';
import { ConnectorOAuthProvider } from '../src/auth/provider.js';
import { verifyReq } from '../src/auth/req.js';
import { migrate } from '../src/db/migrate.js';
import { FTPError } from 'basic-ftp';
import { FtpLogins, ftpLogins } from '../src/deploy/ftplogins.js';
import { DeployCore } from '../src/deploy/core.js';
import { AuditLog, PgBlobStore, PgDraftStore, PgReleaseStore } from '../src/deploy/pgstores.js';
import { SupportLog } from '../src/db/support.js';
import { MemorySiteFs } from '../src/deploy/sitefs.js';
import { createApp } from '../src/http.js';
import { PreviewService } from '../src/preview/preview.js';
import { ApprovalService, approvalReasons } from '../src/approvals/approvals.js';
import { UploadService } from '../src/upload/upload.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client as ClientV2, StreamableHTTPClientTransport as HttpV2 } from '@modelcontextprotocol/client';
import { SiteRepo } from '../src/sites.js';
import { skeletonFiles } from './fixtures/skeleton.js';

/**
 * Full authorization-code flow as an AI host drives it, against real Postgres and a fake
 * client area. Needs TEST_DATABASE_URL (CI provides one; locally: the crs-connector-pg container).
 */
const DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:devonly@127.0.0.1:54329/connector';
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CA_URL = 'https://clients.example.test';
const reqKey = randomBytes(32);
const schema = `t_${randomBytes(6).toString('hex')}`;

let pool: pg.Pool;
let server: Server;
let base: string;
/** What /.well-known/oauth-authorization-server says, and what iss must equal. */
let issuer: string;
let provider: ConnectorOAuthProvider;
/** The test site's files (in memory; FTPS in production). */
const siteFs = new MemorySiteFs({ 'index.html': '<h1>Inicio</h1>', 'lotes.html': '<h1>Lotes</h1><p>$50.000</p>', 'assets/a.css': 'a{}' });
siteFs.close = async () => undefined;
const caResults = new Map<string, ClientAreaGrant | null>();
/** What the AI host shows when a site couldn't be enabled: ES / EN, with a support reference. */
const NOT_ENABLED = /^No pudimos activar su sitio para la IA\. .*referencia ([A-HJ-NP-Z2-9]{6})\. \/ Your site could not be enabled for AI publishing\. .*reference \1\.$/;
const liveFetches: string[] = [];
let sitesRepo: SiteRepo;
/** The client area's current layout per hosting service; unset = what the connector already stores. */
const layouts = new Map<number, LayoutSite[] | 'down'>();
/** While set, the client area's layout answer waits for it (a slow client area). */
let layoutGate: Promise<void> | undefined;
let layoutSync: LayoutSync;
/**
 * Waits until no layout refresh runs. Every call starts one in the background, and a publish joins the one it finds: a
 * test that changes the layout, or holds the answer back, must not start while an older one is still on its way.
 */
const layoutIdle = () => vi.waitFor(() => expect((layoutSync as unknown as { inflight: Map<number, unknown> }).inflight.size).toBe(0), { timeout: 5000, interval: 5 });
/** Feedback tickets the (fake) client area opened; 'down' makes it refuse. */
const tickets: FeedbackTicket[] = [];
let ticketsDown = false;
let feedbackService: FeedbackService;
const clientArea: ClientAreaApi = {
  exchange: async (code) => caResults.get(code) ?? null,
  feedback: async (f) => {
    if (ticketsDown) throw new Error('client area down');
    tickets.push(f);
    return { ticket: String(900 + tickets.length) };
  },
  layout: async (serviceId) => {
    await layoutGate;
    const l = layouts.get(serviceId);
    if (l === 'down') throw new Error('client area down');
    return l ?? (await sitesRepo.byService(serviceId)).map((s) => ({ domain: s.domain, kind: s.kind, protected_dirs: s.protectedDirs }));
  },
};

beforeAll(async () => {
  const admin = new pg.Pool({ connectionString: DB });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: DB, options: `-c search_path=${schema}` });
  await migrate(pool);

  server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const mcpUrl = `${base}/mcp`;
  issuer = base;
  const sites = new SiteRepo(pool, randomBytes(32));
  await sites.add({ serviceId: 15, domain: 'uat.example', ftpHost: 'iwx.test', ftpUser: 'crsconnect@uat.example', ftpPassword: 'pw' });
  provider = new ConnectorOAuthProvider({
    pool,
    clients: new PgClientsStore(pool, DEFAULT_REDIRECT_ALLOWLIST), // the production defaults (includes ChatGPT)
    sites,
    clientArea,
    issuer: base,
    mcpUrl,
    clientAreaUrl: CA_URL,
    reqKey,
    support: new SupportLog(pool),
  });
  const core = new DeployCore({ drafts: new PgDraftStore(pool), releases: new PgReleaseStore(pool), blobs: new PgBlobStore(pool) });
  const clientsForNames = new PgClientsStore(pool, [CHATGPT]);
  // The "live site" for previews: the in-memory site files, as the web server would serve them.
  const fetchLive = async (url: string) => {
    liveFetches.push(url);
    const u = new URL(url);
    if (u.pathname === '/old') return new Response(null, { status: 301, headers: { location: `https://uat.example/new?x=1` } });
    const path = decodeURIComponent(u.pathname.slice(1)) || 'index.html';
    const f = siteFs.files.get(path.endsWith('/') ? `${path}index.html` : path);
    if (!f) return new Response('nope', { status: 404 });
    const type = path.endsWith('.css') ? 'text/css' : path.endsWith('.html') || path === '' ? 'text/html; charset=utf-8' : 'application/octet-stream';
    return new Response(new Uint8Array(f.data), { status: 200, headers: { 'content-type': type } });
  };
  const preview = new PreviewService(pool, sites, base, fetchLive);
  const audit = new AuditLog(pool);
  const appName = (id: string) => clientsForNames.displayName(id);
  // maxAge 0: every call asks the (fake) client area, so layout changes show up immediately.
  const layout = (layoutSync = new LayoutSync(sites, clientArea, 0));
  const approvals = new ApprovalService({ pool, sites, core, audit, openFs: async () => siteFs, preview, clientArea, clientAreaUrl: CA_URL, reqKey, publicUrl: base, appName, layout });
  const fetchUrl = async (url: string) => {
    if (url.endsWith('/foto.png')) return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), contentType: 'image/png', finalUrl: url };
    return { data: Buffer.from('<!doctype html><p>login</p>'), contentType: 'text/html', finalUrl: url };
  };
  const uploads = new UploadService({ pool, sites, core, openFs: async () => siteFs, publicUrl: base, feedbackUrl: `${CA_URL}/tickets/new/` });
  feedbackService = new FeedbackService(pool, clientArea);
  const mcp = { core, sites, preview, approvals, uploads, audit, openFs: async () => siteFs, appName, fetchUrl, layout, support: new SupportLog(pool), feedback: feedbackService };
  sitesRepo = sites;
  const clientApi = { pool, sites, audit, appName, reqKey, removeSite: (grantId: string, siteId: string) => provider.removeSite(grantId, siteId) };
  server.on('request', createApp({ provider, issuer: base, mcpUrl, mcp, preview, approvals, uploads, clientApi, openaiAppsChallenge: 'test-challenge-token', events: { pool, sites, reqKey }, rateLimits: false }));
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await pool.end(); // waits for queries still running: dropping the schema under one can deadlock
  const admin = new pg.Pool({ connectionString: DB });
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

/** Raw JSON-RPC call to /mcp (stateless server: no initialize needed). */
async function mcpRaw(token: string | null, method: string, params: Record<string, unknown> = {}) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}
const siteInfo = async (token: string) => {
  const res = await mcpRaw(token, 'tools/call', { name: 'get_site_info', arguments: {} });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent : null };
};

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { redirect: 'manual', headers });
const form = (path: string, body: Record<string, string>) =>
  fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });

async function register(): Promise<string> {
  const res = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [CHATGPT], client_name: 'ChatGPT', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** /authorize → returns the signed req, the binding cookie and the PKCE verifier. */
async function startAuthorize(clientId: string, scope = 'site offline_access') {
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CHATGPT, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'st-123', scope, resource: `${base}/mcp`,
  });
  const res = await get(`/authorize?${q}`);
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get('location')!);
  expect(loc.origin + loc.pathname).toBe(`${CA_URL}/index.php`);
  const req = loc.searchParams.get('req')!;
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  return { req, cookie, verifier, payload: verifyReq(reqKey, req)! };
}

describe('metadata', () => {
  it('advertises iss support, CIMD and offline_access', async () => {
    const m = (await (await get('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
    expect(issuer).toBe(base); // no trailing slash (RFC 8414 exact match)
    expect(m).toMatchObject({ issuer, authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true, code_challenge_methods_supported: ['S256'] });
    expect(m.scopes_supported).toContain('offline_access');
    const prm = (await (await get('/.well-known/oauth-protected-resource/mcp')).json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${base}/mcp`);
    expect(prm.authorization_servers).toEqual([issuer]);
  });
});

describe('registration', () => {
  it('refuses redirect URIs outside the allowlist', async () => {
    const res = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) });
    expect(res.status).toBe(400);
  });

  it('accepts loopback callbacks on any port for apps on the user\'s computer (Claude Code)', async () => {
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], client_name: 'Claude Code', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const { challenge } = pkce();
    const q = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: 'http://localhost:51873/callback', code_challenge: challenge,
      code_challenge_method: 'S256', state: 's', scope: 'site', resource: `${base}/mcp`,
    });
    const res = await get(`/authorize?${q}`);
    expect(res.status).toBe(302);
    const req = verifyReq(reqKey, new URL(res.headers.get('location')!).searchParams.get('req')!)!;
    expect(req).toMatchObject({ app_name: 'Claude Code', app_host: 'localhost' });

    for (const bad of ['https://localhost/callback', 'http://localhost.evil.example/callback', 'http://user@localhost/callback']) {
      const r = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [bad] }) });
      expect(r.status, bad).toBe(400);
    }
  });
});

describe('registration with several callbacks (Cursor, VS Code)', () => {
  it('keeps the allowed callbacks, drops the rest, and only accepts a kept one at authorize', async () => {
    for (const [name, uris, kept] of [
      ['Cursor', ['cursor://anysphere.cursor-mcp/oauth/callback', 'https://www.cursor.com/agents/mcp/oauth/callback', 'http://localhost:8787/callback'], ['https://www.cursor.com/agents/mcp/oauth/callback', 'http://localhost:8787/callback']],
      ['Visual Studio Code', ['https://vscode.dev/redirect', 'https://insiders.vscode.dev/redirect', 'http://127.0.0.1:33418/'], ['http://127.0.0.1:33418/']],
    ] as const) {
      const reg = await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: uris, client_name: name, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
      });
      expect(reg.status, name).toBe(201);
      const body = (await reg.json()) as { client_id: string; redirect_uris: string[] };
      expect(body.redirect_uris, name).toEqual(kept);

      const { challenge } = pkce();
      const q = (redirect: string) => new URLSearchParams({
        response_type: 'code', client_id: body.client_id, redirect_uri: redirect, code_challenge: challenge,
        code_challenge_method: 'S256', state: 's', scope: 'site', resource: `${base}/mcp`,
      });
      const ok = await get(`/authorize?${q(kept[0]!)}`);
      expect(ok.status, name).toBe(302);
      expect(new URL(ok.headers.get('location')!).searchParams.get('req'), name).toBeTruthy();
      const dropped = await get(`/authorize?${q(uris[0]!)}`);
      expect(dropped.status, `${name} dropped callback`).toBe(400);
    }
  });

  it('accepts Warp\'s app callback (exact match only) and names it as an app on this computer', async () => {
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['warp://mcp/oauth2callback'], client_name: 'Warp', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const { challenge } = pkce();
    const q = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: 'warp://mcp/oauth2callback', code_challenge: challenge,
      code_challenge_method: 'S256', state: 's', scope: 'site', resource: `${base}/mcp`,
    });
    const res = await get(`/authorize?${q}`);
    expect(res.status).toBe(302);
    const req = verifyReq(reqKey, new URL(res.headers.get('location')!).searchParams.get('req')!)!;
    expect(req).toMatchObject({ app_name: 'Warp', app_host: 'localhost' });
    for (const bad of ['warp://evil/oauth2callback', 'warp://mcp/other', 'myapp://mcp/oauth2callback']) {
      const r = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [bad] }) });
      expect(r.status, bad).toBe(400);
    }
  });

  it('accepts the website builder callbacks on the allowlist (issue #51)', async () => {
    for (const [name, uri] of [
      ['Make', 'https://www.make.com/oauth/cb/mcp'],
      ['Lovable', 'https://lovable.dev/oauth/callback'],
      ['Perplexity', 'https://www.perplexity.ai/rest/connections/oauth_callback'],
      ['Perplexity Enterprise', 'https://enterprise.perplexity.ai/rest/connections/oauth_callback'],
      ['n8n', 'https://oauth.n8n.cloud/oauth2/callback'],
    ] as const) {
      const reg = await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [uri], client_name: name, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
      });
      expect(reg.status, name).toBe(201);
    }
    // Lookalike hosts and paths stay refused.
    for (const bad of ['https://lovable.dev.evil.example/oauth/callback', 'https://make.com/oauth/cb/mcp', 'https://www.make.com/oauth/cb/other', 'https://oauth.n8n.cloud/oauth2/callback/x']) {
      const r = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [bad] }) });
      expect(r.status, bad).toBe(400);
    }
  });

  it('still refuses a registration where no callback is allowed', async () => {
    const res = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['cursor://x/cb', 'https://evil.example/cb'] }) });
    expect(res.status).toBe(400);
  });
});

describe('authorization code flow', () => {
  it('signs a req the client-area extension can verify, naming the asking app', async () => {
    const { payload } = await startAuthorize(await register());
    expect(payload).toMatchObject({ app_name: 'ChatGPT', app_host: 'chatgpt.com' });
    expect(payload.rid).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('completes: client-area code → our code (with iss) → tokens → site-scoped access', async () => {
    const clientId = await register();
    const { cookie, verifier, payload } = await startAuthorize(clientId);
    caResults.set('ca-good', { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: 'publish' });

    const cb = await get(`/oauth/callback?code=ca-good&rid=${payload.rid}`, { cookie });
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get('location')!);
    expect(back.origin + back.pathname).toBe(CHATGPT);
    expect(back.searchParams.get('state')).toBe('st-123');
    expect(back.searchParams.get('iss')).toBe(issuer);
    const code = back.searchParams.get('code')!;

    const tok = await form('/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: CHATGPT, resource: `${base}/mcp` });
    expect(tok.status).toBe(200);
    const t = (await tok.json()) as { access_token: string; refresh_token: string; scope: string };
    expect(t.scope).toBe('site offline_access');

    const replay = await form('/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: CHATGPT });
    expect(replay.status).toBe(400);

    expect((await siteInfo(t.access_token)).body).toMatchObject({ domain: 'uat.example', permission: 'publish' });

    const noAuth = await mcpRaw(null, 'tools/list');
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('www-authenticate')).toContain('resource_metadata=');

    // Refresh rotation, then reuse of the old refresh token revokes the whole connection.
    const r1 = await form('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId });
    expect(r1.status).toBe(200);
    const t2 = (await r1.json()) as { access_token: string };
    expect((await siteInfo(t2.access_token)).status).toBe(200);
    const reuse = await form('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId });
    expect(reuse.status).toBe(400);
    expect((await siteInfo(t2.access_token)).status).toBe(401);
  });

  it('issues a refresh token even when the client asks only for "site" (ChatGPT does)', async () => {
    const clientId = await register();
    const { cookie, verifier, payload } = await startAuthorize(clientId, 'site');
    caResults.set('ca-site-only', { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: 'publish' });
    const back = new URL((await get(`/oauth/callback?code=ca-site-only&rid=${payload.rid}`, { cookie })).headers.get('location')!);
    const tok = await form('/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, client_id: clientId });
    const t = (await tok.json()) as { access_token: string; refresh_token?: string; scope: string };
    expect(t.refresh_token).toBeTruthy();
    expect(t.scope).toBe('site offline_access');
    const r = await form('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token!, client_id: clientId });
    expect(r.status).toBe(200);
    expect((await siteInfo(((await r.json()) as { access_token: string }).access_token)).status).toBe(200);
  });

  it('a refused refresh says why in the log and the support records, never the token', async () => {
    const clientId = await register();
    const otherId = await register();
    const { cookie, verifier, payload } = await startAuthorize(clientId, 'site');
    caResults.set('ca-refresh-why', { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: 'publish' });
    const back = new URL((await get(`/oauth/callback?code=ca-refresh-why&rid=${payload.rid}`, { cookie })).headers.get('location')!);
    const t = (await (await form('/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, client_id: clientId })).json()) as { refresh_token: string };
    const t2 = (await (await form('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId })).json()) as { refresh_token: string };

    const logs: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => logs.push(m);
    try {
      expect((await form('/token', { grant_type: 'refresh_token', refresh_token: 'never-issued', client_id: clientId })).status).toBe(400);
      expect((await form('/token', { grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: otherId })).status).toBe(400);
      expect((await form('/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId })).status).toBe(400);
      expect((await form('/token', { grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId })).status).toBe(400);
    } finally {
      console.warn = orig;
    }
    const lines = logs.filter((l) => l.includes('"refresh_refused"')).map((l) => JSON.parse(l) as { reason: string; grant?: string; replaced_s_ago?: number });
    expect(lines.map((l) => l.reason)).toEqual(['unknown', 'other_client', 'reuse', 'revoked']);
    expect(lines[0]!.grant).toBeUndefined();
    expect(lines[2]!.grant).toMatch(/^[0-9a-f]{8}$/);
    expect(lines[2]!.replaced_s_ago).toBeGreaterThanOrEqual(0);
    expect(logs.join('\n')).not.toContain(t.refresh_token);
    expect(logs.join('\n')).not.toContain(t2.refresh_token);

    let rows: { error: string; service_id: number | null; ok: boolean }[] = [];
    for (let i = 0; i < 50 && rows.length < 3; i++) {
      rows = (await pool.query(`SELECT error, service_id, ok FROM support_events WHERE kind = 'refresh_refused' AND client_id = $1 ORDER BY id`, [clientId])).rows;
      await new Promise((ok) => setTimeout(ok, 20));
    }
    expect(rows.map((r) => r.error.split(';')[0])).toEqual(['unknown', 'reuse', 'revoked']);
    expect(rows[1]).toMatchObject({ service_id: 15, ok: false });
    expect(rows[1]!.error).toMatch(/^reuse; grant [0-9a-f]{8}; rotated \d+s earlier$/);
  });

  it('wrong PKCE verifier is refused', async () => {
    const clientId = await register();
    const { cookie, payload } = await startAuthorize(clientId);
    caResults.set('ca-pkce', { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: 'publish' });
    const back = new URL((await get(`/oauth/callback?code=ca-pkce&rid=${payload.rid}`, { cookie })).headers.get('location')!);
    const tok = await form('/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: pkce().verifier, client_id: clientId });
    expect(tok.status).toBe(400);
  });

  it('serves branded HTML for the landing page and sign-in errors', async () => {
    const home = await get('/');
    expect(home.headers.get('content-type')).toContain('text/html');
    const homeHtml = await home.text();
    expect(homeHtml).toContain('CR Servers AI Connect');
    expect(homeHtml).toContain('lang="es"');
    const bad = await get('/oauth/callback?code=x&rid=nope');
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('La solicitud expiró');
    const en = await get('/', { 'accept-language': 'en-US,en;q=0.9,es;q=0.5' });
    expect(await en.text()).toContain('lang="en"');
    const esPref = await get('/', { 'accept-language': 'es-CR,es;q=0.9,en;q=0.8' });
    expect(await esPref.text()).toContain('lang="es"');
    const enErr = await get('/oauth/callback?code=x&rid=nope', { 'accept-language': 'en' });
    expect(await enErr.text()).toContain('This request expired');
  });

  it('the callback requires the browser that started the flow', async () => {
    const { payload } = await startAuthorize(await register());
    caResults.set('ca-x', { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: 'publish' });
    const res = await get(`/oauth/callback?code=ca-x&rid=${payload.rid}`, { cookie: 'crs_bind=attacker' });
    expect(res.status).toBe(400);
  });

  it.each([
    ['client cancels in the client area', 'error=access_denied', undefined],
    ['the client area refuses the code', 'code=ca-unknown', undefined],
    ['site not enabled yet', 'code=ca-nosite', { client_id: 12, account_id: 999, domain: 'other.example', server_id: '6', scope: 'publish' as const }],
  ])('%s → access_denied back to the AI host', async (_name, query, grant) => {
    const { cookie, payload } = await startAuthorize(await register());
    if (grant) caResults.set('ca-nosite', grant);
    const res = await get(`/oauth/callback?${query}&rid=${payload.rid}`, { cookie });
    const back = new URL(res.headers.get('location')!);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('iss')).toBe(issuer);
    expect(back.searchParams.get('code')).toBeNull();
  });

  it('refuses tokens for another resource', async () => {
    const clientId = await register();
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CHATGPT, code_challenge: challenge, code_challenge_method: 'S256', resource: 'https://other.example/mcp' });
    const res = await get(`/authorize?${q}`);
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
  });
});

/** Runs the whole sign-in and returns an access token for the given client-area permission. */
let sharedClientId: string | undefined; // /register is rate limited per IP
async function connect(permission: 'publish' | 'preview', app?: string): Promise<string> {
  const clientId = app ?? (sharedClientId ??= await register());
  const { cookie, verifier, payload } = await startAuthorize(clientId);
  const caCode = `ca-${permission}-${payload.rid}`;
  caResults.set(caCode, { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: permission });
  const back = new URL((await get(`/oauth/callback?code=${caCode}&rid=${payload.rid}`, { cookie })).headers.get('location')!);
  const tok = await form('/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, client_id: clientId });
  return ((await tok.json()) as { access_token: string }).access_token;
}

async function mcpClient(token: string): Promise<Client> {
  const client = new Client({ name: 'test-ai-host', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

type Structured = Record<string, any>;
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), data: r.structuredContent as Structured, text: (r.content as { text: string }[])[0]?.text ?? '' };
};

describe('MCP tools end to end (signed in through the OAuth flow)', () => {
  it('lists tools with explicit annotations and server instructions', async () => {
    const c = await mcpClient(await connect('publish'));
    const { tools } = await c.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      ['add_attachments', 'copy_files', 'replace_in_files', 'search_files', 'contact_support', 'delete_files', 'discard_changeset', 'edit_file', 'import_from_url', 'get_activity_log', 'get_upload_link', 'get_site_info', 'get_usage_limits', 'list_files', 'list_releases', 'list_sites', 'preview_changeset', 'publish', 'read_file', 'revert_release', 'start_changeset', 'write_files'].sort(),
    );
    for (const t of tools) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean), openWorldHint: expect.any(Boolean) });
      // Claude's directory reads the display name from annotations.title.
      expect(t.annotations?.title, t.name).toBe(t.title);
      expect(t.title, t.name).toBeTruthy();
    }
    expect(byName.publish!.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true, readOnlyHint: false });
    expect(byName.read_file!.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.copy_files!.inputSchema.properties).not.toHaveProperty('overwrite');
    expect(byName.search_files!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    for (const t of ['copy_files', 'replace_in_files']) expect(byName[t]!.annotations, t).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    // Says plainly that the user's text leaves the chat.
    expect(byName.contact_support!.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(byName.contact_support!.description).toMatch(/^Sends a message from the user to the CR Servers support team/);
    expect(byName.contact_support!.description).toContain('opens a support ticket in the user\'s CR Servers account');
    expect(c.getInstructions()).toContain('preview_changeset');
    await c.close();
  });

  it('draft → write → (publish refused without preview) → preview → publish → revert', async () => {
    const c = await mcpClient(await connect('publish'));
    const read = await call(c, 'read_file', { path: 'lotes.html' });
    expect(read.data.text).toContain('$50.000');

    const { data: draft } = await call(c, 'start_changeset', { note: 'precio lote' });
    const w = await call(c, 'write_files', {
      changeset_id: draft.changeset_id,
      files: [
        { path: 'lotes.html', content: '<h1>Lotes</h1><p>$45.000</p>', base_hash: read.data.hash },
        { path: 'img/lote.png', content: Buffer.from([137, 80, 78, 71]).toString('base64'), encoding: 'base64' },
        { path: 'admin.php', content: '<?php system($_GET[1]);' },
      ],
    });
    expect(w.data.results.map((r: Structured) => r.ok)).toEqual([true, true, false]);
    expect(siteFs.text('lotes.html')).toContain('$50.000');

    const early = await call(c, 'publish', { changeset_id: draft.changeset_id });
    expect(early.isError).toBe(true);
    expect(early.text).toContain('preview_changeset');

    const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    expect(pv.data).toMatchObject({ added: ['img/lote.png'], modified: ['lotes.html'], deleted: [], ready_to_publish: true });

    const pub = await call(c, 'publish', { changeset_id: draft.changeset_id });
    expect(pub.isError).toBe(false);
    expect(pub.text).toContain(`#${pub.data.release}`);
    expect(siteFs.text('lotes.html')).toContain('$45.000');
    expect(siteFs.files.has('img/lote.png')).toBe(true);

    const rels = await call(c, 'list_releases');
    expect(rels.data.releases[0]).toMatchObject({ release: pub.data.release, cause: 'publish' });

    const rev = await call(c, 'revert_release', { release: pub.data.release });
    expect(rev.isError).toBe(false);
    expect(siteFs.text('lotes.html')).toContain('$50.000');
    expect(siteFs.files.has('img/lote.png')).toBe(false);

    const log = await call(c, 'get_activity_log', { limit: 10 });
    expect(log.data.events.map((e: Structured) => e.action)).toEqual(['revert', 'publish', 'start_changeset']);
    expect(new Set(log.data.events.map((e: Structured) => e.by_app))).toEqual(new Set(['ChatGPT']));
    await c.close();
  });

  it('a preview-only connection cannot publish or revert', async () => {
    const c = await mcpClient(await connect('preview'));
    const { data: draft } = await call(c, 'start_changeset');
    await call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'x.html', content: 'x' }] });
    await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    const pub = await call(c, 'publish', { changeset_id: draft.changeset_id });
    expect(pub.isError).toBe(true);
    expect(pub.text).toContain('preview');
    expect(siteFs.files.has('x.html')).toBe(false);
    expect((await call(c, 'revert_release', { release: 1 })).isError).toBe(true);
    await c.close();
  });

  it('a draft survives across requests (stored in Postgres) and is per-site', async () => {
    const token = await connect('publish');
    const c1 = await mcpClient(token);
    const { data: draft } = await call(c1, 'start_changeset');
    await call(c1, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'p.html', content: 'persisted' }] });
    await c1.close();
    const c2 = await mcpClient(token);
    const r = await call(c2, 'read_file', { path: 'p.html', changeset_id: draft.changeset_id });
    expect(r.data.text).toBe('persisted');
    expect((await call(c2, 'read_file', { path: 'p.html', changeset_id: '00000000-0000-0000-0000-000000000000' })).isError).toBe(true);
    await c2.close();
  });
});

describe('placeholder files of a new hosting account', () => {
  /** Runs `fn` with the site holding only the skeleton, then puts the usual test files back. */
  async function onFreshSite(fn: () => Promise<void>) {
    const saved = new Map(siteFs.files);
    siteFs.files.clear();
    for (const [p, d] of Object.entries(skeletonFiles('uat.example'))) siteFs.put(p, d);
    try {
      await fn();
    } finally {
      siteFs.files.clear();
      for (const [p, f] of saved) siteFs.files.set(p, f);
    }
  }

  it('a copy never brings the home page, so it never makes a publish remove the placeholder files', () =>
    onFreshSite(async () => {
      const before = [...siteFs.files.keys()].sort();
      const c = await mcpClient(await connect('publish'));
      const { data: d } = await call(c, 'start_changeset');
      const r = await call(c, 'copy_files', { changeset_id: d.changeset_id, copies: [{ from: 'index.html', to: 'index.htm' }, { from: 'index.html', to: 'pagina.html' }] });
      expect(r.data.results.map((x: Structured) => x.ok)).toEqual([false, true]);
      expect(r.data.results[0].error).toContain('home page');
      const pv = await call(c, 'preview_changeset', { changeset_id: d.changeset_id });
      expect(pv.data).toMatchObject({ added: ['pagina.html'], deleted: [] });
      expect(pv.data.placeholder_files_removed).toBeUndefined();
      await call(c, 'publish', { changeset_id: d.changeset_id });
      expect([...siteFs.files.keys()].sort()).toEqual([...before, 'pagina.html'].sort());
      await c.close();
    }));

  it('the first home page removes them; the preview says so; revert brings them back', () =>
    onFreshSite(async () => {
      const before = new Map([...siteFs.files].map(([p, f]) => [p, f.data]));
      const c = await mcpClient(await connect('publish'));
      const { data: draft } = await call(c, 'start_changeset');
      await call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'index.html', content: '<h1>Café</h1>' }] });
      const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
      expect(pv.data).toMatchObject({
        modified: ['index.html'],
        deleted: ['crservers-logo.svg', 'index.html.orig', 'robots.txt'],
        placeholder_files_removed: ['crservers-logo.svg', 'index.html.orig', 'robots.txt'],
        ready_to_publish: true,
      });
      expect(pv.text).toContain('placeholder files every new hosting account starts with');
      expect(pv.text).not.toMatch(/siteworx|interworx/i);

      const pub = await call(c, 'publish', { changeset_id: draft.changeset_id });
      expect(pub.isError).toBe(false);
      expect([...siteFs.files.keys()]).toEqual(['index.html']);

      expect((await call(c, 'revert_release', { release: pub.data.release })).isError).toBe(false);
      expect(new Map([...siteFs.files].map(([p, f]) => [p, f.data]))).toEqual(before);
      await c.close();
    }));

  it('with index.htm as the new home page, the preview shows it rather than a missing index.html', () =>
    onFreshSite(async () => {
      const c = await mcpClient(await connect('publish'));
      const { data: draft } = await call(c, 'start_changeset');
      await call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'index.htm', content: '<h1>Café nuevo</h1>' }] });
      const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
      expect(pv.data.placeholder_files_removed).toContain('index.html');
      const home = await get(new URL(pv.data.preview_url).pathname);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain('Café nuevo');
      expect((await get(`${new URL(pv.data.preview_url).pathname}robots.txt`)).status).toBe(404);
      await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
      await c.close();
    }));

  it('a customised index.html is left alone, and so is the rest', () =>
    onFreshSite(async () => {
      siteFs.put('index.html.orig', '<h1>Mi copia</h1>');
      const c = await mcpClient(await connect('publish'));
      const { data: draft } = await call(c, 'start_changeset');
      await call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'index.html', content: '<h1>Café</h1>' }] });
      const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
      expect(pv.data).toMatchObject({ modified: ['index.html'], deleted: [] });
      expect(pv.data.placeholder_files_removed).toBeUndefined();
      expect((await call(c, 'publish', { changeset_id: draft.changeset_id })).isError).toBe(false);
      expect([...siteFs.files.keys()].sort()).toEqual(['crservers-logo.svg', 'index.html', 'index.html.orig', 'robots.txt']);
      expect(siteFs.text('index.html.orig')).toBe('<h1>Mi copia</h1>');
      await c.close();
    }));
});

describe('large files', () => {
  it('read_file pages through big text files; edit_file changes part of them', async () => {
    const big = `<html><head><title>Inicio</title></head><body>${'<p>relleno</p>'.repeat(4000)}<footer>Precio: $50.000</footer></body></html>`;
    siteFs.put('grande.html', big);
    const c = await mcpClient(await connect('publish'));

    const p1 = await call(c, 'read_file', { path: 'grande.html' });
    expect(p1.data.total_chars).toBe(big.length);
    expect(p1.data.text.length).toBe(20_000);
    expect(p1.data.next_offset).toBe(20_000);
    const last = await call(c, 'read_file', { path: 'grande.html', offset: big.length - 100 });
    expect(last.data.next_offset).toBeNull();
    expect(last.data.text).toContain('$50.000');

    const { data: draft } = await call(c, 'start_changeset');
    const ambiguous = await call(c, 'edit_file', { changeset_id: draft.changeset_id, path: 'grande.html', edits: [{ old_text: '<p>relleno</p>', new_text: 'x' }] });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain('4000');
    const stale = await call(c, 'edit_file', { changeset_id: draft.changeset_id, path: 'grande.html', base_hash: 'nope', edits: [{ old_text: 'Inicio', new_text: 'x' }] });
    expect(stale.isError).toBe(true);

    const ed = await call(c, 'edit_file', {
      changeset_id: draft.changeset_id,
      path: 'grande.html',
      base_hash: p1.data.hash,
      edits: [
        { old_text: '<title>Inicio</title>', new_text: '<title>Lotes en Turrialba</title>' },
        { old_text: '$50.000', new_text: '$45.000' },
      ],
    });
    expect(ed.isError).toBe(false);
    expect(siteFs.text('grande.html')).toContain('$50.000'); // live untouched until publish
    const draftText = (await call(c, 'read_file', { path: 'grande.html', changeset_id: draft.changeset_id, offset: big.length - 100 })).data.text;
    expect(draftText).toContain('$45.000');
    await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    await call(c, 'publish', { changeset_id: draft.changeset_id });
    expect(siteFs.text('grande.html')).toContain('<title>Lotes en Turrialba</title>');
    expect(siteFs.text('grande.html')).toContain('$45.000');
    await c.close();
  });
});

describe('preview links', () => {
  it('shows the draft as the site would look, sandboxed, with live files filling the gaps', async () => {
    siteFs.put('assets/site.css', 'body{background:url(/img/bg.png)}');
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    await call(c, 'write_files', {
      changeset_id: draft.changeset_id,
      files: [
        { path: 'nuevo.html', content: '<html><head><title>N</title><link href="/assets/site.css" rel="stylesheet"></head><body><a href="https://uat.example/contacto.html">c</a><img srcset="/a.png 1x, /b.png 2x"><a href="https://otro.example/">x</a></body></html>' },
        { path: 'docs/index.html', content: '<p>docs borrador</p>' },
      ],
    });
    await call(c, 'delete_files', { changeset_id: draft.changeset_id, paths: ['assets/a.css'] });
    const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    const url = new URL(pv.data.preview_url);
    expect(url.pathname).toMatch(/^\/p\/[A-Za-z0-9_-]{32}\/$/);
    expect(pv.text).toContain(pv.data.preview_url);
    const prefix = url.pathname.slice(0, -1);

    const page = await get(`${prefix}/nuevo.html`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toMatch(/^sandbox /);
    expect(page.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    expect(page.headers.get('x-robots-tag')).toContain('noindex');
    const html = await page.text();
    expect(html).toContain(`href="${prefix}/assets/site.css"`);
    expect(html).toContain(`href="${prefix}/contacto.html"`);
    expect(html).toContain(`srcset="${prefix}/a.png 1x, ${prefix}/b.png 2x"`);
    expect(html).toContain('href="https://otro.example/"');
    expect(html).toContain('Vista previa de un borrador: uat.example');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');

    // Not in the draft: comes from the live site (CSS rewritten too).
    const css = await get(`${prefix}/assets/site.css`);
    expect(await css.text()).toBe(`body{background:url(${prefix}/img/bg.png)}`);
    // Directory index from the draft; deleted in the draft → 404 even though it's live.
    expect(await (await get(`${prefix}/docs/`)).text()).toContain('docs borrador');
    expect((await get(`${prefix}/assets/a.css`)).status).toBe(404);
    // Live redirects stay inside the preview.
    const redir = await get(`${prefix}/old`);
    expect(redir.headers.get('location')).toBe(`${prefix}/new?x=1`);
    // Live home page, English banner.
    expect(await (await get(`${prefix}/`, { 'accept-language': 'en' })).text()).toContain('Draft preview: uat.example');
    expect(liveFetches.every((u) => u.startsWith('https://uat.example/'))).toBe(true);
    // Only GET.
    expect((await fetch(`${base}${prefix}/nuevo.html`, { method: 'POST' })).status).toBe(405);

    // Gone once the draft is discarded (or published).
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    const gone = await get(`${prefix}/nuevo.html`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain('ya no está disponible');
    await c.close();
  });

  it('unknown tokens get the expired page', async () => {
    const res = await get('/p/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox /);
  });
});

describe('approval link', () => {
  it('is opt-in only: big changes alone never need it', () => {
    const big = { added: Array.from({ length: 30 }, (_, i) => `p${i}.html`), modified: ['index.html'], deleted: ['old.png'] };
    expect(approvalReasons(big, { approveEveryPublish: false })).toEqual([]);
    expect(approvalReasons({ added: ['a.html'], modified: [], deleted: [] }, { approveEveryPublish: true })).toEqual(['always']);
  });

  const setOptIn = (on: boolean) => pool.query('UPDATE sites SET approve_every_publish = $1 WHERE service_id = 15', [on]);
  beforeAll(() => setOptIn(true));
  afterAll(() => setOptIn(false));

  const cookiesOf = (res: globalThis.Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]!);

  /** Opens the approval link and signs in through the (fake) client area as the given service. */
  async function signInToApprove(approvalUrl: string, accountId = 15, scope: 'approve' | 'publish' = 'approve') {
    const path = new URL(approvalUrl).pathname;
    const start = await get(path);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(`${CA_URL}/index.php`);
    const payload = verifyReq(reqKey, loc.searchParams.get('req')!)!;
    expect(payload).toMatchObject({ purpose: 'approve', service_id: 15, app_name: 'ChatGPT' });
    const bind = cookiesOf(start).find((c) => c.startsWith('crs_abind='))!;
    const code = `ca-approve-${payload.rid}`;
    caResults.set(code, { client_id: 12, account_id: accountId, domain: 'uat.example', server_id: '6', scope });
    const cb = await get(`/oauth/callback?code=${code}&rid=${payload.rid}`, { cookie: bind });
    const session = cookiesOf(cb).find((c) => c.startsWith('crs_appr='));
    return { path, cb, session };
  }

  async function draftTouchingHome(c: Client, text = '<h1>Inicio nuevo</h1>') {
    const { data: draft } = await call(c, 'start_changeset');
    await call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'index.html', content: text }] });
    await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    return draft.changeset_id as string;
  }

  it('home page change: publish returns a link; the owner signs in, sees it and publishes', async () => {
    const before = siteFs.text('index.html');
    const c = await mcpClient(await connect('publish'));
    const id = await draftTouchingHome(c);

    const pub = await call(c, 'publish', { changeset_id: id });
    expect(pub.isError).toBe(false);
    expect(pub.data).toMatchObject({ needs_approval: true, reasons: ['always'] });
    expect(pub.data.approval_url).toMatch(new RegExp(`^${base}/approve/[0-9a-f-]{36}$`));
    expect(siteFs.text('index.html')).toBe(before);
    expect((await call(c, 'publish', { changeset_id: id })).data.approval_url).toBe(pub.data.approval_url); // same pending request

    const { path, cb, session } = await signInToApprove(pub.data.approval_url);
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe(path);
    const pageRes = await get(path, { cookie: session! });
    expect(pageRes.headers.get('x-frame-options')).toBe('DENY');
    const html = await pageRes.text();
    expect(html).toContain('Aprobar publicación');
    expect(html).toContain('<code>index.html</code>');
    expect(html).toContain('Usted pidió aprobar cada publicación.');
    expect(html).toContain('src="/assets/crservers-logo.svg"');
    expect(html).toMatch(/href="http:\/\/localhost:\d+\/p\/[A-Za-z0-9_-]{32}\/"/);

    const post = (headers: Record<string, string>) =>
      fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: 'decision=approve' });
    expect((await post({ cookie: session!, origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ origin: base })).status).toBe(403); // no session
    expect((await post({ cookie: session!, origin: 'null' })).status).toBe(403); // opaque origin, no fetch metadata
    // Browsers may send "Origin: null" on form posts; Sec-Fetch-Site still says it's our own page.
    const ok = await post({ cookie: session!, origin: 'null', 'sec-fetch-site': 'same-origin' });
    expect(ok.status).toBe(303);
    expect(siteFs.text('index.html')).toBe('<h1>Inicio nuevo</h1>');
    expect(await (await get(path, { cookie: session! })).text()).toContain('Publicado');

    const after = await call(c, 'publish', { changeset_id: id });
    expect(after.data).toMatchObject({ approved_in_browser: true, release: expect.any(Number) });
    const log = await call(c, 'get_activity_log', { limit: 3 });
    expect(log.data.events[0]).toMatchObject({ action: 'publish', approved_in_browser: true, files_changed: 1 });
    await c.close();
  });

  it('approving waits for a slow client area, and is refused for a new subdomain\'s folder or without an answer', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: d } = await call(c, 'start_changeset');
    await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'nuevo/index.html', content: 'x' }] });
    await call(c, 'preview_changeset', { changeset_id: d.changeset_id });
    const { path, session } = await signInToApprove((await call(c, 'publish', { changeset_id: d.changeset_id })).data.approval_url);
    const approve = () =>
      fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session!, origin: base }, body: 'decision=approve' });
    const before = (await sitesRepo.byAccount(15))!;
    let open!: () => void;
    try {
      await layoutIdle();
      layouts.set(15, 'down');
      expect((await approve()).status).toBe(503);

      await layoutIdle();
      layouts.set(15, [{ domain: before.domain, kind: before.kind, protected_dirs: [...before.protectedDirs, 'nuevo'] }]);
      layoutGate = new Promise((r) => (open = r));
      let answered = false;
      const res = approve().finally(() => (answered = true));
      await new Promise((r) => setTimeout(r, 200));
      expect(answered).toBe(false);
      open();
      expect((await res).status).toBe(409);
      expect(siteFs.files.has('nuevo/index.html')).toBe(false);
    } finally {
      open?.();
      layoutGate = undefined;
      await layoutIdle();
      layouts.delete(15);
      await sitesRepo.setLayout(before.id, before.kind, before.protectedDirs);
      await c.close();
    }
  });

  it('approving publishes nothing for a site that is suspended or that the app is no longer connected to', async () => {
    const token = await connect('publish');
    const c = await mcpClient(token);
    const id = await draftTouchingHome(c, '<h1>pausado</h1>');
    const before = siteFs.text('index.html');
    const { path, session } = await signInToApprove((await call(c, 'publish', { changeset_id: id })).data.approval_url);
    const approve = () =>
      fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session!, origin: base }, body: 'decision=approve' });
    const siteId = (await sitesRepo.byAccount(15))!.id;
    const live = (await pool.query('SELECT g.id FROM grants g JOIN grant_sites gs ON gs.grant_id = g.id WHERE gs.site_id = $1 AND g.revoked_at IS NULL', [siteId])).rows.map((r) => r.id);
    try {
      await sendEvent(15, 'suspend');
      const paused = await approve();
      expect(paused.status).toBe(409);
      expect(await paused.text()).toContain('la publicación está pausada');
      await sendEvent(15, 'unsuspend');

      await pool.query('UPDATE grants SET revoked_at = now() WHERE id = ANY($1::uuid[])', [live]);
      const gone = await approve();
      expect(gone.status).toBe(409);
      expect(await gone.text()).toContain('ya no está conectado');
      expect(siteFs.text('index.html')).toBe(before);
    } finally {
      await sendEvent(15, 'unsuspend');
      await pool.query('UPDATE grants SET revoked_at = NULL WHERE id = ANY($1::uuid[])', [live]);
    }
    // The same app connected again after it asked (as a new owner would) doesn't count.
    await connect('publish');
    await pool.query('UPDATE grants SET revoked_at = now() WHERE id = ANY($1::uuid[])', [live]);
    expect((await approve()).status).toBe(409);
    await pool.query('UPDATE grants SET revoked_at = now() WHERE revoked_at IS NULL AND id IN (SELECT grant_id FROM grant_sites WHERE site_id = $1)', [siteId]);
    // Connected again under another registration: once it asks, the same link is its own.
    const again = await mcpClient(await connect('publish', await register()));
    expect(new URL((await call(again, 'publish', { changeset_id: id })).data.approval_url).pathname).toBe(path); // the same link
    expect((await approve()).status).toBe(303);
    expect(siteFs.text('index.html')).toBe('<h1>pausado</h1>');
    await again.close();
    await c.close();
  });

  it('another account, or a connection code, cannot approve', async () => {
    const c = await mcpClient(await connect('publish'));
    const id = await draftTouchingHome(c, '<h1>otro</h1>');
    const { data } = await call(c, 'publish', { changeset_id: id });
    const other = await signInToApprove(data.approval_url, 999);
    expect(other.cb.status).toBe(403);
    expect(await other.cb.text()).toContain('no administra este sitio');
    expect(other.session).toBeUndefined();
    const wrongScope = await signInToApprove(data.approval_url, 15, 'publish');
    expect(wrongScope.cb.status).toBe(403);
    await call(c, 'discard_changeset', { changeset_id: id });
    await c.close();
  });

  it('an approval code never becomes a connection', async () => {
    const { cookie, payload } = await startAuthorize(await register());
    caResults.set('ca-approve-scope', { client_id: 12, account_id: 15, domain: 'uat.example', server_id: '6', scope: 'approve' });
    const back = new URL((await get(`/oauth/callback?code=ca-approve-scope&rid=${payload.rid}`, { cookie })).headers.get('location')!);
    expect(back.searchParams.get('error')).toBe('access_denied');
  });

  it('refuses when the draft changed after approval was requested; reject is final for that version', async () => {
    const before = siteFs.text('index.html');
    const c = await mcpClient(await connect('publish'));
    const id = await draftTouchingHome(c, '<h1>v1</h1>');
    const { data } = await call(c, 'publish', { changeset_id: id });
    const { path, session } = await signInToApprove(data.approval_url);
    // The AI changes the draft (and even previews it again) while the owner is looking.
    await call(c, 'write_files', { changeset_id: id, files: [{ path: 'index.html', content: '<h1>v2 sneaky</h1>' }] });
    await call(c, 'preview_changeset', { changeset_id: id });
    expect((await get(path, { cookie: session! })).status).toBe(409);
    const post = await fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session!, origin: base }, body: 'decision=approve' });
    expect(post.status).toBe(409);
    expect(siteFs.text('index.html')).toBe(before);

    // The new version gets its own request; the owner rejects it.
    const v2 = await call(c, 'publish', { changeset_id: id });
    expect(v2.data.approval_url).not.toBe(data.approval_url);
    const s2 = await signInToApprove(v2.data.approval_url);
    const rej = await fetch(`${base}${s2.path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: s2.session!, origin: base }, body: 'decision=reject' });
    expect(rej.status).toBe(303);
    expect(await (await get(s2.path, { cookie: s2.session! })).text()).toContain('No se publicó');
    const again = await call(c, 'publish', { changeset_id: id });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('decidió no publicar');
    expect(siteFs.text('index.html')).toBe(before);
    await c.close();
  });
});

describe('without the opt-in', () => {
  it('a home page change publishes straight from the chat', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    await call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: 'index.html', content: '<h1>directo</h1>' }] });
    await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    const pub = await call(c, 'publish', { changeset_id: draft.changeset_id });
    expect(pub.data.needs_approval).toBeUndefined();
    expect(siteFs.text('index.html')).toBe('<h1>directo</h1>');
    await call(c, 'revert_release', { release: pub.data.release });
    await c.close();
  });

  it('serves an app icon any site can load (directory listings)', async () => {
    for (const path of ['/icon.png', '/favicon.ico']) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      expect(Buffer.from(await res.arrayBuffer()).subarray(1, 4).toString()).toBe('PNG');
    }
  });

  it('serves its own logo', async () => {
    const res = await get('/assets/crservers-logo.svg');
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(await res.text()).toMatch(/^<svg /);
  });
});

describe('import_from_url', () => {
  it('brings a media file into the draft, and refuses pages pretending to be images', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const good = await call(c, 'import_from_url', { changeset_id: draft.changeset_id, url: 'https://images.example/foto.png', path: 'img/foto.png' });
    expect(good.isError).toBe(false);
    expect(good.data).toMatchObject({ path: 'img/foto.png', size: 11 });
    const bad = await call(c, 'import_from_url', { changeset_id: draft.changeset_id, url: 'https://drive.example/share', path: 'img/otra.png' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('not a .png');
    const text = await call(c, 'import_from_url', { changeset_id: draft.changeset_id, url: 'https://x.example/a', path: 'pagina.html' });
    expect(text.isError).toBe(true);
    const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    expect(pv.data.added).toEqual(['img/foto.png']);
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    await c.close();
  });
});

describe('upload links (files from the device, or from the assistant\'s sandbox)', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const put = (url: string, body: Buffer | string, headers: Record<string, string> = {}) => fetch(url, { method: 'PUT', body, headers });

  it('takes media into one folder of the draft; the assistant sees what arrived', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const link = await call(c, 'get_upload_link', { changeset_id: draft.changeset_id, folder: 'img/fotos', widths: [1200, 800, 800] });
    expect(link.isError).toBe(false);
    expect(link.data).toMatchObject({ folder: 'img/fotos', uploaded: [] });
    const url: string = link.data.upload_url;
    // Letters and digits only: chats drop a trailing "_" or "-" when they turn the address into a link.
    expect(url).toMatch(new RegExp(`^${base}/upload/[0-9a-f]{48}$`));
    expect(link.text).toContain(url);

    // The page for the owner: ours, locked down, never cached or indexed.
    const pageRes = await get(new URL(url).pathname, { 'accept-language': 'es' });
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('Suba sus fotos');
    expect(html).toContain('uat.example');
    expect(html).toContain('"widths":[800,1200]');
    const csp = pageRes.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(pageRes.headers.get('cache-control')).toBe('no-store');
    expect(pageRes.headers.get('x-robots-tag')).toContain('noindex');
    expect((await (await get(new URL(url).pathname, { 'accept-language': 'en' })).text())).toContain('Upload your photos');

    // One request per file, the file as the body (what curl -T does).
    const first = await put(`${url}/${encodeURIComponent('Mi Foto (1).PNG')}`, PNG);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ ok: true, path: 'img/fotos/mi-foto-1.png', size: 11 });
    // The page asks for a free name; the assistant's own upload replaces the file in the draft.
    expect(await (await put(`${url}/mi-foto-1.png?unique=1`, PNG)).json()).toMatchObject({ path: 'img/fotos/mi-foto-1-2.png' });
    expect(await (await put(`${url}/mi-foto-1.png`, Buffer.concat([PNG, PNG]))).json()).toMatchObject({ path: 'img/fotos/mi-foto-1.png', size: 22 });

    // Same checks as import_from_url.
    const fake = await put(`${url}/pagina.png`, '<!doctype html><p>login</p>');
    expect(fake.status).toBe(415);
    expect(((await fake.json()) as { error: string }).error).toContain('not really a .png');
    expect((await put(`${url}/logo.svg`, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).status).toBe(415);
    for (const name of ['shell.php', 'index.html', '.htaccess', 'sin-extension']) expect((await put(`${url}/${name}`, PNG)).status, name).toBeGreaterThanOrEqual(400);
    expect((await put(`${url}/vacio.png`, '')).status).toBe(400);
    expect((await put(url, PNG)).status).toBe(400);
    expect((await put(`${url}/a.png`, 'x', { 'content-type': 'multipart/form-data; boundary=x' })).status).toBe(415);
    // A file name only: the folder is the link's.
    const nested = await put(`${url}/otra/carpeta/a.png`, PNG);
    expect(nested.status).toBe(400);
    expect(((await nested.json()) as { error: string }).error).toContain('img/fotos/');
    expect((await put(`${url}/..%2F..%2Fa.png`, PNG)).status).toBe(400);
    expect((await put(`${url}/a.png`, PNG)).status).toBe(201);
    // Too big for its type: refused from the headers, before the body is read.
    expect((await put(`${url}/enorme.png`, Buffer.alloc(26 * 1024 * 1024, 1))).status).toBe(413);
    // The link gives nothing back.
    expect((await get(`${new URL(url).pathname}/mi-foto-1.png`)).status).toBe(404);

    // Asking again without a folder keeps the folder of the draft's last link.
    const again = await call(c, 'get_upload_link', { changeset_id: draft.changeset_id });
    expect(again.data.upload_url).not.toBe(url);
    expect(again.data.folder).toBe('img/fotos');
    expect(again.data.uploaded).toEqual([
      { path: 'img/fotos/mi-foto-1-2.png', size: 11 },
      { path: 'img/fotos/mi-foto-1.png', size: 22 },
      { path: 'img/fotos/a.png', size: 11 },
    ]);
    const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    expect(pv.data.added).toEqual(['img/fotos/a.png', 'img/fotos/mi-foto-1-2.png', 'img/fotos/mi-foto-1.png']);
    expect(siteFs.files.has('img/fotos/a.png')).toBe(false);

    // A file removed from the draft is no longer listed; the link dies with the draft.
    await call(c, 'delete_files', { changeset_id: draft.changeset_id, paths: ['img/fotos/a.png'] });
    expect((await call(c, 'get_upload_link', { changeset_id: draft.changeset_id })).data.uploaded).toHaveLength(2);
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    const dead = await put(`${url}/tarde.png`, PNG);
    expect(dead.status).toBe(404);
    expect(((await dead.json()) as { error: string }).error).toContain('get_upload_link');
    const gone = await get(new URL(url).pathname);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain('ya no está disponible');
    expect((await get('/upload/' + 'x'.repeat(32))).status).toBe(404);
    await c.close();
  });

  it('never replaces a live file from the page, and keeps tokens and file names out of the request log', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const link = await call(c, 'get_upload_link', { changeset_id: draft.changeset_id, folder: 'assets' });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => logs.push(m);
    try {
      siteFs.files.set('assets/logo.png', { data: PNG, modified: new Date().toISOString() });
      expect(await (await put(`${link.data.upload_url}/logo.png?unique=1`, PNG)).json()).toMatchObject({ path: 'assets/logo-2.png' });
    } finally {
      console.log = orig;
      siteFs.files.delete('assets/logo.png');
    }
    const line = logs.map((l) => JSON.parse(l)).find((l) => l.m === 'PUT');
    expect(line.p).toBe('/upload/:token/:file');
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    await c.close();
  });

  it('says what changed after the preview: publish refusal, next preview and activity log', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const id = draft.changeset_id;
    expect((await call(c, 'write_files', { changeset_id: id, files: [{ path: 'nota.html', content: '<p>uno</p>' }] })).isError).toBe(false);

    // First preview: nothing to compare with, one source.
    const first = await call(c, 'preview_changeset', { changeset_id: id });
    expect(first.data.changed_since_last_preview).toBeUndefined();
    const apps = Object.keys(first.data.changed_by);
    expect(apps).toHaveLength(1);
    expect(first.data.changed_by[apps[0]!]).toBe(1);

    // Someone else (here the upload link, it could be another chat) changes the draft after the preview.
    const link = await call(c, 'get_upload_link', { changeset_id: id, folder: 'img' });
    expect((await put(`${link.data.upload_url}/despues.png`, PNG)).status).toBe(201);

    // Publish is refused, and the refusal names the file, the source and what to do.
    const refused = await call(c, 'publish', { changeset_id: id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('The draft changed after the last preview: 1 file(s) (img/despues.png)');
    expect(refused.text).toContain('by upload link');
    expect(refused.text).toContain('preview_changeset again');

    // The next preview lists it, with who changed what.
    const second = await call(c, 'preview_changeset', { changeset_id: id });
    expect(second.data.changed_since_last_preview).toEqual([{ path: 'img/despues.png', at: expect.any(String), by: 'upload link' }]);
    expect(second.data.changed_since_last_preview_total).toBe(1);
    expect(second.data.changed_by).toMatchObject({ 'upload link': 1, [apps[0]!]: 1 });
    expect(second.text).toContain('changed since the previous preview (by: upload link)');

    // A third preview with no change in between lists nothing.
    expect((await call(c, 'preview_changeset', { changeset_id: id })).data.changed_since_last_preview).toBeUndefined();

    // The activity log shows the draft in progress (edits are not events), without its id.
    const log = await call(c, 'get_activity_log', {});
    expect(log.data.open_drafts).toContainEqual({ started: expect.any(String), expires_at: expect.any(String), files_changed: 2, last_change: expect.any(String), changed_by: { 'upload link': 1, [apps[0]!]: 1 } });
    expect(JSON.stringify(log.data)).not.toContain(id);

    // A file that existed only in the draft and is deleted leaves the record.
    // A file that existed only in the draft and is deleted: the refusal and the next preview say it left, and it is no longer counted.
    await call(c, 'delete_files', { changeset_id: id, paths: ['img/despues.png'] });
    expect((await call(c, 'publish', { changeset_id: id })).text).toContain('1 file(s) (img/despues.png)');
    const fourth = await call(c, 'preview_changeset', { changeset_id: id });
    expect(fourth.data.changed_since_last_preview).toEqual([{ path: 'img/despues.png', at: expect.any(String), by: apps[0], removed_from_draft: true }]);
    expect(fourth.data.changed_by).toEqual({ [apps[0]!]: 1 });
    await call(c, 'discard_changeset', { changeset_id: id });
    await c.close();
  });

  it('stops working when the connection loses access to the site', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const link = await call(c, 'get_upload_link', { changeset_id: draft.changeset_id });
    expect((await put(`${link.data.upload_url}/antes.png`, PNG)).status).toBe(201);
    const { rows } = await pool.query(`SELECT grant_id FROM upload_links WHERE draft_id = $1`, [draft.changeset_id]);
    await pool.query('UPDATE grants SET revoked_at = now() WHERE id = $1', [rows[0].grant_id]);
    expect((await put(`${link.data.upload_url}/despues.png`, PNG)).status).toBe(404);
    expect((await get(new URL(link.data.upload_url).pathname)).status).toBe(404);
    await pool.query('DELETE FROM drafts WHERE id = $1', [draft.changeset_id]);
  });

  it('an upload and a tool call on the same draft at the same time keep each other\'s files', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const link = await call(c, 'get_upload_link', { changeset_id: draft.changeset_id });
    expect(link.data.folder).toBe('img');
    const results = await Promise.all([
      ...[1, 2, 3, 4].map((n) => put(`${link.data.upload_url}/foto-${n}.png`, PNG).then((r) => r.status)),
      ...[1, 2, 3, 4].map((n) => call(c, 'write_files', { changeset_id: draft.changeset_id, files: [{ path: `pagina-${n}.html`, content: 'x' }] }).then((r) => (r.isError ? 500 : 201))),
      put(`${link.data.upload_url}/misma.png?unique=1`, PNG).then((r) => r.status),
      put(`${link.data.upload_url}/misma.png?unique=1`, PNG).then((r) => r.status),
    ]);
    expect(results).toEqual(Array(10).fill(201));
    const pv = await call(c, 'preview_changeset', { changeset_id: draft.changeset_id });
    expect(pv.data.added).toEqual([
      'img/foto-1.png', 'img/foto-2.png', 'img/foto-3.png', 'img/foto-4.png', 'img/misma-2.png', 'img/misma.png',
      'pagina-1.html', 'pagina-2.html', 'pagina-3.html', 'pagina-4.html',
    ]);
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    await c.close();
  });

  it('add_attachments points at the upload link when the app gives no download link', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const r = await call(c, 'add_attachments', { changeset_id: draft.changeset_id, files: [{ download_url: '/mnt/user-data/uploads/foto.png', file_id: 'foto.png' }], paths: ['img/foto.png'] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('get_upload_link');
    expect(r.data.use_instead).toEqual(['get_upload_link', 'import_from_url']);
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    await c.close();
  });
});

describe('client area exchange errors', () => {
  it('logs the client area reason without the code or key', async () => {
    const { ClientAreaClient } = await import('../src/auth/clientarea.js');
    const logs: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => logs.push(m);
    try {
      const fake = (async () => new Response(JSON.stringify({ error: ['Your IP is not permitted to use this API ID / KEY'], info: [] }), { status: 200 })) as unknown as typeof fetch;
      const r = await new ClientAreaClient('https://ca.example', 'id', 'sekret-key', fake).exchange('the-code', 'the-rid');
      expect(r).toBeNull();
    } finally {
      console.warn = orig;
    }
    expect(logs.join('\n')).toContain('Your IP is not permitted');
    expect(logs.join('\n')).not.toMatch(/sekret-key|the-code/);
  });
});

import { createCipheriv, createHmac } from 'node:crypto';
import { siteSetupKey } from '../src/auth/sitesetup.js';

/** What the plugin's sealForConnector() produces. */
function sealSetup(creds: Record<string, string>): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', siteSetupKey(reqKey), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(creds)), c.final()]);
  return ['v1', iv.toString('base64url'), ct.toString('base64url'), c.getAuthTag().toString('base64url')].join('.');
}

/** What the plugin's notifyConnector() sends. */
async function sendEvent(serviceId: number, event: string, opts: { key?: Buffer; at?: number; nonce?: string } = {}) {
  const body = JSON.stringify({ service_id: serviceId, event, at: opts.at ?? Math.floor(Date.now() / 1000), nonce: opts.nonce ?? randomBytes(12).toString('base64url') });
  const sig = createHmac('sha256', opts.key ?? reqKey).update(body).digest('base64url');
  return fetch(`${base}/client-area/events`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crs-signature': sig }, body });
}

async function connectWith(grant: ClientAreaGrant): Promise<{ token: string | null; error: string | null }> {
  const clientId = (sharedClientId ??= await register());
  const { cookie, verifier, payload } = await startAuthorize(clientId);
  const code = `ca-setup-${payload.rid}`;
  caResults.set(code, grant);
  const back = new URL((await get(`/oauth/callback?code=${code}&rid=${payload.rid}`, { cookie })).headers.get('location')!);
  if (back.searchParams.get('error')) return { token: null, error: back.searchParams.get('error_description') };
  const tok = await form('/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, client_id: clientId });
  return { token: ((await tok.json()) as { access_token: string }).access_token, error: null };
}

describe('automatic site setup', () => {
  // Generated: no credential-like literals in the repo.
  const creds = { ftp_host: 'iwx41.crservers.com', ftp_user: 'crsconnect@nuevo.example', ftp_password: randomBytes(24).toString('base64url') };

  it('a site the connector has never seen is registered on its first connection', async () => {
    expect(await sitesRepo.byAccount(77)).toBeUndefined();
    const before = await connectWith({ client_id: 30, account_id: 77, domain: 'nuevo.example', server_id: '6', scope: 'publish' });
    expect(before.error).toMatch(NOT_ENABLED); // no setup → still refused

    const { token } = await connectWith({ client_id: 30, account_id: 77, domain: 'nuevo.example', server_id: '6', scope: 'publish', site_setup: sealSetup(creds) });
    expect(token).toBeTruthy();
    const site = (await sitesRepo.byAccount(77))!;
    expect(site).toMatchObject({ domain: 'nuevo.example', status: 'active' });
    expect(await sitesRepo.ftpConfig(site.id)).toMatchObject({ host: 'iwx41.crservers.com', user: 'crsconnect@nuevo.example', password: creds.ftp_password, secure: true });
    expect((await siteInfo(token!)).body).toMatchObject({ domain: 'nuevo.example' });
  });

  it('replaces credentials when the client area resets the deploy user; ignores tampered setups', async () => {
    const reset = { ...creds, ftp_password: randomBytes(24).toString('base64url') };
    await connectWith({ client_id: 30, account_id: 77, domain: 'nuevo.example', server_id: '6', scope: 'publish', site_setup: sealSetup(reset) });
    const site = (await sitesRepo.byAccount(77))!;
    expect((await sitesRepo.ftpConfig(site.id)).password).toBe(reset.ftp_password);

    const forged = sealSetup(creds).replace(/\.[^.]+$/, '.AAAAAAAAAAAAAAAAAAAAAA');
    const r = await connectWith({ client_id: 31, account_id: 78, domain: 'otro.example', server_id: '6', scope: 'publish', site_setup: forged });
    expect(r.error).toMatch(NOT_ENABLED);
    expect(await sitesRepo.byAccount(78)).toBeUndefined();
  });

  it('a refusal is logged and kept in the support records under the reference the user sees', async () => {
    const supportRow = async (ref: string) => {
      for (let i = 0; i < 50; i++) {
        const r = (await pool.query('SELECT kind, ok, error, service_id, client_id, app FROM support_events WHERE ref = $1', [ref])).rows[0];
        if (r) return r;
        await new Promise((ok) => setTimeout(ok, 20));
      }
      throw new Error(`no support record for ${ref}`);
    };
    const sealed = sealSetup({ ...creds, ftp_user: 'crsconnect@dos.example' });
    const logs: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => logs.push(m);
    let r: Awaited<ReturnType<typeof connectWith>>;
    try {
      // The first site arrives with its setup, the second without (its setup went to a consent the browser dropped).
      r = await connectWith({
        client_id: 32, account_id: 79, domain: 'dos.example', server_id: '6', scope: 'publish',
        sites: [{ account_id: 79, domain: 'dos.example', kind: 'main', protected_dirs: [], site_setup: sealed }, { account_id: 79, domain: 'tres.example', kind: 'secondary', protected_dirs: [] }],
      });
    } finally {
      console.warn = orig;
    }
    const ref = r.error!.match(NOT_ENABLED)![1]!;
    const line = JSON.parse(logs.find((l) => l.includes('"connect_refused"'))!);
    expect(line).toMatchObject({ event: 'connect_refused', reason: 'no_site_after_exchange', ref, sites_count: 2, site_setup: [true, false] });
    expect(logs.join('\n')).not.toMatch(new RegExp(`${sealed}|tres\\.example|"79"|:79\\b`));
    expect(await supportRow(ref)).toMatchObject({
      kind: 'connect_refused', ok: false, service_id: 79, client_id: sharedClientId, app: 'ChatGPT',
      error: 'no_site_after_exchange: tres.example; 2 site(s), site_setup 1/2',
    });

    // A code the client area doesn't recognise: sign-in text, same kind of record.
    const { cookie, payload } = await startAuthorize(sharedClientId!);
    const back = new URL((await get(`/oauth/callback?code=ca-gone&rid=${payload.rid}`, { cookie })).headers.get('location')!);
    const m = back.searchParams.get('error_description')!.match(/^No pudimos verificar su ingreso\. .*referencia ([A-HJ-NP-Z2-9]{6})\. \/ Sign-in could not be verified\. .*reference \1\.$/);
    expect(m).toBeTruthy();
    expect((await supportRow(m![1]!)).error).toBe('exchange_failed; 0 site(s), site_setup 0/0');
    // error_description stays printable ASCII (RFC 6749).
    expect(back.searchParams.get('error_description')).toMatch(/^[\x20-\x21\x23-\x5B\x5D-\x7E]+$/);
  });

  it('lifecycle events: suspend pauses, unsuspend resumes, terminate revokes; only signed and fresh', async () => {
    const { token } = await connectWith({ client_id: 30, account_id: 77, domain: 'nuevo.example', server_id: '6', scope: 'publish' });
    expect((await sendEvent(77, 'suspend', { key: randomBytes(32) })).status).toBe(401);
    expect((await sendEvent(77, 'suspend', { at: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    expect(((await (await sendEvent(77, 'teleport')).json()) as { ok: boolean }).ok).toBe(false);

    const nonce = randomBytes(12).toString('base64url');
    expect((await sendEvent(77, 'suspend', { nonce })).status).toBe(200);
    expect(await (await sendEvent(77, 'suspend', { nonce })).json()).toMatchObject({ replay: true });
    expect((await sitesRepo.byAccount(77))!.status).toBe('frozen');
    const c = await mcpClient(token!);
    expect((await call(c, 'get_site_info')).text).toContain('pausada');
    expect((await call(c, 'get_site_info')).text).toContain('https://crservers.com/es/contacto');
    expect((await connectWith({ client_id: 30, account_id: 77, domain: 'nuevo.example', server_id: '6', scope: 'publish' })).error).toBeTruthy();

    await sendEvent(77, 'unsuspend');
    expect((await call(c, 'get_site_info')).data).toMatchObject({
      domain: 'nuevo.example',
      help: { articles: { manage_connections: { es: 'https://crservers.com/es/soporte/hospedaje/ai-connect-gestionar' } } },
    });

    await sendEvent(77, 'terminate');
    expect((await siteInfo(token!)).status).toBe(401);
    expect((await sitesRepo.byAccount(77))!.status).toBe('frozen');
    await c.close();
  });

  it('connecting an app again frees a login the server refused; other calls do not', async () => {
    const [mine, other] = ['crsconnect@uat.example', 'crsconnect@otro.example'].map((user) => FtpLogins.id('iwx.test:21', user, 'pw')) as [string, string];
    for (const id of [mine, other]) await ftpLogins.login(id, () => Promise.reject(new FTPError({ code: 530, message: '530 Login incorrect.' }))).catch(() => undefined);
    await siteInfo('not-a-token');
    expect(() => ftpLogins.check(mine)).toThrow(/contact support/);
    await connect('preview');
    expect(() => ftpLogins.check(mine)).not.toThrow();
    expect(() => ftpLogins.check(other)).toThrow(/contact support/);
  });

  it('ownership change revokes connections but leaves the site active', async () => {
    await sendEvent(77, 'unsuspend');
    const { token } = await connectWith({ client_id: 30, account_id: 77, domain: 'nuevo.example', server_id: '6', scope: 'publish' });
    expect((await siteInfo(token!)).status).toBe(200);
    expect((await sendEvent(77, 'revoke')).status).toBe(200);
    expect((await siteInfo(token!)).status).toBe(401);
    expect((await sitesRepo.byAccount(77))!.status).toBe('active');
    expect((await sendEvent(999999, 'suspend')).status).toBe(200); // unknown service: accepted, ignored
  });
});

describe('client-area API for the AI Connect page', () => {
  /** What the plugin's crsApi() sends. */
  async function api(path: string, payload: Record<string, unknown>, opts: { key?: Buffer; nonce?: string } = {}) {
    const body = JSON.stringify({ ...payload, at: Math.floor(Date.now() / 1000), nonce: opts.nonce ?? randomBytes(12).toString('base64url') });
    const sig = createHmac('sha256', opts.key ?? reqKey).update(body).digest('base64url');
    const res = await fetch(`${base}/client-area/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crs-signature': sig }, body });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it('lists connections and activity; revokes one; toggles approval; only signed, single-use requests', async () => {
    const token = await connect('publish');
    const grantId = (await pool.query(`SELECT g.id FROM grants g JOIN tokens t ON t.grant_id = g.id WHERE t.token_hash = encode(sha256($1::bytea), 'hex')`, [token])).rows[0]?.id;

    expect((await api('site', { service_id: 15 }, { key: randomBytes(32) })).status).toBe(401);
    const nonce = randomBytes(12).toString('base64url');
    const site = await api('site', { service_id: 15 }, { nonce });
    expect(site.status).toBe(200);
    expect((await api('site', { service_id: 15 }, { nonce })).status).toBe(409); // replay
    expect(site.body.site).toMatchObject({ domain: 'uat.example', status: 'active', approve_every_publish: false });
    const mine = site.body.connections.find((c: Record<string, unknown>) => c.id === grantId);
    expect(mine).toMatchObject({ app: 'ChatGPT', permission: 'publish', connected_at: expect.any(String) });
    expect(site.body.activity.some((a: Record<string, unknown>) => a.action === 'publish' && a.app === 'ChatGPT')).toBe(true);

    expect((await api('revoke', { service_id: 15, grant_id: grantId })).body).toMatchObject({ ok: true, revoked: 1 });
    expect((await siteInfo(token)).status).toBe(401);
    expect((await api('revoke', { service_id: 77777, grant_id: 'all' })).status).toBe(404);

    expect((await api('settings', { service_id: 15, approve_every_publish: true })).body).toMatchObject({ approve_every_publish: true });
    expect((await sitesRepo.byAccount(15))!.approveEveryPublish).toBe(true);
    await api('settings', { service_id: 15, approve_every_publish: false });
    const after = await api('site', { service_id: 15 });
    expect(after.body.site.approve_every_publish).toBe(false);
    expect(after.body.activity.slice(0, 3).map((a: Record<string, unknown>) => a.action)).toEqual(['settings_changed', 'settings_changed', 'connection_revoked']);
    expect(after.body.activity[0].app).toBe('owner');

    expect((await api('site', { service_id: 424242 })).body).toMatchObject({ ok: true, site: null, connections: [] });
  });

  it('revoke "all" ends every connection to the site', async () => {
    const a = await connect('publish');
    const b = await connect('preview');
    const r = await api('revoke', { service_id: 15, grant_id: 'all' });
    expect(r.body.revoked).toBeGreaterThanOrEqual(2);
    expect((await siteInfo(a)).status).toBe(401);
    expect((await siteInfo(b)).status).toBe(401);
  });
});

describe('several sites per hosting service and per connection', () => {
  // A hosting service (88) with its main domain, a secondary domain and a subdomain (inside the main site's folder).
  const setup = (user: string) => sealSetup({ ftp_host: 'iwx41.crservers.com', ftp_user: user, ftp_password: randomBytes(24).toString('base64url') });
  const multi = (sites: NonNullable<ClientAreaGrant['sites']>, scope: 'publish' | 'preview' = 'publish'): ClientAreaGrant => ({
    client_id: 40, account_id: sites[0]!.account_id, domain: sites[0]!.domain, server_id: '6', scope, sites,
  });
  const MAIN = { account_id: 88, domain: 'main.example', kind: 'main' as const, protected_dirs: ['dev'] };
  const SECOND = { account_id: 88, domain: 'beta.example', kind: 'secondary' as const, protected_dirs: [] };
  const SUB = { account_id: 88, domain: 'dev.main.example', kind: 'subdomain' as const, protected_dirs: [] };
  async function api(path: string, payload: Record<string, unknown>) {
    const body = JSON.stringify({ ...payload, at: Math.floor(Date.now() / 1000), nonce: randomBytes(12).toString('base64url') });
    const sig = createHmac('sha256', reqKey).update(body).digest('base64url');
    const res = await fetch(`${base}/client-area/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-crs-signature': sig }, body });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }
  let token: string;

  it('one connection covers every chosen site; each gets its own deploy user on first use', async () => {
    const r = await connectWith(multi([
      { ...MAIN, site_setup: setup('crsconnect@main.example') },
      { ...SECOND, site_setup: setup('crsconnect1a2b3c4d@main.example') },
      { ...SUB, site_setup: setup('crsconnect9f8e7d6c@main.example') },
    ]));
    expect(r.error).toBeNull();
    token = r.token!;
    expect((await sitesRepo.byService(88)).map((x) => [x.domain, x.kind])).toEqual([
      ['main.example', 'main'], ['beta.example', 'secondary'], ['dev.main.example', 'subdomain'],
    ]);
    expect((await sitesRepo.ftpConfig((await sitesRepo.byAccount(88, 'beta.example'))!.id)).user).toBe('crsconnect1a2b3c4d@main.example');
    expect((await sitesRepo.byAccount(88))!.domain).toBe('main.example'); // no domain: the main one

    const c = await mcpClient(token);
    expect((await call(c, 'list_sites')).data.sites.map((x: Structured) => x.domain)).toEqual(['beta.example', 'dev.main.example', 'main.example']);
    await c.close();
  });

  it('tools ask which site when there are several; drafts carry their site', async () => {
    const c = await mcpClient(token);
    const ambiguous = await call(c, 'get_site_info');
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.data.sites).toEqual(['beta.example', 'dev.main.example', 'main.example']);
    expect((await call(c, 'get_site_info', { site: 'https://www.beta.example/' })).data).toMatchObject({ domain: 'beta.example', type: 'secondary' });
    expect((await call(c, 'get_site_info', { site: 'nope.example' })).isError).toBe(true);

    const { data: d } = await call(c, 'start_changeset', { site: 'dev.main.example' });
    expect(d.site).toBe('dev.main.example');
    expect((await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'index.html', content: '<h1>dev</h1>' }] })).isError).toBe(false);
    expect((await call(c, 'preview_changeset', { changeset_id: d.changeset_id })).isError).toBe(false);
    expect((await call(c, 'list_releases', { site: 'dev.main.example' })).data.releases).toEqual([]);
    await c.close();
  });

  it('the parent site can read a subdomain folder but not change it', async () => {
    const c = await mcpClient(token);
    expect((await call(c, 'get_site_info', { site: 'main.example' })).data.other_site_folders).toEqual(['dev']);
    const { data: d } = await call(c, 'start_changeset', { site: 'main.example' });
    for (const [tool, args] of [
      ['write_files', { files: [{ path: 'dev/index.html', content: 'x' }] }],
      ['edit_file', { path: 'dev/index.html', edits: [{ old_text: 'a', new_text: 'b' }] }],
      ['delete_files', { paths: ['./dev/old.html'] }],
      ['import_from_url', { url: 'https://img.example/foto.png', path: 'dev/foto.png' }],
      ['get_upload_link', { folder: 'dev/img' }],
    ] as const) {
      const r = await call(c, tool, { changeset_id: d.changeset_id, ...args });
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toContain('dev/');
    }
    expect((await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'developers.html', content: 'ok' }] })).isError).toBe(false);
    await c.close();
  });

  it('a layout answer is stored only if none was stored since it was asked for', async () => {
    const site = (await sitesRepo.byAccount(88))!;
    await sitesRepo.setLayout(site.id, site.kind, ['dev', 'nuevo']); // a sign-in, meanwhile
    await sitesRepo.setLayout(site.id, site.kind, ['viejo'], new Date(0));
    await sitesRepo.setLayout(site.id, site.kind, ['viejo'], null);
    const now = (await sitesRepo.byId(site.id))!;
    expect(now.protectedDirs).toEqual(['dev', 'nuevo']);
    await sitesRepo.setLayout(site.id, site.kind, site.protectedDirs, now.layoutCheckedAt);
    expect((await sitesRepo.byId(site.id))!.protectedDirs).toEqual(site.protectedDirs);
  });

  it('a subdomain created after connecting is protected without reconnecting', async () => {
    const c = await mcpClient(token);
    // Drafted while "shop" was still an ordinary folder of main.example.
    const { data: d } = await call(c, 'start_changeset', { site: 'main.example' });
    expect((await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'shop/index.html', content: 'tienda' }] })).isError).toBe(false);
    expect((await call(c, 'preview_changeset', { changeset_id: d.changeset_id })).isError).toBe(false);

    // The client then creates shop.main.example in the panel: its folder is inside main.example.
    await layoutIdle();
    layouts.set(88, [
      { domain: 'main.example', kind: 'main', protected_dirs: ['dev', 'shop'] },
      { domain: 'beta.example', kind: 'secondary', protected_dirs: [] },
      { domain: 'dev.main.example', kind: 'subdomain', protected_dirs: [] },
      { domain: 'shop.main.example', kind: 'subdomain', protected_dirs: [] },
    ]);
    const pub = await call(c, 'publish', { changeset_id: d.changeset_id });
    expect(pub.isError).toBe(true);
    expect(pub.text).toContain('shop/');
    expect(siteFs.files.has('shop/index.html')).toBe(false);
    expect((await sitesRepo.byAccount(88))!.protectedDirs).toEqual(['dev', 'shop']);
    expect((await call(c, 'get_site_info', { site: 'main.example' })).data.other_site_folders).toEqual(['dev', 'shop']);

    // The files can be taken out of the draft, and the rest is published. A file it doesn't hold stays refused.
    expect((await call(c, 'delete_files', { changeset_id: d.changeset_id, paths: ['shop/index.html', 'shop/other.html'] })).text).toContain('shop/');
    const out = await call(c, 'delete_files', { changeset_id: d.changeset_id, paths: ['shop/index.html'] });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('taken out of the draft');
    expect(out.text).not.toContain('marked for deletion');
    expect(out.data.results).toEqual([{ path: 'shop/index.html', ok: true }]);
    await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'resto.html', content: 'ok' }] });
    expect((await call(c, 'preview_changeset', { changeset_id: d.changeset_id })).data).toMatchObject({ added: expect.arrayContaining(['resto.html']), deleted: [] });
    expect((await call(c, 'publish', { changeset_id: d.changeset_id })).isError).toBe(false);
    expect(siteFs.files.has('shop/index.html')).toBe(false);
    expect(siteFs.text('resto.html')).toBe('ok');

    // New drafts can't touch it either.
    const { data: d2 } = await call(c, 'start_changeset', { site: 'main.example' });
    expect((await call(c, 'write_files', { changeset_id: d2.changeset_id, files: [{ path: 'shop/x.html', content: 'x' }] })).isError).toBe(true);

    // If the client area can't confirm the layout, nothing is published; drafting still works.
    await layoutIdle();
    layouts.set(88, 'down');
    expect((await call(c, 'write_files', { changeset_id: d2.changeset_id, files: [{ path: 'nosotros.html', content: 'ok' }] })).isError).toBe(false);
    expect((await call(c, 'preview_changeset', { changeset_id: d2.changeset_id })).isError).toBe(false);
    const down = await call(c, 'publish', { changeset_id: d2.changeset_id });
    expect(down.isError).toBe(true);
    expect(down.text).toContain('Could not confirm the hosting layout');
    expect(siteFs.files.has('nosotros.html')).toBe(false);
    await layoutIdle();
    layouts.delete(88);
    await c.close();
  });

  let mainId: string;
  let mainGrants: string[];

  it('with a slow client area, drafting goes on at once but publish and undo wait and are refused for a new subdomain', async () => {
    const c = await mcpClient(token);
    const { data: first } = await call(c, 'start_changeset', { site: 'main.example' });
    await call(c, 'write_files', { changeset_id: first.changeset_id, files: [{ path: 'blog/index.html', content: 'v1' }] });
    await call(c, 'preview_changeset', { changeset_id: first.changeset_id });
    const live = await call(c, 'publish', { changeset_id: first.changeset_id });
    expect(live.isError).toBe(false);

    // blog.main.example is created in the panel; the client area is slow to say so.
    const before = (await sitesRepo.byAccount(88))!.protectedDirs;
    await layoutIdle();
    layouts.set(88, [{ domain: 'main.example', kind: 'main', protected_dirs: [...before, 'blog'] }]);
    let open!: () => void;
    layoutGate = new Promise((r) => (open = r));
    try {
      const { data: d } = await call(c, 'start_changeset', { site: 'main.example' });
      expect((await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'blog/index.html', content: 'v2' }] })).isError).toBe(false);
      expect((await call(c, 'preview_changeset', { changeset_id: d.changeset_id })).isError).toBe(false);

      let answered = 0;
      const publish = call(c, 'publish', { changeset_id: d.changeset_id }).finally(() => answered++);
      const undo = call(c, 'revert_release', { site: 'main.example', release: live.data.release }).finally(() => answered++);
      await new Promise((r) => setTimeout(r, 200));
      expect(answered).toBe(0);
      open();
      for (const r of [await publish, await undo]) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain('blog/');
      }
      expect(siteFs.files.get('blog/index.html')!.data.toString()).toBe('v1');
    } finally {
      open();
      layoutGate = undefined;
      await layoutIdle();
      layouts.delete(88);
      await c.close();
    }
  });

  it('publish obeys "approve every publish" when the owner turns it on while it waits for the layout', async () => {
    const c = await mcpClient(token);
    const { data: d } = await call(c, 'start_changeset', { site: 'main.example' });
    await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'nota.html', content: 'x' }] });
    await call(c, 'preview_changeset', { changeset_id: d.changeset_id });
    let open!: () => void;
    await layoutIdle();
    layoutGate = new Promise((r) => (open = r));
    try {
      const publish = call(c, 'publish', { changeset_id: d.changeset_id });
      await new Promise((r) => setTimeout(r, 200));
      await api('settings', { service_id: 88, domain: 'main.example', approve_every_publish: true });
      open();
      expect((await publish).data).toMatchObject({ needs_approval: true, reasons: ['always'] });
      expect(siteFs.files.has('nota.html')).toBe(false);
    } finally {
      open();
      layoutGate = undefined;
      await api('settings', { service_id: 88, domain: 'main.example', approve_every_publish: false });
      await c.close();
    }
  });

  it.each([
    ['suspended', () => sendEvent(88, 'suspend'), () => sendEvent(88, 'unsuspend'), 'pausada'],
    ['taken out of the connection', () => pool.query('DELETE FROM grant_sites WHERE site_id = $1', [mainId]), () => pool.query('INSERT INTO grant_sites (grant_id, site_id) SELECT unnest($1::uuid[]), $2', [mainGrants, mainId]), 'ya no incluye este sitio'],
  ])('publish and undo stop when the site is %s while they wait, and work again afterwards', async (_what, change, back, message) => {
    const c = await mcpClient(token);
    const { data: first } = await call(c, 'start_changeset', { site: 'main.example' });
    await call(c, 'write_files', { changeset_id: first.changeset_id, files: [{ path: 'pausa.html', content: 'v1' }] });
    await call(c, 'preview_changeset', { changeset_id: first.changeset_id });
    const live = await call(c, 'publish', { changeset_id: first.changeset_id });
    const { data: d } = await call(c, 'start_changeset', { site: 'main.example' });
    await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'pausa.html', content: 'v2' }] });
    await call(c, 'preview_changeset', { changeset_id: d.changeset_id });
    mainId = (await sitesRepo.byAccount(88))!.id;
    mainGrants = (await pool.query('SELECT grant_id FROM grant_sites WHERE site_id = $1', [mainId])).rows.map((r) => r.grant_id);
    const before = [...siteFs.files.keys()].sort();
    const waits = vi.spyOn(LayoutSync.prototype, 'fresh');
    let open!: () => void;
    await layoutIdle();
    layoutGate = new Promise((r) => (open = r));
    let changed = false;
    try {
      const publish = call(c, 'publish', { changeset_id: d.changeset_id });
      const undo = call(c, 'revert_release', { site: 'main.example', release: live.data.release });
      await vi.waitFor(() => expect(waits.mock.calls.filter(([, strict]) => strict)).toHaveLength(2), 4000); // both are past the first check
      changed = true;
      await change();
      open();
      for (const r of [await publish, await undo]) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain(message);
      }
      expect(siteFs.text('pausa.html')).toBe('v1');
      expect([...siteFs.files.keys()].sort()).toEqual(before); // no temporary files left
      await back();
      changed = false;
      expect((await call(c, 'publish', { changeset_id: d.changeset_id })).isError).toBe(false); // the draft was kept
      expect(siteFs.text('pausa.html')).toBe('v2');
    } finally {
      open();
      layoutGate = undefined;
      waits.mockRestore();
      if (changed) await back();
      await c.close();
    }
  });

  it('removing access for one site keeps the connection for the others', async () => {
    const page = await api('site', { service_id: 88, domain: 'beta.example' });
    expect(page.body.site).toMatchObject({ domain: 'beta.example', kind: 'secondary' });
    const conn = page.body.connections[0];
    expect(conn.other_sites).toEqual(['dev.main.example', 'main.example']);

    expect((await api('revoke', { service_id: 88, domain: 'beta.example', grant_id: conn.id })).body.revoked).toBe(1);
    const c = await mcpClient(token);
    expect((await call(c, 'list_sites')).data.sites.map((x: Structured) => x.domain)).toEqual(['dev.main.example', 'main.example']);
    expect((await call(c, 'get_site_info', { site: 'beta.example' })).isError).toBe(true);
    await c.close();

    expect((await api('settings', { service_id: 88, domain: 'dev.main.example', approve_every_publish: true })).body.approve_every_publish).toBe(true);
    expect((await sitesRepo.byAccount(88, 'dev.main.example'))!.approveEveryPublish).toBe(true);
    expect((await sitesRepo.byAccount(88))!.approveEveryPublish).toBe(false);
  });

  it('lifecycle events apply to every site of the service; ownership change ends the connection', async () => {
    await sendEvent(88, 'suspend');
    expect((await sitesRepo.byService(88)).every((x) => x.status === 'frozen')).toBe(true);
    const c = await mcpClient(token);
    expect((await call(c, 'list_sites')).data.sites.every((x: Structured) => x.status === 'paused')).toBe(true);
    expect((await call(c, 'get_site_info', { site: 'main.example' })).text).toContain('pausada');
    await c.close();
    await sendEvent(88, 'unsuspend');
    expect((await sitesRepo.byService(88)).every((x) => x.status === 'active')).toBe(true);

    await sendEvent(88, 'revoke');
    expect((await siteInfo(token)).status).toBe(401);
  });

  it('a connection mixing two hosting services loses only the transferred one', async () => {
    const r = await connectWith(multi([{ ...MAIN }, { account_id: 15, domain: 'uat.example', kind: 'main', protected_dirs: [] }]));
    expect(r.error).toBeNull();
    await sendEvent(88, 'revoke');
    const c = await mcpClient(r.token!);
    expect((await call(c, 'list_sites')).data.sites.map((x: Structured) => x.domain)).toEqual(['uat.example']);
    await c.close();
  });

  it('refuses the whole connection when a chosen site is not set up', async () => {
    const r = await connectWith(multi([{ ...MAIN }, { account_id: 88, domain: 'nuevo2.example', kind: 'secondary', protected_dirs: [] }]));
    expect(r.error).toMatch(NOT_ENABLED);
  });
});

describe('ChatGPT directory readiness', () => {
  it('add_attachments declares OpenAI file params with the exact schema the review scan expects', async () => {
    const c = await mcpClient(await connect('publish'));
    const { tools } = await c.listTools();
    const t = tools.find((x) => x.name === 'add_attachments')!;
    expect(t._meta).toMatchObject({ 'openai/fileParams': ['files'] });
    const file = (t.inputSchema.properties as any).files.items;
    expect(Object.keys(file.properties).sort()).toEqual(['download_url', 'file_id', 'file_name', 'mime_type']);
    expect([...file.required].sort()).toEqual(['download_url', 'file_id']);
    for (const x of tools) expect(x.annotations, x.name).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean), openWorldHint: expect.any(Boolean) });
    await c.close();
  });

  it('adds attached photos to the draft; refuses a mismatch; requires one path per file', async () => {
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const photo = { download_url: 'https://files.oaiusercontent.example/foto.png', file_id: 'file_1', mime_type: 'image/png', file_name: 'IMG_0001.png' };
    const ok = await call(c, 'add_attachments', { changeset_id: draft.changeset_id, files: [photo], paths: ['img/equipo.png'] });
    expect(ok.isError).toBe(false);
    expect(ok.data.added).toEqual([{ path: 'img/equipo.png', size: 11 }]);
    const html = { download_url: 'https://files.oaiusercontent.example/page', file_id: 'file_2' };
    const bad = await call(c, 'add_attachments', { changeset_id: draft.changeset_id, files: [html], paths: ['img/x.png'] });
    expect(bad.isError).toBe(true);
    const mismatch = await call(c, 'add_attachments', { changeset_id: draft.changeset_id, files: [photo, photo], paths: ['img/a.png'] });
    expect(mismatch.isError).toBe(true);
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    await c.close();
  });

  it('tool output carries no internal ids', async () => {
    const c = await mcpClient(await connect('publish'));
    expect((await call(c, 'list_sites')).data.sites[0]).toEqual({ domain: 'uat.example', type: 'main', permission: 'publish', status: 'active' });
    const log = await call(c, 'get_activity_log', { limit: 50 });
    const text = JSON.stringify(log.data);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/); // no UUIDs
    expect(text).not.toContain('changeset_id');
    await c.close();
  });

  it('serves the OpenAI domain verification token as plain text', async () => {
    const res = await get('/.well-known/openai-apps-challenge');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toBe('test-challenge-token');
  });
});

describe('edit_file removals', () => {
  it('removes text with an empty or omitted replacement', async () => {
    siteFs.put('quitar.html', '<h1>Hola</h1><h2>hello leister hello helbertson</h2><p>fin</p>');
    const c = await mcpClient(await connect('publish'));
    const { data: draft } = await call(c, 'start_changeset');
    const empty = await call(c, 'edit_file', { changeset_id: draft.changeset_id, path: 'quitar.html', edits: [{ old_text: '<h2>hello leister hello helbertson</h2>', new_text: '' }] });
    expect(empty.isError).toBe(false);
    expect((await call(c, 'read_file', { path: 'quitar.html', changeset_id: draft.changeset_id })).data.text).toBe('<h1>Hola</h1><p>fin</p>');
    const omitted = await call(c, 'edit_file', { changeset_id: draft.changeset_id, path: 'quitar.html', edits: [{ old_text: '<p>fin</p>' }] });
    expect(omitted.isError).toBe(false);
    expect((await call(c, 'read_file', { path: 'quitar.html', changeset_id: draft.changeset_id })).data.text).toBe('<h1>Hola</h1>');
    // The tool-call log line sees each call's outcome.
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => logs.push(m);
    try {
      await call(c, 'edit_file', { changeset_id: draft.changeset_id, path: 'quitar.html', edits: [{ old_text: 'no existe' }] });
      await call(c, 'list_sites');
    } finally {
      console.log = orig;
    }
    const lines = logs.filter((l) => l.includes('"tool_call"')).map((l) => JSON.parse(l));
    expect(lines).toEqual([
      expect.objectContaining({ tool: 'edit_file', ok: false, error: expect.stringContaining('0') }),
      expect.objectContaining({ tool: 'list_sites', ok: true }),
    ]);
    expect(JSON.stringify(lines)).not.toContain('quitar.html');
    await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
    await c.close();
  });
});

describe('support correlation (#56)', () => {
  it('shows a ref in errors; logs carry only the ref, support records carry site/service/client/app', async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => logs.push(m);
    let failed: Awaited<ReturnType<typeof call>>;
    // The database's clock, not this machine's: the rows are stamped there, and a few milliseconds of difference hid them.
    const since: Date = (await pool.query('SELECT now() AS t')).rows[0].t;
    try {
      const c = await mcpClient(await connect('publish'));
      failed = await call(c, 'list_files', { path: 'no-existe-56' });
      await call(c, 'get_site_info');
      await c.close();
    } finally {
      console.log = orig;
    }
    const ref = /\(ref: ([A-Z2-9]{6})\)/.exec(failed.text)?.[1];
    expect(ref).toBeTruthy();
    expect(failed.text).toContain('Folder not found');

    // Request logs: the ref, the app name, and no ids or paths.
    const events = logs.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    expect(events.find((e) => e.event === 'mcp_initialize')).toMatchObject({ app: expect.any(String) });
    const calls = events.filter((e) => e.event === 'tool_call');
    expect(calls).toEqual([expect.objectContaining({ tool: 'list_files', ok: false, ref }), expect.objectContaining({ tool: 'get_site_info', ok: true })]);
    const text = JSON.stringify(events);
    for (const banned of ['no-existe-56', '"site"', '"service"', '"client"', '"sites"']) expect(text).not.toContain(banned);

    // Support records (written in the background): the link to site, service, client and app.
    type Row = { kind: string; ref: string | null; tool: string | null; ok: boolean | null; site_ids: string[]; service_id: number | null; client_id: string | null; app: string | null };
    let rows: Row[] = [];
    // Records are written after the response, and other test files write theirs too: wait for the three rows checked below, not for a count.
    const landed = (rs: Row[]) => rs.some((r) => r.kind === 'initialize') && rs.some((r) => r.ref === ref) && rs.some((r) => r.tool === 'get_site_info');
    for (let i = 0; i < 50 && !landed(rows); i++) {
      rows = (await pool.query<Row>('SELECT kind, ref, tool, ok, site_ids, service_id, client_id, app FROM support_events WHERE at >= $1 ORDER BY id', [since])).rows;
      if (!landed(rows)) await new Promise((r) => setTimeout(r, 20));
    }
    const init = rows.find((r) => r.kind === 'initialize');
    const bad = rows.find((r) => r.ref === ref);
    expect(init).toMatchObject({ app: expect.any(String), client_id: expect.any(String) });
    expect(init!.site_ids.length).toBe(1);
    expect(bad).toMatchObject({ kind: 'tool_call', tool: 'list_files', ok: false, site_ids: init!.site_ids, service_id: expect.any(Number), client_id: init!.client_id });
    expect(rows.find((r) => r.tool === 'get_site_info')).toMatchObject({ ok: true, ref: null, service_id: bad!.service_id });
  });
});

describe('2026-07-28 clients (ChatGPT: server/discover, no initialize)', () => {
  it('connect, call tools and get support records with the same token and grant', async () => {
    const token = await connect('publish');
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => logs.push(m);
    // The database's clock, not this machine's: the rows are stamped there, and a few milliseconds of difference hid them.
    const since: Date = (await pool.query('SELECT now() AS t')).rows[0].t;
    let failed = '';
    let info: Structured = {};
    let version: string | undefined;
    try {
      const c = new ClientV2({ name: 'openai-mcp', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
      await c.connect(new HttpV2(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      version = c.getNegotiatedProtocolVersion();
      info = (await c.callTool({ name: 'get_site_info', arguments: {} })).structuredContent as Structured;
      failed = ((await c.callTool({ name: 'list_files', arguments: { path: 'no-existe-2026' } })).content as { text: string }[])[0]!.text;
      await c.close();
    } finally {
      console.log = orig;
    }
    expect(version).toBe('2026-07-28');
    expect(info).toMatchObject({ domain: 'uat.example' });
    const ref = /\(ref: ([A-Z2-9]{6})\)/.exec(failed)?.[1];
    expect(ref).toBeTruthy();

    const events = logs.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    expect(events.find((e) => e.event === 'mcp_initialize')).toMatchObject({ app: 'openai-mcp', app_version: '1.0.0', via: 'server/discover' });
    expect(events.filter((e) => e.event === 'tool_call')).toEqual([expect.objectContaining({ tool: 'get_site_info', ok: true }), expect.objectContaining({ tool: 'list_files', ok: false, ref })]);

    type Row = { kind: string; ref: string | null; app: string | null; service_id: number | null; site_ids: string[] };
    let rows: Row[] = [];
    const landed = (rs: Row[]) => rs.some((r) => r.kind === 'initialize') && rs.some((r) => r.ref === ref);
    for (let i = 0; i < 50 && !landed(rows); i++) {
      rows = (await pool.query<Row>('SELECT kind, ref, app, service_id, site_ids FROM support_events WHERE at >= $1 ORDER BY id', [since])).rows;
      if (!landed(rows)) await new Promise((r) => setTimeout(r, 20));
    }
    expect(rows.find((r) => r.kind === 'initialize')).toMatchObject({ app: 'openai-mcp' });
    expect(rows.find((r) => r.ref === ref)).toMatchObject({ kind: 'tool_call', service_id: expect.any(Number), site_ids: [expect.any(String)] });
  });
});

describe('site guide (.htcrservers-guide.md)', () => {
  it('the assistant saves a rule to the guide and every later draft returns it', async () => {
    try {
      const c = await mcpClient(await connect('publish'));
      const before = await call(c, 'get_site_info');
      expect(before.data.site_guide).toMatchObject({ path: '.htcrservers-guide.md', text: null });
      expect(before.text).toContain('no guide yet');
      const d = await call(c, 'start_changeset');
      const w = await call(c, 'write_files', { changeset_id: d.data.changeset_id, files: [{ path: '.htcrservers-guide.md', content: '# Guía\n- Los eventos nuevos van arriba.' }] });
      expect(w.data.results[0]).toMatchObject({ ok: true });
      await call(c, 'preview_changeset', { changeset_id: d.data.changeset_id });
      await call(c, 'publish', { changeset_id: d.data.changeset_id });
      expect(siteFs.text('.htcrservers-guide.md')).toContain('eventos nuevos van arriba');

      const next = await call(c, 'start_changeset');
      expect(next.text).toContain('follow it for every change');
      expect(next.data.site_guide.text).toBe('# Guía\n- Los eventos nuevos van arriba.');
      expect(next.data.site_guide.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/); // MemorySiteFs gives MLSD-like ISO times
      const e = await call(c, 'edit_file', { changeset_id: next.data.changeset_id, path: '.htcrservers-guide.md', edits: [{ old_text: 'arriba.', new_text: 'arriba.\n- Tono cercano, de usted.' }] });
      expect(e.text).toContain('1 cambio');
      expect((await call(c, 'read_file', { path: '.htcrservers-guide.md', changeset_id: next.data.changeset_id })).data.text).toContain('Tono cercano');
      const big = await call(c, 'write_files', { changeset_id: next.data.changeset_id, files: [{ path: '.htcrservers-guide.md', content: 'a'.repeat(17_000) }] });
      expect(JSON.stringify(big.data)).toContain('16 KB');
      const other = await call(c, 'write_files', { changeset_id: next.data.changeset_id, files: [{ path: '.htaccess', content: 'x' }] });
      expect(JSON.stringify(other.data)).toContain('Hidden files');
      await call(c, 'discard_changeset', { changeset_id: next.data.changeset_id });
      expect((await call(c, 'get_site_info')).data.site_guide.text).toContain('eventos nuevos');
      await c.close();
    } finally {
      siteFs.files.delete('.htcrservers-guide.md');
    }
  });
});

describe('managed contact form', () => {
  it('get_site_info and start_changeset tell the AI how to call /contact.php when the form is installed', async () => {
    const marker = { tool: 'crservers-components', components: { contact_form: { version: '2.1.0', endpoint: '/contact.php' } } };
    await siteFs.write('.htcrservers-components.json', Buffer.from(JSON.stringify(marker)));
    await siteFs.write('contact.php', Buffer.from('<?php'));
    try {
      const c = await mcpClient(await connect('publish'));
      const info = await call(c, 'get_site_info');
      expect(info.text).toContain('contact form');
      expect(info.data.managed_components.contact_form).toMatchObject({ enabled: true, version: '2.1.0', endpoint: '/contact.php', method: 'POST' });
      const d = await call(c, 'start_changeset');
      expect(d.data.managed_components.contact_form.guidance).toContain('posts to /contact.php');
      const w = await call(c, 'write_files', { changeset_id: d.data.changeset_id, files: [{ path: 'contact.php', content: '<?php mail();' }] });
      expect(JSON.stringify(w.data)).toContain('installs and maintains');
      await call(c, 'discard_changeset', { changeset_id: d.data.changeset_id });
      await c.close();
    } finally {
      siteFs.files.delete('.htcrservers-components.json');
      siteFs.files.delete('contact.php');
    }
  });

  it('a site without the form gets no managed_components', async () => {
    const c = await mcpClient(await connect('publish'));
    expect((await call(c, 'get_site_info')).data).not.toHaveProperty('managed_components');
    await c.close();
  });
});

describe('sites published from GitHub (CR Servers Deploy marker)', () => {
  it('get_site_info, start_changeset and publish say the next deploy replaces changes made here', async () => {
    await siteFs.write('.htcrservers-deploy.json', Buffer.from(JSON.stringify({ tool: 'crservers-static-deploy', repository: 'acme/uat-site', commit: 'abcdef1234567890', deployed_at: '2026-10-16T18:00:00Z' })));
    try {
      const c = await mcpClient(await connect('publish'));
      const info = await call(c, 'get_site_info');
      expect(info.data.deployed_from_github).toMatchObject({ repository: 'acme/uat-site', repository_url: 'https://github.com/acme/uat-site', commit: 'abcdef123456' });
      expect(info.data.deployed_from_github.guidance).toContain('next deploy');
      expect(info.data.deployed_from_github).not.toHaveProperty('build');
      const d = await call(c, 'start_changeset');
      expect(d.text).toContain('https://github.com/acme/uat-site');
      expect(d.data.deployed_from_github.guidance).toContain('in the repository instead');
      await call(c, 'discard_changeset', { changeset_id: d.data.changeset_id });
      await c.close();
    } finally {
      siteFs.files.delete('.htcrservers-deploy.json');
    }
  });

  it('a Next.js export gets the compiled-site wording; a malformed marker is ignored', async () => {
    await siteFs.write('.htcrservers-deploy.json', Buffer.from(JSON.stringify({ tool: 'crservers-static-deploy', repository: 'acme/v0-site', ref: 'refs/heads/main', commit: 'abcdef1234567890' })));
    siteFs.put('_next/static/chunks/main-1a2b.js', 'x');
    try {
      const c = await mcpClient(await connect('publish'));
      const info = await call(c, 'get_site_info');
      expect(info.data.deployed_from_github).toMatchObject({ build: 'nextjs-export', deploy_branch: 'main' });
      expect(info.data.deployed_from_github.guidance).toContain('compiled Next.js static export');
      await siteFs.write('.htcrservers-deploy.json', Buffer.from('{"tool":"crservers-static-deploy","repository":"acme/v0-site"'));
      expect((await call(c, 'get_site_info')).data).not.toHaveProperty('deployed_from_github');
      await c.close();
    } finally {
      siteFs.files.delete('.htcrservers-deploy.json');
      siteFs.files.delete('_next/static/chunks/main-1a2b.js');
    }
  });

  it('a site without the marker gets no deploy guidance', async () => {
    const c = await mcpClient(await connect('publish'));
    expect((await call(c, 'get_site_info')).data).not.toHaveProperty('deployed_from_github');
    const d = await call(c, 'start_changeset');
    expect(d.text).not.toContain('GitHub');
    await call(c, 'discard_changeset', { changeset_id: d.data.changeset_id });
    await c.close();
  });
});

describe('backup files in the web root', () => {
  it('list_files flags backup-looking files with a suggestion', async () => {
    siteFs.put('index.html.bak-20260723', 'old');
    siteFs.put('index.html.orig', 'old');
    const c = await mcpClient(await connect('publish'));
    const r = await call(c, 'list_files', {});
    expect(r.data.note).toContain('index.html.bak-20260723');
    expect(r.data.note).toContain('index.html.orig');
    expect(r.data.note).not.toContain('robots');
    siteFs.files.delete('index.html.bak-20260723');
    siteFs.files.delete('index.html.orig');
    expect((await call(c, 'list_files', {})).data.note).toBeUndefined();
    await c.close();
  });
});

describe('files that may hold secrets', () => {
  it('read_file and edit_file never return the content of files that may hold secrets', async () => {
    siteFs.put('config.php', Buffer.from("<?php $db_pass = 'hunter2';"));
    try {
      const c = await mcpClient(await connect('publish'));
      const read = await call(c, 'read_file', { path: 'config.php' });
      expect(read.isError).toBe(false);
      expect(read.data).toMatchObject({ path: 'config.php', secret: true });
      expect(read.data.text).toBeUndefined();
      expect(JSON.stringify(read)).not.toContain('hunter2');
      const { data: draft } = await call(c, 'start_changeset', {});
      const edit = await call(c, 'edit_file', { changeset_id: draft.changeset_id, path: 'config.php', edits: [{ old_text: 'hunter2', new_text: 'x' }] });
      expect(edit.isError).toBe(true);
      expect(JSON.stringify(edit)).not.toContain('hunter2');
      await call(c, 'discard_changeset', { changeset_id: draft.changeset_id });
      await c.close();
    } finally {
      siteFs.files.delete('config.php');
    }
  });
});

describe('copy, search and replace across files', () => {
  const PAGES = ['casa-uno', 'casa-dos', 'casa-tres'];
  const page = (name: string) => `<html><title>${name}</title>\n<a class="btn-old" href="/">Inicio</a>\n<a class="btn-old" href="/contacto.html">Contacto</a>\n</html>`;
  const put = () => {
    for (const n of PAGES) siteFs.put(`proyectos/${n}.html`, page(n));
    siteFs.put('proyectos/estilos.css', '.btn-old{color:red}');
    siteFs.put('proyectos/foto.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]));
    siteFs.put('config.php', "<?php $pass = 'btn-old hunter2';");
    siteFs.put('secrets/notas.txt', 'btn-old');
    siteFs.put('proyectos/viejo.php', '<?php echo "btn-old";');
    siteFs.put('proyectos/latin1.html', Buffer.concat([Buffer.from('<p class="btn-old">Dise'), Buffer.from([0xf1]), Buffer.from('o</p>')]));
  };
  const clear = () => {
    for (const p of [...siteFs.files.keys()]) if (p.startsWith('proyectos/') || p === 'config.php' || p.startsWith('secrets/')) siteFs.files.delete(p);
  };

  it('search_files finds exact text with counts, excerpts, size and hash; never in files that may hold secrets', async () => {
    put();
    try {
      const c = await mcpClient(await connect('publish'));
      const all = await call(c, 'search_files', { query: 'btn-old' });
      expect(all.isError).toBe(false);
      expect(all.data.files.map((f: Structured) => [f.path, f.matches])).toEqual([
        ['proyectos/casa-dos.html', 2], ['proyectos/casa-tres.html', 2], ['proyectos/casa-uno.html', 2], ['proyectos/estilos.css', 1], ['proyectos/latin1.html', 1], ['proyectos/viejo.php', 1],
      ]);
      expect(all.data).toMatchObject({ files_with_matches: 6, total_matches: 9 });
      expect(JSON.stringify(all)).not.toContain('hunter2');
      const first = all.data.files[0];
      expect(first.excerpts[0]).toEqual({ line: 2, text: '<a class="btn-old" href="/">Inicio</a>' });
      // Same hash and size as read_file: a search doubles as a check of what changed.
      const read = await call(c, 'read_file', { path: first.path });
      expect(first).toMatchObject({ hash: read.data.hash, size: read.data.size });

      const css = await call(c, 'search_files', { query: 'BTN-OLD', case_sensitive: false, path: 'proyectos', extensions: ['.CSS'] });
      expect(css.data.files.map((f: Structured) => f.path)).toEqual(['proyectos/estilos.css']);
      expect((await call(c, 'search_files', { query: 'BTN-OLD' })).data.total_matches).toBe(0);
      expect((await call(c, 'search_files', { query: 'btn.old' })).data.total_matches).toBe(0); // not a pattern

      // A draft is searched as it would be published.
      const { data: d } = await call(c, 'start_changeset');
      await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'proyectos/nueva.html', content: 'btn-old' }] });
      await call(c, 'delete_files', { changeset_id: d.changeset_id, paths: ['proyectos/casa-uno.html'] });
      const inDraft = await call(c, 'search_files', { query: 'btn-old', path: 'proyectos', extensions: ['html'], changeset_id: d.changeset_id });
      expect(inDraft.data.files.map((f: Structured) => f.path)).toEqual(['proyectos/casa-dos.html', 'proyectos/casa-tres.html', 'proyectos/latin1.html', 'proyectos/nueva.html']);
      await call(c, 'discard_changeset', { changeset_id: d.changeset_id });
      await c.close();
    } finally {
      clear();
    }
  });

  it('replace_in_files changes every occurrence in a folder, in the draft only, and refuses a count it did not expect', async () => {
    put();
    try {
      const c = await mcpClient(await connect('publish'));
      const { data: d } = await call(c, 'start_changeset');
      const id = d.changeset_id;
      const wrong = await call(c, 'replace_in_files', { changeset_id: id, path: '', replacements: [{ old_text: 'btn-old', new_text: 'btn' }], expected_matches: 6 });
      expect(wrong.isError).toBe(true);
      expect(wrong.data).toMatchObject({ total_replacements: 7 });
      expect((await call(c, 'preview_changeset', { changeset_id: id })).data.modified).toEqual([]);

      const both = await call(c, 'replace_in_files', { changeset_id: id, path: '', paths: ['index.html'], replacements: [{ old_text: 'a', new_text: 'b' }] });
      expect(both.isError).toBe(true);

      const same = await call(c, 'replace_in_files', { changeset_id: id, path: '', replacements: [{ old_text: 'btn-old', new_text: 'btn-old' }] });
      expect(same.isError).toBe(true);

      const r = await call(c, 'replace_in_files', {
        changeset_id: id, path: 'proyectos', extensions: ['html'], expected_matches: 9,
        replacements: [{ old_text: 'class="btn-old"', new_text: 'class="btn"' }, { old_text: '<title>', new_text: '<title>Proyecto: ' }],
      });
      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ files_changed: 3, total_replacements: 9, per_replacement: [{ count: 6 }, { count: 3 }] });
      expect(r.data.files.map((f: Structured) => [f.path, f.replacements])).toEqual([['proyectos/casa-dos.html', 3], ['proyectos/casa-tres.html', 3], ['proyectos/casa-uno.html', 3]]);
      // Live files are untouched; the draft holds the result.
      expect(siteFs.text('proyectos/casa-uno.html')).toContain('btn-old');
      const read = await call(c, 'read_file', { path: 'proyectos/casa-uno.html', changeset_id: id });
      expect(read.data.text).toBe(page('casa-uno').replaceAll('class="btn-old"', 'class="btn"').replace('<title>', '<title>Proyecto: '));
      expect(read.data.hash).toBe(r.data.files[2].hash);
      expect(siteFs.text('proyectos/estilos.css')).toBe('.btn-old{color:red}');
      // A page in another encoding is left alone (rewriting it would damage its accents) and said so;
      // server code in the folder is not part of the replace and not listed.
      expect(r.data.skipped).toEqual([{ path: 'proyectos/latin1.html', reason: 'not UTF-8 text' }]);
      expect(r.data.skipped_total).toBe(1);
      expect((await call(c, 'read_file', { path: 'proyectos/viejo.php', changeset_id: id })).data.text).toContain('btn-old');

      // Two replaces at the same time on the same files: each works on what the other left, none is lost.
      const [p1, p2] = await Promise.all([
        call(c, 'replace_in_files', { changeset_id: id, path: 'proyectos', extensions: ['html'], replacements: [{ old_text: 'Inicio', new_text: 'Portada' }] }),
        call(c, 'replace_in_files', { changeset_id: id, path: 'proyectos', extensions: ['html'], replacements: [{ old_text: '/contacto.html', new_text: '/escribanos.html' }] }),
      ]);
      expect([p1.isError, p2.isError]).toEqual([false, false]);
      const merged = (await call(c, 'read_file', { path: 'proyectos/casa-dos.html', changeset_id: id })).data.text;
      expect(merged).toContain('Portada');
      expect(merged).toContain('/escribanos.html');

      // Named files: a secret or binary one is skipped and said so; a missing one stops the call.
      const named = await call(c, 'replace_in_files', { changeset_id: id, paths: ['proyectos/estilos.css', 'config.php', 'proyectos/foto.png'], replacements: [{ old_text: 'btn-old', new_text: 'btn' }] });
      expect(named.isError).toBe(false);
      expect(named.data.files.map((f: Structured) => f.path)).toEqual(['proyectos/estilos.css']);
      expect(named.data.skipped.map((x: Structured) => x.path)).toEqual(['config.php', 'proyectos/foto.png']);
      expect(JSON.stringify(named)).not.toContain('hunter2');
      const missing = await call(c, 'replace_in_files', { changeset_id: id, paths: ['proyectos/estilos.css', 'no-existe.html'], replacements: [{ old_text: 'btn', new_text: 'x' }] });
      expect(missing.isError).toBe(true);
      expect(missing.data.paths).toEqual(['no-existe.html']);

      // A replacement that would blow a file up is refused before it is built.
      const huge = await call(c, 'replace_in_files', { changeset_id: id, paths: ['proyectos/casa-dos.html'], replacements: [{ old_text: 'a', new_text: 'x'.repeat(100_000) }, { old_text: 'x', new_text: 'xx' }] });
      expect(huge.isError).toBe(true);
      expect(huge.text).toContain('1 MB');
      const hugeCopy = await call(c, 'copy_files', { changeset_id: id, copies: [{ from: 'proyectos/casa-dos.html', to: 'proyectos/enorme.html', replacements: [{ old_text: 'a', new_text: 'x'.repeat(100_000) }, { old_text: 'x', new_text: 'xx' }] }] });
      expect(hugeCopy.isError).toBe(true);
      expect(hugeCopy.data.results[0].error).toContain('1 MB');

      const none = await call(c, 'replace_in_files', { changeset_id: id, path: '', replacements: [{ old_text: 'no-such-text-anywhere', new_text: 'x' }] });
      expect(none.isError).toBe(false);
      expect(none.data).toMatchObject({ files_changed: 0, total_replacements: 0 });

      const pv = await call(c, 'preview_changeset', { changeset_id: id });
      expect(pv.data.modified).toEqual(['proyectos/casa-dos.html', 'proyectos/casa-tres.html', 'proyectos/casa-uno.html', 'proyectos/estilos.css']);
      expect(pv.data.changed_by).toEqual({ ChatGPT: 4 });
      await call(c, 'discard_changeset', { changeset_id: id });
      await c.close();
    } finally {
      clear();
    }
  });

  it('copy_files copies pages inside the draft, with replacements on the copy, and never over an existing file unasked', async () => {
    put();
    try {
      const c = await mcpClient(await connect('publish'));
      const { data: d } = await call(c, 'start_changeset');
      const id = d.changeset_id;
      await call(c, 'edit_file', { changeset_id: id, path: 'proyectos/casa-uno.html', edits: [{ old_text: 'Contacto', new_text: 'Escribanos' }] });
      const r = await call(c, 'copy_files', {
        changeset_id: id,
        copies: [
          { from: 'proyectos/casa-uno.html', to: 'proyectos/casa-cuatro.html', replacements: [{ old_text: 'casa-uno', new_text: 'casa-cuatro' }, { old_text: 'btn-old', new_text: 'btn' }] },
          { from: 'proyectos/foto.png', to: 'proyectos/foto-copia.png' },
          { from: 'proyectos/casa-dos.html', to: 'proyectos/casa-tres.html' },
          { from: 'proyectos/casa-dos.html', to: 'proyectos/casa-cinco.html', replacements: [{ old_text: 'no-such-text', new_text: 'x' }] },
          { from: 'config.php', to: 'copia.txt' },
          { from: 'proyectos/casa-dos.html', to: 'proyectos/shell.php' },
          { from: 'no-existe.html', to: 'x.html' },
          { from: 'proyectos/latin1.html', to: 'proyectos/latin1-b.html', replacements: [{ old_text: 'btn-old', new_text: 'btn' }] },
          { from: 'proyectos/latin1.html', to: 'proyectos/latin1-c.html' },
        ],
      });
      expect(r.isError).toBe(false);
      expect(r.data.results.map((x: Structured) => x.ok)).toEqual([true, true, false, false, false, false, false, false, true]);
      expect(r.data.results[7].error).toContain('UTF-8');
      expect(r.data.results[0]).toMatchObject({ replacements: [1, 2], size: expect.any(Number), hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(r.data.results[2].error).toContain('already exists');
      expect(r.data.results[3].error).toContain('Replacement 1');
      expect(JSON.stringify(r)).not.toContain('hunter2');
      // The copy comes from the draft version of the source.
      const copy = await call(c, 'read_file', { path: 'proyectos/casa-cuatro.html', changeset_id: id });
      expect(copy.data.text).toBe(page('casa-cuatro').replaceAll('btn-old', 'btn').replace('Contacto', 'Escribanos'));
      expect((await call(c, 'read_file', { path: 'proyectos/foto-copia.png', changeset_id: id })).data).toMatchObject({ binary: true, size: 10 });

      // A copy never replaces a file, also when an older client still sends overwrite: true.
      const over = await call(c, 'copy_files', { changeset_id: id, overwrite: true, copies: [{ from: 'proyectos/casa-dos.html', to: 'proyectos/casa-tres.html' }] });
      expect(over.isError).toBe(true);
      expect(over.data.results[0]).toMatchObject({ ok: false, error: expect.stringContaining('already exists') });
      // Deleting a live page in the draft doesn't open its path to a copy: that would replace it at publish.
      await call(c, 'delete_files', { changeset_id: id, paths: ['proyectos/estilos.css'] });
      const onto = await call(c, 'copy_files', { changeset_id: id, copies: [{ from: 'proyectos/casa-dos.html', to: './proyectos//estilos.css' }] });
      expect(onto.isError).toBe(true);
      expect(onto.data.results[0].error).toContain('the draft deletes');
      // Nor to a folder's name, nor to the home page (the first home page of a new account removes its placeholder files).
      const odd = await call(c, 'copy_files', { changeset_id: id, copies: [{ from: 'proyectos/casa-dos.html', to: 'proyectos' }, { from: 'proyectos/casa-dos.html', to: 'index.htm' }] });
      expect(odd.isError).toBe(true);
      expect(odd.data.results[0].error).toMatch(/folder already exists|not allowed/);
      expect(odd.data.results[1].error).toContain('home page');
      const none = await call(c, 'copy_files', { changeset_id: id, copies: [{ from: 'index.html', to: 'index.html' }] });
      expect(none.isError).toBe(true);

      const pv = await call(c, 'preview_changeset', { changeset_id: id });
      expect(pv.data.added).toEqual(['proyectos/casa-cuatro.html', 'proyectos/foto-copia.png', 'proyectos/latin1-c.html']);
      expect(pv.data.modified).toEqual(['proyectos/casa-uno.html']);
      expect(pv.data.deleted).toEqual(['proyectos/estilos.css']);
      expect(siteFs.files.has('proyectos/casa-cuatro.html')).toBe(false);
      await call(c, 'discard_changeset', { changeset_id: id });
      await c.close();
    } finally {
      clear();
    }
  });

  it('other sites\' folders are never searched, replaced in or copied', async () => {
    const setup = sealSetup({ ftp_host: 'iwx41.crservers.com', ftp_user: 'crsconnect@bosque.example', ftp_password: randomBytes(24).toString('base64url') });
    const r = await connectWith({ client_id: 41, account_id: 89, domain: 'bosque.example', server_id: '6', scope: 'publish', sites: [{ account_id: 89, domain: 'bosque.example', kind: 'main', protected_dirs: ['tienda'], site_setup: setup }] });
    siteFs.put('tienda/index.html', 'btn-old');
    siteFs.put('tiendas.html', 'btn-old');
    try {
      const c = await mcpClient(r.token!);
      const found = await call(c, 'search_files', { query: 'btn-old' });
      expect(found.data.files.map((f: Structured) => f.path)).toEqual(['tiendas.html']);
      expect(found.data.other_site_folders).toEqual(['tienda']);
      const { data: d } = await call(c, 'start_changeset');
      const rep = await call(c, 'replace_in_files', { changeset_id: d.changeset_id, path: '', replacements: [{ old_text: 'btn-old', new_text: 'btn' }] });
      expect(rep.data.files.map((f: Structured) => f.path)).toEqual(['tiendas.html']);
      for (const [tool, args] of [
        ['replace_in_files', { paths: ['tienda/index.html'], replacements: [{ old_text: 'btn-old', new_text: 'btn' }] }],
        ['copy_files', { copies: [{ from: 'tiendas.html', to: 'tienda/copia.html' }] }],
        ['copy_files', { copies: [{ from: 'tienda/index.html', to: 'copia.html' }] }],
      ] as const) {
        const x = await call(c, tool, { changeset_id: d.changeset_id, ...args });
        expect(x.isError, tool).toBe(true);
        expect(x.text, tool).toContain('tienda/');
      }
      await call(c, 'discard_changeset', { changeset_id: d.changeset_id });
      await c.close();
    } finally {
      siteFs.files.delete('tienda/index.html');
      siteFs.files.delete('tiendas.html');
    }
  });
});

describe('contact_support', () => {
  it('stores the message with the site, the app and the last failed call, and opens a ticket in the client area', async () => {
    const c = await mcpClient(await connect('publish'));
    const failed = await call(c, 'list_files', { path: 'no-existe-feedback' });
    const ref = /\(ref: ([A-Z2-9]{6})\)/.exec(failed.text)![1];
    // The support record of the failed call is written after its response.
    for (let i = 0; i < 50 && !(await pool.query('SELECT 1 FROM support_events WHERE ref = $1', [ref])).rowCount; i++) await new Promise((r) => setTimeout(r, 20));
    const { data: d } = await call(c, 'start_changeset');
    await call(c, 'write_files', { changeset_id: d.changeset_id, files: [{ path: 'fb.html', content: 'x' }] });
    const before = tickets.length;
    const message = 'Al listar la carpeta de proyectos el asistente recibió un error.';
    const r = await call(c, 'contact_support', { kind: 'bug', message, changeset_id: d.changeset_id });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ sent: true, reference: expect.stringMatching(/^[A-Z2-9]{6}$/), ticket: String(900 + before + 1), site: 'uat.example', kind: 'bug', about: 'ai_connect' });
    expect(r.text).toContain(r.data.reference);
    expect(JSON.stringify(r)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    expect(tickets.at(-1)).toEqual({ serviceId: 15, domain: 'uat.example', kind: 'bug', about: 'ai_connect', message, reference: r.data.reference, app: 'ChatGPT', lastFailedRef: ref, draft: { added: 1, modified: 0, deleted: 0 } });
    const row = (await pool.query('SELECT kind, message, domain, service_id, app, last_failed_ref, ticket, delivered_at FROM feedback WHERE ref = $1', [r.data.reference])).rows[0];
    expect(row).toMatchObject({ kind: 'bug', message, domain: 'uat.example', service_id: 15, app: 'ChatGPT', last_failed_ref: ref, ticket: r.data.ticket });
    expect(row.delivered_at).toBeTruthy();

    // Not only about AI Connect: a billing question goes out as such, for the client area to route.
    const billing = await call(c, 'contact_support', { kind: 'question', about: 'billing', message: '¿Puedo pagar mi factura de noviembre por transferencia?' });
    expect(billing.isError).toBe(false);
    expect(tickets.at(-1)).toMatchObject({ kind: 'question', about: 'billing', lastFailedRef: ref });
    expect((await pool.query('SELECT kind, about FROM feedback WHERE ref = $1', [billing.data.reference])).rows[0]).toEqual({ kind: 'question', about: 'billing' });
    expect((await call(c, 'contact_support', { kind: 'question', about: 'ventas', message: 'Un mensaje suficientemente largo.' })).isError).toBe(true);

    // A draft that is gone doesn't block feedback; too short a message or an unknown kind is refused.
    await call(c, 'discard_changeset', { changeset_id: d.changeset_id });
    expect((await call(c, 'contact_support', { kind: 'idea', message: 'Sería útil poder mover archivos.', changeset_id: d.changeset_id })).isError).toBe(false);
    expect(tickets.at(-1)!.draft).toBeUndefined();
    expect((await call(c, 'contact_support', { kind: 'idea', message: 'corto' })).isError).toBe(true);
    expect((await call(c, 'contact_support', { kind: 'queja', message: 'Un mensaje suficientemente largo.' })).isError).toBe(true);
    expect((await call(c, 'contact_support', { kind: 'idea', message: 'Un mensaje con un car\u0000cter nulo.' })).isError).toBe(true);
    await c.close();
  });

  it('keeps the message when the client area is down and opens the ticket later; limits messages per connection', async () => {
    const c = await mcpClient(await connect('publish'));
    ticketsDown = true;
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => warned.push(m);
    let r: Awaited<ReturnType<typeof call>>;
    try {
      r = await call(c, 'contact_support', { kind: 'problem', message: 'No pude subir las fotos desde el teléfono.' });
    } finally {
      console.warn = warn;
      ticketsDown = false;
    }
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ sent: true, reference: expect.any(String) });
    expect(r.data.ticket).toBeUndefined();
    // Not delivered yet: the answer says so instead of promising a reply.
    expect(r.text).toContain('could not be opened in the user\'s account yet');
    // The log names the reference and the reason, never the text.
    expect(warned.join('\n')).toContain(r.data.reference);
    expect(warned.join('\n')).not.toContain('teléfono');
    const before = tickets.length;
    // The delivery that just failed owns the row for a few minutes: a retry job running now leaves it alone.
    expect(await feedbackService.retryUndelivered()).toBe(0);
    await pool.query('UPDATE feedback SET next_attempt_at = now() WHERE ref = $1', [r.data.reference]);
    // Two retry jobs at once (two replicas): the row is claimed by one.
    expect((await Promise.all([feedbackService.retryUndelivered(), feedbackService.retryUndelivered()])).sort()).toEqual([0, 1]);
    expect(tickets.at(-1)).toMatchObject({ reference: r.data.reference, kind: 'problem' });
    expect(tickets.length).toBe(before + 1);
    expect(await feedbackService.retryUndelivered()).toBe(0);

    // A message never delivered within the retry window is named once in the log, then left alone.
    await pool.query(`INSERT INTO feedback (ref, kind, message, site_id, service_id, domain, client_id, at) VALUES ('OLDONE', 'bug', 'viejo', gen_random_uuid(), 15, 'uat.example', 'c', now() - interval '4 days')`);
    const errors: string[] = [];
    const origError = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      expect(await feedbackService.retryUndelivered()).toBe(0);
      expect(await feedbackService.retryUndelivered()).toBe(0);
    } finally {
      console.error = origError;
    }
    expect(errors.filter((e) => e.includes('feedback_undelivered_gave_up'))).toHaveLength(1);
    expect(errors.join()).toContain('OLDONE');
    expect(errors.join()).not.toContain('viejo');
    // The rest of the day's allowance and three more, all at once: exactly the allowance gets through.
    const burst = await Promise.all(Array.from({ length: FEEDBACK_PER_DAY + 2 }, (_, i) => call(c, 'contact_support', { kind: 'idea', message: `Idea número ${i} para el conector.` })));
    expect(burst.filter((x) => !x.isError).length).toBe(FEEDBACK_PER_DAY - 1);
    const over = await call(c, 'contact_support', { kind: 'idea', message: 'Una idea más de la cuenta.' });
    expect(over.isError).toBe(true);
    expect(over.text).toContain('crservers.com');
    // Another connection has its own allowance.
    const c2 = await mcpClient(await connect('publish'));
    expect((await call(c2, 'contact_support', { kind: 'idea', message: 'Desde otra conexión sí pasa.' })).isError).toBe(false);
    await c.close();
    await c2.close();
  });
});
