import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  it('a bundle that loads but cannot list its templates fails in createStarter, where index.ts catches it', async () => {
    const { createStarter } = await import('../src/starter/setup.js');
    const dir = mkdtempSync(join(tmpdir(), 'starter-bundle-'));
    try {
      cpSync(new URL('../vendor/site-templates', import.meta.url), dir, { recursive: true });
      writeFileSync(join(dir, 'lib', 'facts.mjs'), 'export const validateFacts = (x) => x;\nexport const fact = () => "";\n');
      const cfg = loadConfig({ ...BASE, STARTER_TEMPLATES_DIR: dir });
      await expect(createStarter({ cfg, pool: {} as never, core: {} as never })).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('website form drafts have no default number of changes, and a typo there leaves the rest on', () => {
    expect(loadConfig(BASE)).toMatchObject({ STARTER_DRAFT_CHANGES: 0, STARTER_DRAFT_MAX_CALLS: 0, STARTER_DRAFT_MAX_USD: 0 });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(loadConfig({ ...BASE, STARTER_DRAFT_CHANGES: 'five', STARTER_DRAFT_MAX_CALLS: '30' })).toMatchObject({ STARTER_AI_DRAFTS: 'on', STARTER_AI_HELPERS: 'on', STARTER_DRAFT_CHANGES: 0, STARTER_DRAFT_MAX_CALLS: 30 });
    expect(String(err.mock.calls[0])).toContain('STARTER_DRAFT_CHANGES');
  });

  it('chat helpers need the draft settings plus their own per-service cap, and have their own switch', async () => {
    const { helpersOffReason } = await import('../src/starter/setup.js');
    const draftReady = { ...BASE, STARTER_AI_KEY: 'k', STARTER_AI_MODEL: 'm', STARTER_AI_PRICE_INPUT_PER_MTOK: '2', STARTER_AI_PRICE_OUTPUT_PER_MTOK: '10', STARTER_AI_MAX_USD_PER_DRAFT: '0.5', STARTER_AI_MONTHLY_USD: '10' };
    expect(helpersOffReason(loadConfig(BASE))).toMatch(/^not configured: STARTER_AI_KEY/);
    expect(helpersOffReason(loadConfig(draftReady))).toBe('not configured: STARTER_AI_HELPER_MAX_CALLS, STARTER_AI_HELPER_MAX_USD');
    const ready = { ...draftReady, STARTER_AI_HELPER_MAX_CALLS: '5', STARTER_AI_HELPER_MAX_USD: '0.05' };
    expect(helpersOffReason(loadConfig(ready))).toBeNull();
    expect(helpersOffReason(loadConfig({ ...ready, STARTER_AI_HELPERS: 'OFF' }))).toBe('helpers switched off');
    expect(helpersOffReason(loadConfig({ ...ready, STARTER_AI_DRAFTS: 'off' }))).toBe('switched off');
  });

  it('a bad helper setting turns off only the helpers; a cap below one call is reported', async () => {
    const { helpersOffReason, draftsOffReason } = await import('../src/starter/setup.js');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ready = { ...BASE, STARTER_AI_KEY: 'k', STARTER_AI_MODEL: 'm', STARTER_AI_PRICE_INPUT_PER_MTOK: '2', STARTER_AI_PRICE_OUTPUT_PER_MTOK: '10', STARTER_AI_MAX_USD_PER_DRAFT: '0.5', STARTER_AI_MONTHLY_USD: '10', STARTER_AI_HELPER_MAX_CALLS: '5', STARTER_AI_HELPER_MAX_USD: '0.05' };
    const bad = loadConfig({ ...ready, STARTER_AI_HELPER_TIMEOUT_MS: '45000' });
    expect(draftsOffReason(bad)).toBeNull();
    expect(helpersOffReason(bad)).toBe('helpers switched off');
    expect(helpersOffReason(loadConfig({ ...ready, STARTER_AI_HELPER_MAX_USD: '0.001' }))).toMatch(/^misconfigured/);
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
