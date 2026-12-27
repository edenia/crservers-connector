/**
 * Staff tool for the paid setup ("Lo hacemos por usted"): the same AI draft and render as the client-area wizard,
 * from the intake facts (docs/ARCHITECTURE.md, "Starter sites"). Staff drafts are recorded with their own flag.
 *
 *   1. Draft and render into a folder to review (nothing is published):
 *        pnpm starter-site --account <service id> [--domain example.com] --facts facts.json --out ./site
 *      Writes the site files and starter-texts.json (the slot texts, per language) into --out.
 *   2. Edit starter-texts.json if needed, then publish (a release like any other; undo works):
 *        pnpm starter-site --account <service id> [--domain example.com] --facts facts.json --texts ./site/starter-texts.json --publish
 *   --plain skips the AI draft (plain substitution). In the cluster: kubectl exec -i deploy/connector -- node dist/cli/starter-site.js …
 *   (the root filesystem is read-only there: use --out /tmp/site).
 *
 * The publish is refused (not_placeholder) when the site has anything beyond the placeholder files and isn't
 * unchanged since its starter release: talk to the client first, never overwrite their work.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { fromB64url } from '../crypto.js';
import { migrate } from '../db/migrate.js';
import { DeployCore } from '../deploy/core.js';
import { FtpSiteFs } from '../deploy/ftpfs.js';
import { AuditLog, PgBlobStore, PgDraftStore, PgReleaseStore } from '../deploy/pgstores.js';
import { SiteRepo } from '../sites.js';
import { createStarter } from '../starter/setup.js';
import { checkFacts, reuseTexts, StarterError } from '../starter/site.js';
import type { GivenSlots } from '../starter/templates.js';

const { values } = parseArgs({
  options: {
    account: { type: 'string' },
    domain: { type: 'string' },
    facts: { type: 'string' },
    out: { type: 'string' },
    texts: { type: 'string' },
    publish: { type: 'boolean', default: false },
    plain: { type: 'boolean', default: false },
  },
});
const serviceId = Number(values.account);
if (!Number.isInteger(serviceId) || serviceId <= 0 || !values.facts || (!values.publish && !values.out)) {
  console.error('usage: starter-site --account <service id> [--domain <domain>] --facts <facts.json> (--out <dir> | [--texts <starter-texts.json>] --publish) [--plain]');
  process.exit(2);
}

const cfg = loadConfig();
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
try {
  await migrate(pool);
  const sites = new SiteRepo(pool, fromB64url(cfg.ENCRYPTION_KEY));
  const site = await sites.byAccount(serviceId, values.domain);
  if (!site) throw new StarterError('bad_facts', `No site registered for service ${serviceId}${values.domain ? ` and ${values.domain}` : ''}`);
  const core = new DeployCore({ drafts: new PgDraftStore(pool), releases: new PgReleaseStore(pool), blobs: new PgBlobStore(pool) });
  const { renderer, service, deps } = await createStarter({ cfg, pool, core, audit: new AuditLog(pool) });
  const facts = checkFacts(renderer, JSON.parse(readFileSync(resolve(values.facts), 'utf8')), site.domain);
  const tpl = renderer.loadTemplate(facts.template);

  let given: GivenSlots | undefined;
  if (values.texts) given = JSON.parse(readFileSync(resolve(values.texts), 'utf8')) as GivenSlots;
  else if (values.plain) given = {};

  if (!values.publish) {
    if (!given) {
      const res = await deps.drafter.draft({ serviceId, staff: true, tpl, facts });
      given = res.given;
      if (res.outcome === 'used') {
        const stored = await deps.ledger.get(serviceId, true);
        given = stored?.slots && stored.facts ? reuseTexts(renderer, tpl, stored.slots, stored.facts, facts) : {};
      }
      console.log(`draft: ${res.outcome}${res.rejected ? `, ${res.rejected} slot(s) rejected by the validator` : ''}${res.costUsd ? `, ${res.costUsd.toFixed(4)} USD` : ''}`);
    }
    const out = resolve(values.out!);
    for (const [p, data] of renderer.renderSite(facts, given)) {
      mkdirSync(dirname(join(out, p)), { recursive: true });
      writeFileSync(join(out, p), data);
    }
    writeFileSync(join(out, 'starter-texts.json'), JSON.stringify(given, null, 2) + '\n');
    console.log(`rendered ${facts.template} (${facts.languages.join(' + ')}) into ${out}; texts in ${join(out, 'starter-texts.json')} (not part of the site). Nothing was published.`);
  } else {
    const fs = new FtpSiteFs(await sites.ftpConfig(site.id));
    const r = await service.publish({ site, fs, facts, staff: true, ...(given ? { given } : {}) }).finally(() => fs.close().catch(() => undefined));
    console.log(`published release #${r.releaseNumber} (${r.mode}, texts: ${r.draft}, ${r.draftOutcome}) on ${r.url}`);
  }
} catch (e) {
  console.error(e instanceof StarterError ? `refused: ${e.code}: ${e.detail}` : `failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
