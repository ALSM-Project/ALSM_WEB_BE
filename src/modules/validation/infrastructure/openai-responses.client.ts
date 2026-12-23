import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiValidatorError } from '../domain/ai-validator.error';
import { AiOutboundAccountingService, captureAiUsage, isAiOutboundControlError } from './ai-outbound-accounting.service';
import { retryAfterMs } from './gemini-retry-policy';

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
  /** Spread the call over OPENAI_MODEL_POOL (least busy model first) instead of always using `model` first. */
  usePool?: boolean;
}

/** In-flight calls and recent failures per model, shared by every client instance in this process. */
const modelInFlight = new Map<string, number>();
const modelUnhealthyUntil = new Map<string, number>();
const MODEL_COOLDOWN_MS = 60_000;
let poolRotation = 0;

interface RetryableFailure {
  error: AiValidatorError;
  retryable: boolean;
  retryAfterMs?: number;
}

@Injectable()
export class OpenAiResponsesClient {
  private readonly logger = new Logger(OpenAiResponsesClient.name);

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly accounting?: AiOutboundAccountingService,
  ) {}

  async generateJson<T = unknown>(
    request: OpenAiResponsesJsonRequest,
    validate?: (output: unknown) => T,
  ): Promise<{ output: T; modelVersion?: unknown; model: string }> {
    const endpoint = this.resolveEndpoint();
    const useChatCompletions = endpoint.endsWith('/chat/completions');
    const models = this.resolveModelCandidates(request.model, request.usePool === true);

    for (let index = 0; index < models.length; index += 1) {
      const model = models[index];
      const isFallback = index > 0;
      const modelRequest: OpenAiResponsesJsonRequest = {
        ...request,
        model,
        maxRetriesOverride:
          isFallback && request.maxRetriesOverride === undefined ? 1 : request.maxRetriesOverride,
      };
      modelInFlight.set(model, (modelInFlight.get(model) ?? 0) + 1);
      try {
        const done = await this.executeForModel(modelRequest, endpoint, useChatCompletions, validate);
        modelUnhealthyUntil.delete(model);
        return { ...done, model };
      } catch (error) {
        if (index < models.length - 1) modelUnhealthyUntil.set(model, Date.now() + MODEL_COOLDOWN_MS);
        const hasNext = index < models.length - 1;
        const authFailed =
          error instanceof AiValidatorError && error.code === 'AI_PROVIDER_AUTHENTICATION_FAILED';
        if (!hasNext || request.signal?.aborted || isAiOutboundControlError(error) || authFailed) {
          throw error;
        }
        const reason =
          error instanceof AiValidatorError
            ? error.code
            : error instanceof Error
              ? error.message
              : 'UNKNOWN_ERROR';
        this.logger.warn(
          `Model "${model}" failed (${reason}); falling back to backup model "${models[index + 1]}".`,
        );
      } finally {
        modelInFlight.set(model, Math.max(0, (modelInFlight.get(model) ?? 1) - 1));
      }
    }

    throw new AiValidatorError('AI_PROVIDER_UNAVAILABLE', 'AI provider is unavailable');
  }

  private resolveModelCandidates(primaryModel: string, usePool = false): string[] {
    const list = (key: string): string[] =>
      (this.readOptionalConfig<string>(key) ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    const fallbacks = list('OPENAI_FALLBACK_MODELS');
    let head = [primaryModel];
    if (usePool) {
      const pool = Array.from(new Set([primaryModel, ...list('OPENAI_MODEL_POOL')]));
      if (pool.length > 1) {
        const now = Date.now();
        const start = poolRotation++ % pool.length;
        const rotated = [...pool.slice(start), ...pool.slice(0, start)];
        const healthy = rotated.filter((model) => (modelUnhealthyUntil.get(model) ?? 0) <= now);
        const sick = rotated.filter((model) => !healthy.includes(model));
        // Stable sort keeps the rotation order between models that are equally busy.
        healthy.sort((a, b) => (modelInFlight.get(a) ?? 0) - (modelInFlight.get(b) ?? 0));
        head = [...healthy, ...sick];
      }
    }
    return Array.from(new Set([...head, ...fallbacks].filter((item) => item.length > 0)));
  }

  private async executeForModel<T = unknown>(
    request: OpenAiResponsesJsonRequest,
    endpoint: string,
    useChatCompletions: boolean,
    validate?: (output: unknown) => T,
  ): Promise<{ output: T; modelVersion?: unknown; model: string }> {
    const bodyPayload: Record<string, unknown> = useChatCompletions
      ? this.buildChatCompletionsPayload(request)
      : {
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

    const startedAt = Date.now();
    const rawData = await this.requestWithRetries(
      endpoint,
      bodyPayload,
      request.signal,
      request.waitForRetry,
      request.maxRetriesOverride,
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const finishReason = this.extractFinishReason(rawData);

    if (finishReason === 'content_filter') {
      this.logSanitizedFailure(endpoint, request.model, finishReason, 0, rawData.usage, latencyMs, 'PROVIDER_REFUSED');
      throw new AiValidatorError(
        'AI_PROVIDER_REFUSED',
        'AI provider refused the validation request',
      );
    }
    if (finishReason === 'length' || rawData.status === 'incomplete') {
      this.logSanitizedFailure(endpoint, request.model, finishReason ?? 'incomplete', 0, rawData.usage, latencyMs, 'OUTPUT_TRUNCATED');
      throw new AiValidatorError(
        'AI_PROVIDER_RESPONSE_INVALID',
        'AI provider returned a truncated validation response',
        {
          finalFailureClass: 'INVALID_OUTPUT',
          httpStatus: 200,
          attempts: 1,
          retriesExhausted: false,
          totalLatencyMs: latencyMs,
        },
        `output cut off by the token limit (finish_reason=${String(finishReason ?? 'incomplete').slice(0, 20)}); raise OPENAI_MAX_TOKENS or send less context`,
      );
    }

    const outputText = this.extractOutputText(rawData);
    const cleaned = this.stripJsonFences(outputText);

    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const balanced = this.extractBalancedJsonObject(outputText);
      if (balanced) {
        try {
          parsed = JSON.parse(balanced);
        } catch {
          parsed = undefined;
        }
      }
      if (parsed === undefined) {
        this.logSanitizedFailure(
          endpoint,
          request.model,
          finishReason,
          outputText.length,
          rawData.usage,
          latencyMs,
          'MALFORMED_OR_NON_JSON_OUTPUT',
        );
        throw new AiValidatorError(
          'AI_PROVIDER_RESPONSE_INVALID',
          'AI provider returned an invalid validation response',
          {
          finalFailureClass: 'INVALID_OUTPUT',
          httpStatus: 200,
          attempts: 1,
          retriesExhausted: false,
          totalLatencyMs: latencyMs,
        },
        `response is not valid JSON (${outputText.length} characters)`,
        );
      }
    }

    const output = validate ? validate(parsed) : (parsed as T);
    return { output, modelVersion: rawData?.model ?? request.model, model: request.model };
  }

  private resolveEndpoint(): string {
    const baseUrl = this.readOptionalConfig<string>('OPENAI_BASE_URL')?.trim();
    if (!baseUrl) {
      return OPENAI_RESPONSES_ENDPOINT;
    }
    const clean = baseUrl.replace(/\/+$/, '');
    if (clean.endsWith('/chat/completions') || clean.endsWith('/responses')) {
      return clean;
    }
    return `${clean}/chat/completions`;
  }

  private buildChatCompletionsPayload(request: OpenAiResponsesJsonRequest): Record<string, unknown> {
    const schemaInstruction = request.schema
      ? `\n\nReturn ONLY a valid JSON object matching this JSON schema (no markdown fences, no commentary):\n${JSON.stringify(request.schema)}`
      : '\n\nReturn ONLY a valid JSON object (no markdown fences, no commentary).';
    const systemContent = `${request.instructions ?? ''}${schemaInstruction}`.trim();
    const userContent =
      typeof request.input === 'string' ? request.input : JSON.stringify(request.input);
    // Some OpenAI-compatible gateways and newer models reject any explicit temperature with HTTP 400, which
    // made every validation fall back to rules only. It is sent only when OPENAI_TEMPERATURE is configured.
    const rawTemperature = this.readOptionalConfig<string | number>('OPENAI_TEMPERATURE');
    const temperature =
      rawTemperature === undefined || rawTemperature === null || String(rawTemperature).trim() === ''
        ? undefined
        : Number(rawTemperature);
    return {
      model: request.model,
      messages: [
        ...(systemContent ? [{ role: 'system', content: systemContent }] : []),
        { role: 'user', content: userContent },
      ],
      response_format: { type: 'json_object' },
      ...(temperature !== undefined && Number.isFinite(temperature) ? { temperature } : {}),
      max_tokens: Number(this.readOptionalConfig<number>('OPENAI_MAX_TOKENS') ?? 8192),
    };
  }

  private stripJsonFences(text: string): string {
    const trimmed = text.trim();
    const exactMatch = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
    if (exactMatch) return exactMatch[1].trim();
    const fencedBlock = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
    if (fencedBlock) return fencedBlock[1].trim();
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return trimmed.slice(firstBrace, lastBrace + 1);
    }
    return trimmed;
  }

  private async requestWithRetries(
    endpoint: string,
    body: Record<string, unknown>,
    externalSignal?: AbortSignal,
    waitForRetry?: (milliseconds: number) => Promise<void>,
    maxRetriesOverride?: number,
  ): Promise<Record<string, unknown>> {
    const configuredRetries =
      maxRetriesOverride ?? Number(this.readOptionalConfig('AI_MAX_RETRIES') ?? 2);
    const maxRetries = Math.min(Math.max(configuredRetries, 0), MAX_CONFIGURED_RETRIES);
    let lastFailure: RetryableFailure | undefined;
    let waited = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await this.requestOnce(endpoint, body, externalSignal);
      } catch (error) {
        if (isAiOutboundControlError(error)) throw error;
        lastFailure = this.classifyFailure(error);
        if (!lastFailure.retryable || attempt >= maxRetries || externalSignal?.aborted) {
          throw lastFailure.error;
        }
        const delayMs = lastFailure.retryAfterMs ?? Math.round(150 * Math.pow(2, attempt) * (1 + Math.random()));
        if (delayMs + waited > 15_000) throw lastFailure.error;
        waited += delayMs;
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
    endpoint: string,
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;

    let response: Response;
    try {
      const init = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      };
      response = this.accounting
        ? await this.accounting.send('openai', String(body.model), init, async (approved, capture) =>
          captureAiUsage(await fetch(endpoint, approved), capture))
        : await fetch(endpoint, init);
    } catch (error) {
      if (isAiOutboundControlError(error)) throw error;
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
          retryAfterMs: retryAfterMs(response.headers?.get('Retry-After') ?? null, Date.now()),
        } satisfies RetryableFailure;
      }
      throw {
        error: new AiValidatorError('AI_PROVIDER_REQUEST_REJECTED', 'AI provider request was rejected'),
        retryable: false,
      } satisfies RetryableFailure;
    }

    let rawText = '';
    try {
      if (typeof response.text === 'function') {
        rawText = await response.text();
        return JSON.parse(rawText.trim()) as Record<string, unknown>;
      }
      return (await response.json()) as Record<string, unknown>;
    } catch {
      const trimmed = rawText.trim().toLowerCase();
      const isHtmlProxyError = trimmed.startsWith('<!doctype') || trimmed.startsWith('<html');
      if (isHtmlProxyError) {
        this.logger.warn(
          `[OpenAI] Proxy returned HTML error page (status=${response.status}, size=${rawText.length})`,
        );
        throw {
          error: new AiValidatorError('AI_PROVIDER_UNAVAILABLE', 'AI proxy returned an HTML error page'),
          retryable: true,
        } satisfies RetryableFailure;
      }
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

  private extractFinishReason(response: Record<string, unknown>): string | undefined {
    if (Array.isArray(response.choices) && response.choices.length > 0) {
      const firstChoice = response.choices[0] as Record<string, unknown> | undefined;
      if (typeof firstChoice?.finish_reason === 'string') {
        return firstChoice.finish_reason;
      }
    }
    if (typeof response.status === 'string') {
      return response.status;
    }
    return undefined;
  }

  private extractBalancedJsonObject(text: string): string | null {
    const start = text.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          return text.slice(start, i + 1);
        }
      }
    }
    return null;
  }

  private logSanitizedFailure(
    endpoint: string,
    model: string,
    finishReason: string | undefined,
    responseSize: number,
    usage: unknown,
    latencyMs: number,
    reason: string,
  ): void {
    let endpointHost = 'unknown';
    try {
      endpointHost = new URL(endpoint).host;
    } catch {
      // ignore invalid URL
    }
    this.logger.warn(
      JSON.stringify({
        event: 'AI_PROVIDER_OUTPUT_DIAGNOSTIC',
        provider: 'openai',
        model,
        endpointHost,
        finishReason: finishReason ?? null,
        responseSize,
        usage: usage ?? null,
        latencyMs,
        reason,
      }),
    );
  }

  private extractOutputText(response: Record<string, unknown>): string {
    if (Array.isArray(response.choices) && response.choices.length > 0) {
      const firstChoice = response.choices[0] as Record<string, unknown> | undefined;
      const msg = firstChoice?.message as Record<string, unknown> | undefined;
      if (typeof msg?.content === 'string' && msg.content.trim().length > 0) {
        return msg.content;
      }
      if (Array.isArray(msg?.content)) {
        const joined = msg.content
          .map((part) =>
            part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
              ? (part as { text: string }).text
              : '',
          )
          .join('')
          .trim();
        if (joined.length > 0) {
          return joined;
        }
      }
      this.logger.warn(
        JSON.stringify({
          event: 'AI_PROVIDER_EMPTY_CHOICE_CONTENT',
          provider: 'openai',
          model: response.model ?? null,
          finishReason: firstChoice?.finish_reason ?? null,
          contentType: typeof msg?.content,
          usage: response.usage ?? null,
        }),
      );
    }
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
