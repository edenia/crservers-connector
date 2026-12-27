import Anthropic from '@anthropic-ai/sdk';
import type { DraftRequest } from './prompt.js';

/**
 * Provider adapter for the AI first draft: one structured-output call per language. Swappable by config
 * (STARTER_AI_PROVIDER, STARTER_AI_MODEL). Errors carry a short reason only: provider error bodies can echo
 * the prompt (customer facts), so they are never logged or passed on.
 */

export interface DraftCall {
  /** The answer as parsed JSON (validated and sanitized by the caller). */
  json: unknown;
  inputTokens: number;
  outputTokens: number;
}

export interface DraftProvider {
  readonly name: 'anthropic' | 'openai';
  readonly model: string;
  call(req: DraftRequest, maxOutputTokens: number, signal: AbortSignal): Promise<DraftCall>;
}

/** A failure with a short, data-free reason ("timeout", "http_429", "refusal", "max_tokens", "bad_json"…). */
export class ProviderError extends Error {
  constructor(
    readonly reason: string,
    readonly inputTokens = 0,
    readonly outputTokens = 0,
  ) {
    super(reason);
    this.name = 'ProviderError';
  }
}

function parseJson(text: string, usage: { in: number; out: number }): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('bad_json', usage.in, usage.out);
  }
}

export class AnthropicDraftProvider implements DraftProvider {
  readonly name = 'anthropic' as const;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly model: string,
    opts: { baseURL?: string; fetch?: typeof fetch } = {},
  ) {
    // No SDK retries: the 20 s budget covers the whole draft, and a failure falls back to plain text.
    this.client = new Anthropic({ apiKey, maxRetries: 0, ...(opts.baseURL ? { baseURL: opts.baseURL } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  }

  async call(req: DraftRequest, maxOutputTokens: number, signal: AbortSignal): Promise<DraftCall> {
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: maxOutputTokens,
          system: req.system,
          messages: [{ role: 'user', content: req.user }],
          // Short copy from given facts: the lowest effort is enough and keeps thinking (and cost) small.
          output_config: { effort: 'low', format: { type: 'json_schema', schema: req.schema } },
        },
        { signal },
      );
    } catch (e) {
      if (signal.aborted) throw new ProviderError('timeout');
      if (e instanceof Anthropic.APIError) throw new ProviderError(e.status ? `http_${e.status}` : 'connection');
      throw new ProviderError('request_failed');
    }
    const usage = { in: res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0) + (res.usage.cache_read_input_tokens ?? 0), out: res.usage.output_tokens };
    if (res.stop_reason === 'refusal') throw new ProviderError('refusal', usage.in, usage.out);
    if (res.stop_reason === 'max_tokens') throw new ProviderError('max_tokens', usage.in, usage.out);
    const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    return { json: parseJson(text, usage), inputTokens: usage.in, outputTokens: usage.out };
  }
}

/** OpenAI Chat Completions with a strict JSON schema; `store: false` so the request isn't kept for later use. */
export class OpenAIDraftProvider implements DraftProvider {
  readonly name = 'openai' as const;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly opts: { baseURL?: string; fetch?: typeof fetch } = {},
  ) {}

  async call(req: DraftRequest, maxOutputTokens: number, signal: AbortSignal): Promise<DraftCall> {
    const f = this.opts.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.opts.baseURL ?? 'https://api.openai.com/v1'}/chat/completions`, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          max_completion_tokens: maxOutputTokens,
          store: false,
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user },
          ],
          response_format: { type: 'json_schema', json_schema: { name: 'starter_site_copy', strict: true, schema: req.schema } },
        }),
      });
    } catch {
      throw new ProviderError(signal.aborted ? 'timeout' : 'connection');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderError(`http_${res.status}`);
    }
    let j: { choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    try {
      j = (await res.json()) as typeof j;
    } catch {
      throw new ProviderError(signal.aborted ? 'timeout' : 'bad_response');
    }
    const usage = { in: j.usage?.prompt_tokens ?? 0, out: j.usage?.completion_tokens ?? 0 };
    const choice = j.choices?.[0];
    if (choice?.message?.refusal) throw new ProviderError('refusal', usage.in, usage.out);
    if (choice?.finish_reason === 'length') throw new ProviderError('max_tokens', usage.in, usage.out);
    if (typeof choice?.message?.content !== 'string') throw new ProviderError('bad_response', usage.in, usage.out);
    return { json: parseJson(choice.message.content, usage), inputTokens: usage.in, outputTokens: usage.out };
  }
}

export function makeProvider(cfg: { STARTER_AI_PROVIDER: 'anthropic' | 'openai'; STARTER_AI_MODEL: string; STARTER_AI_KEY: string }): DraftProvider | null {
  if (!cfg.STARTER_AI_KEY) return null;
  return cfg.STARTER_AI_PROVIDER === 'openai' ? new OpenAIDraftProvider(cfg.STARTER_AI_KEY, cfg.STARTER_AI_MODEL) : new AnthropicDraftProvider(cfg.STARTER_AI_KEY, cfg.STARTER_AI_MODEL);
}
