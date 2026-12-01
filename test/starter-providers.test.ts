import { describe, expect, it } from 'vitest';
import type { DraftRequest } from '../src/starter/prompt.js';
import { AnthropicDraftProvider, OpenAIDraftProvider, ProviderError } from '../src/starter/providers.js';

/**
 * The adapters against stubbed HTTP: request shape, usage and failure paths. No live provider call is made here
 * (the comparison script does that with real keys).
 */
const req: DraftRequest = {
  lang: 'es',
  system: 'SYSTEM TEXT',
  user: 'USER TEXT',
  schema: { type: 'object', properties: { hero__title: { type: 'string' } }, required: ['hero__title'], additionalProperties: false },
  keys: new Map(),
  wantItems: false,
};
const signal = () => new AbortController().signal;

function stub(status: number, body: unknown) {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body ?? (input instanceof Request ? await input.text() : '');
    seen.push({ url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)), body: JSON.parse(String(raw)) });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  };
  return { f, seen };
}

const anthropicMessage = (over: Record<string, unknown> = {}) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
  content: [{ type: 'text', text: '{"hero__title":"Sus muebles, como nuevos"}' }],
  stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1200, output_tokens: 340, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  ...over,
});

describe('Anthropic adapter', () => {
  it('sends a structured-output request and reads the answer and usage', async () => {
    const { f, seen } = stub(200, anthropicMessage());
    const p = new AnthropicDraftProvider('test-key', 'claude-opus-5-5', { fetch: f, baseURL: 'https://anthropic.test' });
    const res = await p.call(req, 4000, signal());
    expect(res).toEqual({ json: { hero__title: 'Sus muebles, como nuevos' }, inputTokens: 1200, outputTokens: 340 });
    expect(seen[0]!.url).toBe('https://anthropic.test/v1/messages');
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer test-key'); // SDK 1.x sends the API key as a bearer token
    const b = seen[0]!.body;
    expect(b).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 4000, system: 'SYSTEM TEXT', messages: [{ role: 'user', content: 'USER TEXT' }], output_config: { effort: 'low', format: { type: 'json_schema', schema: req.schema } } });
    expect(b).not.toHaveProperty('temperature');
    expect(b).not.toHaveProperty('thinking');
  });

  it.each([
    ['refusal', anthropicMessage({ stop_reason: 'refusal', content: [] })],
    ['max_tokens', anthropicMessage({ stop_reason: 'max_tokens' })],
    ['bad_json', anthropicMessage({ content: [{ type: 'text', text: '{"hero__title": "cut' }] })],
  ])('turns %s into a data-free error that keeps the usage', async (reason, body) => {
    const p = new AnthropicDraftProvider('k', 'm', { fetch: stub(200, body).f, baseURL: 'https://anthropic.test' });
    const e = await p.call(req, 4000, signal()).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toMatchObject({ reason, inputTokens: 1200, outputTokens: 340 });
  });

  it('reports HTTP errors by status only, without the body', async () => {
    const p = new AnthropicDraftProvider('k', 'm', { fetch: stub(429, { type: 'error', error: { type: 'rate_limit_error', message: 'echo USER TEXT' } }).f, baseURL: 'https://anthropic.test' });
    const e = await p.call(req, 4000, signal()).catch((x) => x);
    expect(e).toMatchObject({ reason: 'http_429' });
    expect(String(e.message)).not.toContain('USER TEXT');
  });
});

describe('OpenAI adapter', () => {
  const completion = (over: Record<string, unknown> = {}) => ({
    id: 'c1', object: 'chat.completion', model: 'gpt-test',
    choices: [{ index: 0, message: { role: 'assistant', content: '{"hero__title":"Your furniture, like new"}', refusal: null }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 },
    ...over,
  });

  it('sends a strict json_schema request with store off and reads the answer and usage', async () => {
    const { f, seen } = stub(200, completion());
    const p = new OpenAIDraftProvider('test-key', 'gpt-test', { fetch: f, baseURL: 'https://openai.test/v1' });
    const res = await p.call({ ...req, lang: 'en' }, 3000, signal());
    expect(res).toEqual({ json: { hero__title: 'Your furniture, like new' }, inputTokens: 900, outputTokens: 120 });
    expect(seen[0]!.url).toBe('https://openai.test/v1/chat/completions');
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer test-key');
    expect(seen[0]!.body).toEqual({
      model: 'gpt-test', max_completion_tokens: 3000, store: false,
      messages: [{ role: 'system', content: 'SYSTEM TEXT' }, { role: 'user', content: 'USER TEXT' }],
      response_format: { type: 'json_schema', json_schema: { name: 'starter_site_copy', strict: true, schema: req.schema } },
    });
  });

  it.each([
    ['refusal', completion({ choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'no' }, finish_reason: 'stop' }] })],
    ['max_tokens', completion({ choices: [{ index: 0, message: { role: 'assistant', content: '{"hero', refusal: null }, finish_reason: 'length' }] })],
    ['bad_response', completion({ choices: [] })],
  ])('turns %s into a data-free error', async (reason, body) => {
    const p = new OpenAIDraftProvider('k', 'm', { fetch: stub(200, body).f, baseURL: 'https://openai.test/v1' });
    await expect(p.call(req, 3000, signal())).rejects.toMatchObject({ reason });
  });

  it('reports HTTP errors by status, and a timeout as timeout', async () => {
    const p = new OpenAIDraftProvider('k', 'm', { fetch: stub(500, { error: { message: 'echo USER TEXT' } }).f, baseURL: 'https://openai.test/v1' });
    await expect(p.call(req, 3000, signal())).rejects.toMatchObject({ reason: 'http_500' });
    const ctrl = new AbortController();
    const hang: typeof fetch = (_u, init) => new Promise((_ok, fail) => init!.signal!.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError'))));
    const slow = new OpenAIDraftProvider('k', 'm', { fetch: hang, baseURL: 'https://openai.test/v1' });
    setTimeout(() => ctrl.abort(), 20);
    await expect(slow.call(req, 3000, ctrl.signal)).rejects.toMatchObject({ reason: 'timeout' });
  });
});
