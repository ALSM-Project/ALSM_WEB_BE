import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiValidatorError } from '../domain/ai-validator.error';

const OPENAI_RESPONSES_ENDPOINT = 'https://api.openai.com/v1/responses';
const MAX_CONFIGURED_RETRIES = 5;

export interface OpenAiResponsesJsonRequest {
  model: string;
  instructions?: string;
  input: unknown;
  schemaName?: string;
  schema?: Record<string, unknown>;
  signal?: AbortSignal;
  waitForRetry?: (milliseconds: number) => Promise<void>;
  maxRetriesOverride?: number;
}

interface RetryableFailure {
  error: AiValidatorError;
  retryable: boolean;
}

@Injectable()
export class OpenAiResponsesClient {
  constructor(private readonly config: ConfigService) {}

  async generateJson<T = unknown>(
    request: OpenAiResponsesJsonRequest,
    validate?: (output: unknown) => T,
  ): Promise<{ output: T; modelVersion?: unknown }> {
    const bodyPayload: Record<string, unknown> = {
      model: request.model,
      ...(request.instructions ? { instructions: request.instructions } : {}),
      input: request.input,
      text: request.schema
        ? {
            format: {
              type: 'json_schema',
              name: request.schemaName ?? 'alsm_structured_output',
              strict: true,
              schema: request.schema,
            },
          }
        : { format: { type: 'json_object' } },
      store: false,
      tools: [],
      tool_choice: 'none',
      truncation: 'disabled',
    };

    const rawData = await this.requestWithRetries(
      bodyPayload,
      request.signal,
      request.waitForRetry,
      request.maxRetriesOverride,
    );
    const outputText = this.extractOutputText(rawData);

    let parsed: unknown;
    try {
      parsed = JSON.parse(outputText);
    } catch {
      throw new AiValidatorError(
        'AI_PROVIDER_RESPONSE_INVALID',
        'AI provider returned an invalid validation response',
      );
    }

    const output = validate ? validate(parsed) : (parsed as T);
    return { output, modelVersion: rawData?.model };
  }

  private async requestWithRetries(
    body: Record<string, unknown>,
    externalSignal?: AbortSignal,
    waitForRetry?: (milliseconds: number) => Promise<void>,
    maxRetriesOverride?: number,
  ): Promise<Record<string, unknown>> {
    const configuredRetries =
      maxRetriesOverride ?? Number(this.readOptionalConfig('AI_MAX_RETRIES') ?? 2);
    const maxRetries = Math.min(Math.max(configuredRetries, 0), MAX_CONFIGURED_RETRIES);
    let lastFailure: RetryableFailure | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await this.requestOnce(body, externalSignal);
      } catch (error) {
        lastFailure = this.classifyFailure(error);
        if (!lastFailure.retryable || attempt >= maxRetries || externalSignal?.aborted) {
          throw lastFailure.error;
        }
        const delayMs = 150 * Math.pow(2, attempt);
        if (waitForRetry) {
          await waitForRetry(delayMs);
        } else {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    throw lastFailure?.error ?? new AiValidatorError('AI_PROVIDER_UNAVAILABLE', 'AI provider is unavailable');
  }

  private async requestOnce(
    body: Record<string, unknown>,
    externalSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const apiKey = this.readOptionalConfig<string>('OPENAI_API_KEY');
    if (!apiKey) {
      throw new AiValidatorError(
        'AI_PROVIDER_AUTHENTICATION_FAILED',
        'AI provider authentication failed',
      );
    }

    const timeoutMs = Number(this.readOptionalConfig<number>('AI_TIMEOUT_MS') ?? 60_000);
    const controller = externalSignal ? undefined : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    const signal = externalSignal ?? controller!.signal;

    let response: Response;
    try {
      response = await fetch(OPENAI_RESPONSES_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      const err = error as { name?: string };
      if (signal.aborted || err?.name === 'AbortError') {
        throw {
          error: new AiValidatorError('AI_PROVIDER_TIMEOUT', 'AI provider request timed out'),
          retryable: true,
        } satisfies RetryableFailure;
      }
      throw {
        error: new AiValidatorError('AI_PROVIDER_UNAVAILABLE', 'AI provider could not be reached'),
        retryable: true,
      } satisfies RetryableFailure;
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw {
          error: new AiValidatorError(
            'AI_PROVIDER_AUTHENTICATION_FAILED',
            'AI provider authentication failed',
          ),
          retryable: false,
        } satisfies RetryableFailure;
      }
      if (response.status === 429 || response.status >= 500) {
        throw {
          error: new AiValidatorError('AI_PROVIDER_UNAVAILABLE', 'AI provider request failed'),
          retryable: true,
        } satisfies RetryableFailure;
      }
      throw {
        error: new AiValidatorError('AI_PROVIDER_REQUEST_REJECTED', 'AI provider request was rejected'),
        retryable: false,
      } satisfies RetryableFailure;
    }

    try {
      return (await response.json()) as Record<string, unknown>;
    } catch {
      throw {
        error: new AiValidatorError(
          'AI_PROVIDER_RESPONSE_INVALID',
          'AI provider returned an invalid validation response',
        ),
        retryable: false,
      } satisfies RetryableFailure;
    }
  }

  private classifyFailure(error: unknown): RetryableFailure {
    if (
      typeof error === 'object' &&
      error !== null &&
      'error' in error &&
      (error as RetryableFailure).error instanceof AiValidatorError &&
      'retryable' in error
    ) {
      return error as RetryableFailure;
    }
    if (error instanceof AiValidatorError) {
      return {
        error,
        retryable: error.code === 'AI_PROVIDER_TIMEOUT' || error.code === 'AI_PROVIDER_UNAVAILABLE',
      };
    }
    return {
      error: new AiValidatorError('AI_PROVIDER_UNAVAILABLE', 'AI provider is unavailable'),
      retryable: true,
    };
  }

  private readOptionalConfig<T>(key: string): T | undefined {
    if (typeof (this.config as { get?: unknown }).get === 'function') {
      return this.config.get<T>(key);
    }
    try {
      return this.config.getOrThrow<T>(key);
    } catch {
      return undefined;
    }
  }

  private extractOutputText(response: Record<string, unknown>): string {
    if (response.status !== undefined && response.status !== 'completed') {
      throw new AiValidatorError(
        'AI_PROVIDER_RESPONSE_INVALID',
        'AI provider returned an invalid validation response',
      );
    }
    if (typeof response.output_text === 'string' && response.output_text.trim().length > 0) {
      return response.output_text;
    }

    const output = Array.isArray(response.output) ? response.output : [];
    for (const item of output) {
      if (!item || typeof item !== 'object') continue;
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p.type === 'refusal' || typeof p.refusal === 'string') {
          throw new AiValidatorError(
            'AI_PROVIDER_REFUSED',
            'AI provider refused the validation request',
          );
        }
        if (p.type === 'output_text' && typeof p.text === 'string' && p.text.trim().length > 0) {
          return p.text;
        }
        if (typeof p.text === 'string' && p.text.trim().length > 0) {
          return p.text;
        }
      }
    }

    throw new AiValidatorError(
      'AI_PROVIDER_RESPONSE_INVALID',
      'AI provider returned an invalid validation response',
    );
  }
}
