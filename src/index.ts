import { PgClientsStore } from './auth/clients.js';
import { ClientAreaClient } from './auth/clientarea.js';
import { LayoutSync } from './auth/layout.js';
import { ConnectorOAuthProvider } from './auth/provider.js';
import { loadConfig } from './config.js';
import { fromB64url } from './crypto.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { scheduleCleanup } from './db/cleanup.js';
import { SupportLog } from './db/support.js';
import { DeployCore } from './deploy/core.js';
import { FtpSiteFs } from './deploy/ftpfs.js';
import { AuditLog, PgBlobStore, PgDraftStore, PgReleaseStore } from './deploy/pgstores.js';
import { createApp } from './http.js';
import { PreviewService } from './preview/preview.js';
import { ApprovalService } from './approvals/approvals.js';
import { UploadService } from './upload/upload.js';
import { FeedbackService, scheduleFeedbackRetry } from './feedback/feedback.js';
import { SiteRepo } from './sites.js';
import { createStarter, draftsOffReason, helpersOffReason } from './starter/setup.js';
import { PgStarterStore } from './starter/site.js';

const cfg = loadConfig();
const pool = createPool({ connectionString: cfg.DATABASE_URL, max: 10 });
const applied = await migrate(pool);
if (applied.length) console.log(`migrations applied: ${applied.join(', ')}`);
const stopCleanup = scheduleCleanup(pool);

const sites = new SiteRepo(pool, fromB64url(cfg.ENCRYPTION_KEY));
const clients = new PgClientsStore(pool, cfg.redirectAllowlist);
const clientArea = new ClientAreaClient(cfg.CLIENT_AREA_URL, cfg.CLIENT_AREA_API_ID, cfg.CLIENT_AREA_API_KEY);
const support = new SupportLog(pool);
const provider = new ConnectorOAuthProvider({
  pool,
  clients,
  sites,
  clientArea,
  issuer: cfg.PUBLIC_URL,
  mcpUrl: cfg.mcpUrl,
  clientAreaUrl: cfg.CLIENT_AREA_URL,
  reqKey: fromB64url(cfg.REQ_KEY),
  support,
});

const core = new DeployCore({ drafts: new PgDraftStore(pool), releases: new PgReleaseStore(pool), blobs: new PgBlobStore(pool) });
const preview = new PreviewService(pool, sites, cfg.PUBLIC_URL, undefined, cfg.CLIENT_AREA_URL);
const audit = new AuditLog(pool);
const openFs = async (siteId: string) => {
  const from = performance.now();
  const ftp = await sites.ftpConfig(siteId);
  return new FtpSiteFs(cfg.FTP_TIMING ? { ...ftp, timing: { configMs: performance.now() - from } } : ftp);
};
const appName = (id: string) => clients.displayName(id);
const layout = new LayoutSync(sites, clientArea);
const approvals = new ApprovalService({
  pool, sites, core, audit, openFs, preview, clientArea, appName, layout,
  clientAreaUrl: cfg.CLIENT_AREA_URL, reqKey: fromB64url(cfg.REQ_KEY), publicUrl: cfg.PUBLIC_URL,
});
const clientApi = { pool, sites, audit, appName, reqKey: fromB64url(cfg.REQ_KEY), removeSite: (grantId: string, siteId: string) => provider.removeSite(grantId, siteId) };
const uploads = new UploadService({ pool, sites, core, openFs, publicUrl: cfg.PUBLIC_URL, feedbackUrl: `${cfg.CLIENT_AREA_URL}/tickets/new/` });
const feedback = new FeedbackService(pool, clientArea);
const stopFeedbackRetry = scheduleFeedbackRetry(feedback);
const mcp = { core, sites, preview, approvals, uploads, audit, openFs, appName, layout, support, feedback };

// Starter sites must never keep AI Connect from starting: a broken bundle turns only the starter endpoint off.
const starter = await createStarter({ cfg, pool, core, support, audit, formLink: (siteId, draftId, lang) => preview.createFormLink(siteId, draftId, lang) }).catch((e: Error) => {
  console.error(JSON.stringify({ t: new Date().toISOString(), event: 'starter_disabled', error: e.message.slice(0, 200) }));
  return null;
});
if (starter) console.log(`starter sites: templates ${starter.renderer.pinned} (${starter.renderer.available().join(', ')}); AI drafts ${draftsOffReason(cfg) === null ? `on (${cfg.STARTER_AI_PROVIDER} ${cfg.STARTER_AI_MODEL})` : `off (${draftsOffReason(cfg)})`}; chat helpers ${helpersOffReason(cfg) === null ? 'on' : `off (${helpersOffReason(cfg)})`}; website form drafts ${starter.form ? `on (${cfg.STARTER_DRAFT_CHANGES} changes included)` : 'off'}`);
const starterStore = new PgStarterStore(pool);
const app = createApp({
  provider, issuer: cfg.PUBLIC_URL, mcpUrl: cfg.mcpUrl, mcp, preview, approvals, uploads, clientApi, openaiAppsChallenge: cfg.OPENAI_APPS_CHALLENGE,
  events: { pool, sites, reqKey: fromB64url(cfg.REQ_KEY), forgetStarter: (id, opts) => (starter ? starter.service.forgetService(id, opts) : starterStore.forgetService(id, opts)) },
  ...(starter ? { starter: { pool, sites, reqKey: fromB64url(cfg.REQ_KEY), renderer: starter.renderer, service: starter.service, helpers: starter.helpers, ...(starter.form ? { form: starter.form } : {}), openFs, support } } : {}),
});
const server = app.listen(cfg.PORT, () => console.log(`crservers-connector listening on :${cfg.PORT} (${cfg.PUBLIC_URL})`));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stopCleanup();
    stopFeedbackRetry();
    server.close(() => void pool.end().then(() => process.exit(0)));
  });
}
