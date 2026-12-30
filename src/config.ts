import { z } from 'zod';

/** Redirect URIs the authorization server accepts (docs/ARCHITECTURE.md, "Tokens"). Exact match. */
export const DEFAULT_REDIRECT_ALLOWLIST = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  // Cursor (desktop agents sign in through its web callback; https://cursor.com/docs/context/mcp).
  'https://www.cursor.com/agents/mcp/oauth/callback',
  // Warp (desktop app) registers only this app callback. Exact match only: custom schemes in
  // general stay refused. PKCE keeps a code delivered to another app on the device useless.
  'warp://mcp/oauth2callback',
  // Website builders and automation (issue #51). Hosted callbacks: the vendor's servers hold the
  // token, as with Claude and ChatGPT.
  // VERIFIED by the vendor: Make.com MCP Client (https://apps.make.com/c5ZhYquO55e90hoCJ0rzt.md).
  'https://www.make.com/oauth/cb/mcp',
  // UNCONFIRMED (third-party sources, issue #51): offered without our own sign-in test; support helps
  // the first client of each tool. Exact matches on the vendor's own domain, and PKCE applies, so a
  // wrong entry only fails: the `redirect_uri_refused` log line then shows what the tool really sends.
  'https://lovable.dev/oauth/callback',
  'https://www.perplexity.ai/rest/connections/oauth_callback',
  'https://enterprise.perplexity.ai/rest/connections/oauth_callback',
  'https://oauth.n8n.cloud/oauth2/callback',
];

const b64urlKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43,}$/, 'must be base64url, at least 32 bytes');

/**
 * Starter-site settings come from a hand-made ConfigMap (docs/DEPLOY.md). They are parsed on their own: a typo there
 * must never keep AI Connect from starting, so invalid values turn the AI draft off (plain substitution) and are
 * logged by name.
 */
const starterSchema = z.object({
  /**
   * Starter sites (docs/ARCHITECTURE.md, "Starter sites"): the one AI first draft per Presencia Digital service.
   * STARTER_AI_DRAFTS=off is the kill switch (no deploy needed: change the value and restart). With no key,
   * drafts are off too and every site gets plain substitution.
   */
  STARTER_AI_DRAFTS: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['on', 'off'])).default('on'),
  STARTER_AI_PROVIDER: z.enum(['anthropic', 'openai']).default('anthropic'),
  /** Model id at the provider. Empty = drafts off. */
  STARTER_AI_MODEL: z.string().trim().default(''),
  /** The provider's API key (Kubernetes secret, never in the repo or logs). Empty = drafts off. */
  STARTER_AI_KEY: z.string().trim().default(''),
  /** Provider prices for STARTER_AI_MODEL, USD per million tokens; used for the worst-case check before each call. 0 = drafts off. */
  STARTER_AI_PRICE_INPUT_PER_MTOK: z.coerce.number().nonnegative().default(0),
  STARTER_AI_PRICE_OUTPUT_PER_MTOK: z.coerce.number().nonnegative().default(0),
  /** Maximum output tokens per language (thinking included, where the model thinks). */
  STARTER_AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(500).max(32000).default(4000),
  /** Hard cap per draft, both languages included: over it, no call. */
  STARTER_AI_MAX_USD_PER_DRAFT: z.coerce.number().nonnegative().default(0),
  /** Monthly limit (calendar month, UTC): alert at 80 %, drafts stop at 100 %. */
  STARTER_AI_MONTHLY_USD: z.coerce.number().nonnegative().default(0),
  STARTER_AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(20000),
  /**
   * Chat-intake helpers (suggest a description, parse free-text hours or address). Also need everything the draft
   * needs (key, model, prices, monthly limit). STARTER_AI_HELPERS=off stops only the helpers. The per-service cap
   * (calls and dollars, all time) has no default: 0 = helpers off.
   */
  STARTER_AI_HELPERS: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['on', 'off'])).default('on'),
  STARTER_AI_HELPER_MAX_CALLS: z.coerce.number().int().nonnegative().default(0),
  STARTER_AI_HELPER_MAX_USD: z.coerce.number().nonnegative().default(0),
  STARTER_AI_HELPER_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(200).max(8000).default(1500),
  STARTER_AI_HELPER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  /**
   * Drafts of the client area's website form (prepare, revise, preview, publish_draft). STARTER_DRAFT_CHANGES: changes
   * included per site, until it is published or its draft expires; no default: 0 = the form's drafts are not available.
   * The per-service cap (AI calls and dollars, all time) has no default either: 0 = no AI for them (plain drafts, no
   * changes by message).
   */
  STARTER_DRAFT_CHANGES: z.coerce.number().int().nonnegative().default(0),
  STARTER_DRAFT_MAX_CALLS: z.coerce.number().int().nonnegative().default(0),
  STARTER_DRAFT_MAX_USD: z.coerce.number().nonnegative().default(0),
  /** Bundled templates (vendor/site-templates, pinned by scripts/vendor-templates.sh). */
  STARTER_TEMPLATES_DIR: z.string().trim().default(''),
});

function loadStarter(env: NodeJS.ProcessEnv): z.infer<typeof starterSchema> {
  const r = starterSchema.safeParse(env);
  if (r.success) return r.data;
  const fields = [...new Set(r.error.issues.map((i) => String(i.path[0])))];
  // A bad setting of the form's drafts falls back to 0 (not available), a bad chat-helper setting turns off only the
  // helpers; anything else turns off drafts (and with them helpers).
  const others = fields.filter((f) => !f.startsWith('STARTER_DRAFT_'));
  const helpersOnly = others.every((f) => f.startsWith('STARTER_AI_HELPER'));
  console.error(JSON.stringify({ t: new Date().toISOString(), event: 'starter_config_invalid', fields, effect: !others.length ? 'website form drafts limited or off' : helpersOnly ? 'chat helpers off' : 'AI drafts off' }));
  // Keep the valid values, fall back to defaults for the invalid ones.
  const keep = Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('STARTER_') && !fields.includes(k)));
  const partial = starterSchema.safeParse(keep);
  const base = partial.success ? partial.data : starterSchema.parse({});
  if (!others.length) return base;
  return helpersOnly ? { ...base, STARTER_AI_HELPERS: 'off' } : { ...base, STARTER_AI_DRAFTS: 'off' };
}

const schema = z.object({
  PORT: z.coerce.number().int().default(8080),
  /** Public origin of this service, e.g. https://connect.crservers.com. Also the OAuth issuer. */
  PUBLIC_URL: z.url().transform((u) => u.replace(/\/+$/, '')),
  DATABASE_URL: z.string().min(1),
  /** CR Servers client area origin, e.g. https://clients.crservers.com. */
  CLIENT_AREA_URL: z.url().transform((u) => u.replace(/\/+$/, '')),
  CLIENT_AREA_API_ID: z.string().min(1),
  CLIENT_AREA_API_KEY: z.string().min(1),
  /** HMAC key for `req`, shared with the client-area extension. */
  REQ_KEY: b64urlKey,
  /** AES-256-GCM key for secrets at rest (site FTP passwords). */
  ENCRYPTION_KEY: b64urlKey,
  /** Extra exact redirect URIs, comma-separated (e.g. the one shown in OpenAI's dashboard, or MCP Inspector in dev). */
  /** OpenAI apps directory domain verification token, served at /.well-known/openai-apps-challenge. */
  OPENAI_APPS_CHALLENGE: z.string().trim().default(''),
  /** `on` logs how long each step of a new FTP connection takes (src/deploy/ftptiming.ts). Any other value = off. */
  FTP_TIMING: z.string().default('').transform((v) => v.trim().toLowerCase() === 'on'),
  EXTRA_REDIRECT_URIS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)),
});

export type Config = z.infer<typeof schema> & z.infer<typeof starterSchema> & { redirectAllowlist: string[]; mcpUrl: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  return {
    ...parsed,
    ...loadStarter(env),
    redirectAllowlist: [...DEFAULT_REDIRECT_ALLOWLIST, ...parsed.EXTRA_REDIRECT_URIS],
    mcpUrl: `${parsed.PUBLIC_URL}/mcp`,
  };
}
