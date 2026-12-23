import { ConfigService } from '@nestjs/config';
import { approvedAiProfile } from '../src/modules/validation/infrastructure/ai-outbound-accounting.service';

const MODEL = 'gemini-3.5-flash-lite';
const demo = { NODE_ENV: 'development', APP_ENV: 'development', AI_DEMO_MODE: true };
const profile = (values: Record<string, unknown>, provider = 'gemini', model = MODEL) =>
  approvedAiProfile({ get: (key: string) => values[key] } as unknown as ConfigService, provider, model);
const denied = expect.objectContaining({ response: expect.objectContaining({ code: 'AI_PROVIDER_PROFILE_UNAPPROVED' }) });
const refusal = (run: () => unknown) => {
  try { run(); } catch (error) { return error; }
  return undefined;
};

describe('demo AI mode', () => {
  it('turns one switch into a capped profile', () => {
    expect(profile(demo)).toMatchObject({
      provider: 'gemini', model: MODEL, globalDailyMicroUsd: 20_000_000, orgDailyMicroUsd: 20_000_000,
    });
  });

  it.each([
    ['the switch off', { ...demo, AI_DEMO_MODE: false }],
    ['no switch', { ...demo, AI_DEMO_MODE: undefined }],
    ['an unvalidated text value', { ...demo, AI_DEMO_MODE: 'yes' }],
    ['production', { ...demo, NODE_ENV: 'production' }],
    ['staging', { ...demo, APP_ENV: 'staging' }],
    ['an unknown environment', { AI_DEMO_MODE: true }],
    ['a broken approved profile', { ...demo, AI_APPROVED_PROVIDER_PROFILE: '{' }],
  ])('stays closed with %s', (_name, values) => {
    expect(refusal(() => profile(values))).toEqual(denied);
  });

  it('stays closed for a model whose price is unknown and for another provider', () => {
    expect(refusal(() => profile(demo, 'gemini', 'gemini-3.8-flash'))).toEqual(denied);
    expect(refusal(() => profile(demo, 'openai'))).toEqual(denied);
  });

  it('uses a capped default profile when privacy is approved and API key is configured', () => {
    const prodReady = {
      NODE_ENV: 'production',
      APP_ENV: 'production',
      AI_VALIDATION_ENABLED: true,
      AI_PROVIDER_PRIVACY_APPROVED: true,
      GEMINI_API_KEY: 'test-gemini-key',
    };
    expect(profile(prodReady, 'gemini', MODEL)).toMatchObject({
      provider: 'gemini',
      model: MODEL,
      project: 'alsm-default',
      approvalReference: 'PLATFORM_PRIVACY_APPROVED',
    });
    expect(profile(prodReady, 'gemini', 'gemini-3.8-flash')).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    });
    expect(refusal(() => profile({ ...prodReady, GEMINI_API_KEY: '' }, 'gemini', MODEL))).toEqual(denied);
    expect(refusal(() => profile({ ...prodReady, AI_PROVIDER_PRIVACY_APPROVED: false }, 'gemini', MODEL))).toEqual(denied);
  });
});

describe('configured model prices', () => {
  const base = { AI_VALIDATION_ENABLED: true, AI_PROVIDER_PRIVACY_APPROVED: true, OPENAI_API_KEY: 'synthetic' };
  const prices = 'claude-haiku-5-5:0.00672:0.0336, gpt-6.1-sol:0.048:0.24';

  it('uses the configured price of each model for budget reservation', () => {
    expect(profile({ ...base, AI_MODEL_PRICES: prices }, 'openai', 'gpt-6.1-sol')).toMatchObject({
      inputMicroUsdPerMillion: 48_000, outputMicroUsdPerMillion: 240_000,
    });
    expect(profile({ ...base, AI_MODEL_PRICES: prices }, 'openai', 'claude-haiku-5-5')).toMatchObject({
      inputMicroUsdPerMillion: 6_720, outputMicroUsdPerMillion: 33_600,
    });
  });

  it('keeps the costly default for a model without a configured price or with a malformed entry', () => {
    expect(profile({ ...base, AI_MODEL_PRICES: prices }, 'openai', 'other-model')).toMatchObject({
      inputMicroUsdPerMillion: 300_000, outputMicroUsdPerMillion: 2_500_000,
    });
    expect(profile({ ...base, AI_MODEL_PRICES: 'other-model:abc:1' }, 'openai', 'other-model')).toMatchObject({
      inputMicroUsdPerMillion: 300_000,
    });
  });
});
