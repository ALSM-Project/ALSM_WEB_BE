import { ConfigService } from '@nestjs/config';
import { OpenAiResponsesClient } from '../src/modules/validation/infrastructure/openai-responses.client';

describe('OpenAiResponsesClient chat-completions payload', () => {
  const build = (values: Record<string, unknown>) => {
    const config = { get: jest.fn((key: string) => values[key]), getOrThrow: jest.fn((key: string) => values[key]) };
    const client = new OpenAiResponsesClient(config as unknown as ConfigService);
    return (client as unknown as {
      buildChatCompletionsPayload(request: unknown): Record<string, unknown>;
    }).buildChatCompletionsPayload({ model: 'm', instructions: 'be strict', input: { a: 1 } });
  };

  it('sends no temperature unless one is configured (some providers reject it with HTTP 400)', () => {
    expect(build({})).not.toHaveProperty('temperature');
    expect(build({ OPENAI_TEMPERATURE: '' })).not.toHaveProperty('temperature');
  });

  it('sends the configured temperature, including 0', () => {
    expect(build({ OPENAI_TEMPERATURE: '0' })).toMatchObject({ temperature: 0 });
    expect(build({ OPENAI_TEMPERATURE: 0.2 })).toMatchObject({ temperature: 0.2 });
  });
});
