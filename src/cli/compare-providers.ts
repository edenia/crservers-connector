/**
 * Provider comparison for the starter-site AI draft (spec section 3): runs the same draft (prompt, schema,
 * sanitizer, validator) on the fictional sample orders in test/fixtures/starter/orders.json with each provider,
 * and writes the texts, rejections, tokens, cost and time for a reviewer to score (Spanish with usted, English,
 * staying within the facts, cost). Developer tool: no database, nothing published.
 *
 * Keys come from the password manager at run time and only through the environment, never as arguments:
 *   STARTER_COMPARE_ANTHROPIC_KEY="$(<password manager command>)" \
 *   STARTER_COMPARE_OPENAI_KEY="$(<password manager command>)" \
 *   pnpm starter:compare --anthropic-model <model> --anthropic-prices <in>,<out> \
 *     --openai-model <model> --openai-prices <in>,<out> [--out ./compare-out] [--only s01,s14]
 * A provider without its key is skipped. Prices are USD per million tokens (input,output) for the cost column.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MemoryDraftLedger } from '../starter/budget.js';
import { StarterDrafter } from '../starter/draft.js';
import { AnthropicDraftProvider, OpenAIDraftProvider, type DraftProvider } from '../starter/providers.js';
import { checkFacts } from '../starter/site.js';
import { loadRenderer, type Facts } from '../starter/templates.js';

const { values } = parseArgs({
  options: {
    'anthropic-model': { type: 'string' },
    'openai-model': { type: 'string' },
    'anthropic-prices': { type: 'string' },
    'openai-prices': { type: 'string' },
    orders: { type: 'string', default: 'test/fixtures/starter/orders.json' },
    out: { type: 'string', default: 'compare-out' },
    only: { type: 'string' },
  },
});

const prices = (s: string | undefined) => {
  const [i, o] = (s ?? '').split(',').map(Number);
  if (!Number.isFinite(i) || !Number.isFinite(o) || !i || !o) throw new Error('prices must be "<input>,<output>" in USD per million tokens');
  return { i: i!, o: o! };
};

const runs: { label: string; provider: DraftProvider; p: { i: number; o: number } }[] = [];
const aKey = process.env.STARTER_COMPARE_ANTHROPIC_KEY ?? '';
const oKey = process.env.STARTER_COMPARE_OPENAI_KEY ?? '';
if (aKey && !values['anthropic-model']) throw new Error('--anthropic-model is required with STARTER_COMPARE_ANTHROPIC_KEY');
if (aKey) runs.push({ label: `anthropic ${values['anthropic-model']}`, provider: new AnthropicDraftProvider(aKey, values['anthropic-model']!), p: prices(values['anthropic-prices']) });
if (oKey) {
  if (!values['openai-model']) throw new Error('--openai-model is required with STARTER_COMPARE_OPENAI_KEY');
  runs.push({ label: `openai ${values['openai-model']}`, provider: new OpenAIDraftProvider(oKey, values['openai-model']), p: prices(values['openai-prices']) });
}
if (!runs.length) {
  console.error('No provider key in the environment (STARTER_COMPARE_ANTHROPIC_KEY, STARTER_COMPARE_OPENAI_KEY): nothing to compare.');
  process.exit(2);
}

const r = await loadRenderer();
const only = values.only ? new Set(values.only.split(',')) : null;
const orders = (JSON.parse(readFileSync(resolve(values.orders!), 'utf8')) as { id: string; service_id: number; domain: string; facts: Facts }[]).filter((o) => !only || only.has(o.id));
const out = resolve(values.out!);
mkdirSync(out, { recursive: true });

const summary: string[] = ['| order | languages | provider | outcome | rejected | input tok | output tok | cost USD | seconds |', '|---|---|---|---|---|---|---|---|---|'];
const totals = new Map<string, { cost: number; n: number }>();
for (const o of orders) {
  const facts = checkFacts(r, o.facts, o.domain);
  const tpl = r.loadTemplate(facts.template);
  for (const run of runs) {
    const ledger = new MemoryDraftLedger();
    const d = new StarterDrafter({
      renderer: r, ledger, provider: run.provider,
      settings: { enabled: true, maxOutputTokens: 4000, maxUsdPerDraft: 100, monthlyUsd: 100_000, timeoutMs: 20000, priceInPerMTok: run.p.i, priceOutPerMTok: run.p.o },
    });
    const t0 = Date.now();
    const res = await d.draft({ serviceId: o.service_id, staff: false, tpl, facts });
    const secs = (Date.now() - t0) / 1000;
    const row = [...ledger.rows.values()][0]?.finish;
    summary.push(`| ${o.id} | ${facts.languages.join('+')} | ${run.label} | ${res.outcome} | ${res.rejected} | ${row?.inputTokens ?? 0} | ${row?.outputTokens ?? 0} | ${res.costUsd.toFixed(4)} | ${secs.toFixed(1)} |`);
    const t = totals.get(run.label) ?? { cost: 0, n: 0 };
    totals.set(run.label, { cost: t.cost + res.costUsd, n: t.n + 1 });
    const dir = join(out, o.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${run.provider.name}.json`), JSON.stringify({ provider: run.label, outcome: res.outcome, rejected: res.rejected, cost_usd: res.costUsd, seconds: secs, texts: res.given }, null, 2) + '\n');
    // The rendered page, to look at the result as a visitor would.
    for (const [p, data] of r.renderSite(facts, res.given)) if (p.endsWith('index.html')) {
      mkdirSync(join(dir, run.provider.name, p.replace(/index\.html$/, '')), { recursive: true });
      writeFileSync(join(dir, run.provider.name, p), data);
    }
    console.log(`${o.id} ${run.label}: ${res.outcome}, ${res.rejected} rejected, ${res.costUsd.toFixed(4)} USD, ${secs.toFixed(1)} s`);
  }
}
summary.push('', ...[...totals].map(([k, t]) => `- ${k}: ${t.n} drafts, ${t.cost.toFixed(4)} USD in all, ${(t.cost / t.n).toFixed(4)} USD per draft`));
summary.push('', 'Score each order per provider (1–5): Spanish quality (usted, natural Costa Rican Spanish), English quality, stays within the facts, and note the cost.');
writeFileSync(join(out, 'SUMMARY.md'), `# Starter draft provider comparison\n\n${summary.join('\n')}\n`);
console.log(`\nwrote ${join(out, 'SUMMARY.md')}`);
