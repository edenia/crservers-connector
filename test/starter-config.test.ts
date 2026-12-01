import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';

const BASE = {
  PUBLIC_URL: 'https://connect.example', DATABASE_URL: 'postgres://x', CLIENT_AREA_URL: 'https://clients.example',
  CLIENT_AREA_API_ID: 'id', CLIENT_AREA_API_KEY: 'k', REQ_KEY: 'a'.repeat(43), ENCRYPTION_KEY: 'b'.repeat(43),
};
afterEach(() => vi.restoreAllMocks());

describe('starter settings', () => {
  it('has no budget defaults: drafts stay off until key, model, prices, cap and limit are all configured', async () => {
    const { draftsOffReason } = await import('../src/starter/setup.js');
    const c = loadConfig(BASE);
    expect(c).toMatchObject({ STARTER_AI_DRAFTS: 'on', STARTER_AI_MODEL: '', STARTER_AI_MAX_USD_PER_DRAFT: 0, STARTER_AI_MONTHLY_USD: 0 });
    expect(draftsOffReason(c)).toMatch(/^not configured: STARTER_AI_KEY, STARTER_AI_MODEL/);
    const full = loadConfig({ ...BASE, STARTER_AI_KEY: 'k', STARTER_AI_MODEL: 'm', STARTER_AI_PRICE_INPUT_PER_MTOK: '2', STARTER_AI_PRICE_OUTPUT_PER_MTOK: '10', STARTER_AI_MAX_USD_PER_DRAFT: '0.5', STARTER_AI_MONTHLY_USD: '10' });
    expect(draftsOffReason(full)).toBeNull();
    expect(draftsOffReason({ ...full, STARTER_AI_DRAFTS: 'off' })).toBe('switched off');
  });

  it('accepts the kill switch in any case', () => {
    expect(loadConfig({ ...BASE, STARTER_AI_DRAFTS: ' OFF ' }).STARTER_AI_DRAFTS).toBe('off');
  });

  it('a typo never stops the connector: invalid values turn drafts off, valid ones are kept, the field is logged', () => {
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((l: unknown) => void lines.push(String(l)));
    const c = loadConfig({ ...BASE, STARTER_AI_MONTHLY_USD: 'twenty', STARTER_AI_MODEL: 'some-model', STARTER_AI_PROVIDER: 'openai' });
    expect(c).toMatchObject({ STARTER_AI_DRAFTS: 'off', STARTER_AI_MONTHLY_USD: 0, STARTER_AI_MODEL: 'some-model', STARTER_AI_PROVIDER: 'openai' });
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'starter_config_invalid', fields: ['STARTER_AI_MONTHLY_USD'] });
  });
});
