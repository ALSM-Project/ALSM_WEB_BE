import { ConfigService } from '@nestjs/config';
import { OpenAiResponsesClient } from '../src/modules/validation/infrastructure/openai-responses.client';
import { OpenAiValidatorAdapter } from '../src/modules/validation/infrastructure/openai-ai-validator.adapter';

type Values = Record<string, string | number | boolean>;

function makeConfig(extra: Values): ConfigService {
  const values: Values = {
    OPENAI_API_KEY: 'synthetic-test-key',
    OPENAI_BASE_URL: 'https://gateway.example/v1',
    OPENAI_MODEL: 'model-a',
    AI_TIMEOUT_MS: 1000,
    AI_MAX_RETRIES: 0,
    AI_MAX_FINDINGS: 2,
    ...extra,
  };
  return {
    get: (key: string) => values[key],
    getOrThrow: (key: string) => values[key],
  } as unknown as ConfigService;
}

function chat(content: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(
      status === 200
        ? { model: 'x', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] }
        : { error: { message: 'Requested model not found.' } },
    ),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const ask = (client: OpenAiResponsesClient, usePool: boolean) =>
  client.generateJson({ model: 'model-a', input: 'x', usePool });

function modelsOf(fetchMock: jest.SpyInstance): string[] {
  return fetchMock.mock.calls.map(([, init]) => (JSON.parse(String((init as RequestInit).body)) as { model: string }).model);
}

describe('OPENAI_MODEL_POOL', () => {
  beforeEach(() => jest.restoreAllMocks());

  it('spreads sequential calls over every model of the pool', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => chat({ ok: true }));
    const client = new OpenAiResponsesClient(makeConfig({ OPENAI_MODEL_POOL: 'model-b, model-c' }));
    for (let i = 0; i < 6; i += 1) await ask(client, true);
    const used = modelsOf(fetchMock);
    expect(new Set(used)).toEqual(new Set(['model-a', 'model-b', 'model-c']));
    for (const model of ['model-a', 'model-b', 'model-c']) expect(used.filter((m) => m === model)).toHaveLength(2);
  });

  it('tries the next model when a model answers with something the validator rejects', async () => {
    let call = 0;
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => chat(call++ === 0 ? { not: 'findings' } : { findings: [] }));
    const client = new OpenAiResponsesClient(makeConfig({ OPENAI_MODEL_POOL: 'model-b' }));
    const result = await client.generateJson(
      { model: 'model-a', input: 'x', usePool: true },
      (raw) => {
        if (!Array.isArray((raw as { findings?: unknown }).findings)) throw new Error('findings missing');
        return raw;
      },
    );
    expect(result.output).toEqual({ findings: [] });
    expect(new Set(modelsOf(fetchMock)).size).toBe(2);
  });

  it('does not use the pool unless the caller asks for it', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => chat({ ok: true }));
    const client = new OpenAiResponsesClient(makeConfig({ OPENAI_MODEL_POOL: 'model-b' }));
    for (let i = 0; i < 3; i += 1) await ask(client, false);
    expect(modelsOf(fetchMock)).toEqual(['model-a', 'model-a', 'model-a']);
  });

  it('prefers the least busy model when calls overlap', async () => {
    const release: Array<() => void> = [];
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      () => new Promise<Response>((resolve) => release.push(() => resolve(chat({ ok: true })))),
    );
    const client = new OpenAiResponsesClient(makeConfig({ OPENAI_MODEL_POOL: 'model-b' }));
    const calls = [ask(client, true), ask(client, true), ask(client, true), ask(client, true)];
    await new Promise((resolve) => setImmediate(resolve));
    const used = modelsOf(fetchMock);
    expect(used.filter((m) => m === 'model-a')).toHaveLength(2);
    expect(used.filter((m) => m === 'model-b')).toHaveLength(2);
    release.forEach((fn) => fn());
    await Promise.all(calls);
  });

  it('falls back to another pool model and then skips the failing one for a while', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { model } = JSON.parse(String((init as RequestInit).body)) as { model: string };
      return model === 'model-bad' ? chat(null, 404) : chat({ ok: true });
    });
    const client = new OpenAiResponsesClient(makeConfig({ OPENAI_MODEL: 'model-a', OPENAI_MODEL_POOL: 'model-bad' }));
    const answers: string[] = [];
    for (let i = 0; i < 6; i += 1) answers.push((await ask(client, true)).model);
    expect(answers.every((m) => m === 'model-a')).toBe(true);
    // the broken model is tried once, then cooled down, not on every request
    expect(modelsOf(fetchMock).filter((m) => m === 'model-bad').length).toBeLessThanOrEqual(1);
  });

  it('records the model that actually answered as the execution model', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => chat({ findings: [] }));
    const config = makeConfig({ OPENAI_MODEL_POOL: 'model-b' });
    const adapter = new OpenAiValidatorAdapter(config, new OpenAiResponsesClient(config));
    const input = {
      conversionJobId: 'j',
      sourceFiles: [{ path: 'P.cob', content: '1 | X', lineCount: 1 }],
      targetFiles: [{ path: 'P.java', content: '1 | class P {}', lineCount: 1 }],
    };
    const seen = new Set<string>();
    for (let i = 0; i < 4; i += 1) seen.add((await adapter.validate(input)).execution?.model ?? '');
    expect(seen).toEqual(new Set(['model-a', 'model-b']));
  });
});
