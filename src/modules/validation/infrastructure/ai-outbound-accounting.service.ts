import { HttpException, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection } from '@nestjs/mongoose';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { Connection } from 'mongoose';
import { AiRateLimitExceededError } from '../application/ai-rate-limit.error';
import { ValidationExecutionError } from '../domain/validation-execution.error';
import { retryAfterMs } from './gemini-retry-policy';

type Provider = 'gemini' | 'openai';

interface OutboundScope {
  organizationId: string;
  projectId: string;
  validationRunId?: string;
  operation: string;
  provider: string;
  model: string;
  authorize: () => Promise<unknown>;
  claim?: () => Promise<(() => Promise<boolean>) | undefined>;
}

const scope = new AsyncLocalStorage<OutboundScope & { attempts: number }>();

export function withAiOutboundScope<T>(input: OutboundScope, execute: () => Promise<T>): Promise<T> {
  return scope.run({ ...input, attempts: 0 }, execute);
}

export function isAiOutboundControlError(error: unknown): boolean {
  return error instanceof HttpException || error instanceof ValidationExecutionError;
}

export function captureAiUsage(response: Response, capture: (data: unknown) => void): Promise<Response> {
  if (!response.ok) return Promise.resolve(response);
  return response.clone().json().then(capture, () => undefined).then(() => response);
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const SEND_CLOCK_MARGIN_MS = 250;
const PREFIX = 'alsm:{ai-quota-v1}:';
const QUOTA_EPOCH = `${PREFIX}initialized`;
const profileLimits = [
  'projectRpm', 'modelRpm', 'inputTpm', 'concurrency', 'maxOutputTokens',
  'globalDailyMicroUsd', 'orgDailyMicroUsd', 'inputMicroUsdPerMillion',
  'outputMicroUsdPerMillion',
] as const;

type ApprovedProfile = Record<(typeof profileLimits)[number], number> & {
  provider: Provider;
  model: string;
  project: string;
  approvalReference: string;
  dataRegion: string;
  retentionPolicyReference: string;
  requestsPerDay?: number;
};

/** Published paid-tier prices in micro USD per million tokens; check them when the model changes. */
const DEMO_PRICES: Record<string, { input: number; output: number }> = {
  'gemini-3.5-flash-lite': { input: 300_000, output: 2_500_000 },
};

/**
 * Local demos set AI_DEMO_MODE=true instead of the full profile. It is ignored outside development.
 * Consent, entitlements and rate limits still apply. A free-tier key is never charged; the daily cap
 * only matters if the key has billing enabled.
 */
const DEMO_DAILY_MICRO_USD = 20_000_000;

/**
 * AI_MODEL_PRICES="model:inputUsdPer1M:outputUsdPer1M,..." gives the real price of each model, so the cost
 * reserved against the daily budget reflects what the gateway bills instead of a costly default.
 */
function configuredModelPrice(config: ConfigService, model: string): { input: number; output: number } | undefined {
  const raw = config.get<string>('AI_MODEL_PRICES');
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  for (const entry of raw.split(',')) {
    const [name, input, output] = entry.trim().split(':');
    const inUsd = Number(input);
    const outUsd = Number(output);
    if (name === model && Number.isFinite(inUsd) && Number.isFinite(outUsd) && inUsd >= 0 && outUsd >= 0) {
      return { input: Math.round(inUsd * 1_000_000), output: Math.round(outUsd * 1_000_000) };
    }
  }
  return undefined;
}

function demoProfile(config: ConfigService, provider: string, model: string): ApprovedProfile | undefined {
  const price = DEMO_PRICES[model];
  if (config.get<boolean>('AI_DEMO_MODE') !== true || provider !== 'gemini' || !price ||
      config.get<string>('NODE_ENV') !== 'development' ||
      (config.get<string>('APP_ENV') ?? 'development') !== 'development') return undefined;
  return {
    provider, model, project: 'local-demo',
    approvalReference: 'AI_DEMO_MODE', dataRegion: 'not specified (demo)',
    retentionPolicyReference: 'not specified (demo)',
    // Input is estimated in bytes, so this is roughly 250,000 real tokens a minute.
    projectRpm: 10, modelRpm: 10, inputTpm: 1_000_000, concurrency: 2, maxOutputTokens: 16_384,
    globalDailyMicroUsd: DEMO_DAILY_MICRO_USD, orgDailyMicroUsd: DEMO_DAILY_MICRO_USD,
    inputMicroUsdPerMillion: price.input, outputMicroUsdPerMillion: price.output,
  };
}

function defaultPrivacyApprovedProfile(
  config: ConfigService,
  provider: string,
  model: string,
): ApprovedProfile | undefined {
  if (
    config.get<boolean>('AI_VALIDATION_ENABLED') !== true ||
    config.get<boolean>('AI_PROVIDER_PRIVACY_APPROVED') !== true ||
    (provider !== 'gemini' && provider !== 'openai') ||
    !model?.trim()
  ) {
    return undefined;
  }
  const apiKey =
    provider === 'gemini'
      ? config.get<string>('GEMINI_API_KEY')
      : config.get<string>('OPENAI_API_KEY');
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    return undefined;
  }
  const price = configuredModelPrice(config, model) ?? DEMO_PRICES[model] ?? { input: 300_000, output: 2_500_000 };
  const configuredOrgRpm = Number(config.get<number>('AI_RATE_LIMIT_MAX_PER_MIN'));
  const safeRpm = Number.isSafeInteger(configuredOrgRpm) && configuredOrgRpm >= 1
    ? Math.max(configuredOrgRpm, 60)
    : 60;
  const configuredConcurrency = Number(config.get<number>('AI_OUTBOUND_CONCURRENCY'));
  const safeConcurrency = Number.isSafeInteger(configuredConcurrency) && configuredConcurrency >= 1
    ? Math.min(configuredConcurrency, 32)
    : 8;
  // The input estimate is a UTF-8 byte bound, so one large COBOL/Java prompt reserves ~140k tokens and the
  // default 1M/min lets only ~7 requests through per minute. Raise AI_INPUT_TPM to the provider's real limit.
  const configuredTpm = Number(config.get<number>('AI_INPUT_TPM'));
  const safeTpm = Number.isSafeInteger(configuredTpm) && configuredTpm >= 1 ? configuredTpm : 1_000_000;
  // Daily spend guards, in whole USD. Cost is reserved from a byte-based input estimate plus the full
  // maxOutputTokens, so a large validation reserves ~$0.1 even when the real bill is far lower.
  const usd = (key: string, fallback: number): number => {
    const value = Number(config.get<number>(key));
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1_000_000) : fallback;
  };
  return {
    provider,
    model,
    project: 'alsm-default',
    approvalReference: 'PLATFORM_PRIVACY_APPROVED',
    dataRegion: 'global',
    retentionPolicyReference: 'enterprise-zero-retention',
    projectRpm: safeRpm,
    modelRpm: safeRpm,
    inputTpm: safeTpm,
    concurrency: safeConcurrency,
    maxOutputTokens: 16_384,
    globalDailyMicroUsd: usd('AI_GLOBAL_DAILY_BUDGET_USD', 100_000_000),
    orgDailyMicroUsd: usd('AI_ORG_DAILY_BUDGET_USD', DEMO_DAILY_MICRO_USD),
    inputMicroUsdPerMillion: price.input,
    outputMicroUsdPerMillion: price.output,
  };
}

/** Admission and transport use the same approved project/model identity. */
export function approvedAiProfile(config: ConfigService, provider: string, model: string): ApprovedProfile {
  let profile: ApprovedProfile | undefined;
  try {
    const approved = config.get<string>('AI_APPROVED_PROVIDER_PROFILE');
    profile = approved
      ? JSON.parse(approved) ?? undefined
      : demoProfile(config, provider, model) ?? defaultPrivacyApprovedProfile(config, provider, model);
  } catch {
    // Invalid JSON must have the same public outcome as missing approval.
  }
  if (!profile || profile.provider !== provider || profile.model !== model ||
      typeof profile.project !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(profile.project) ||
      [profile.approvalReference, profile.dataRegion, profile.retentionPolicyReference].some(
        (value) => typeof value !== 'string' || !value.trim() || value.length > 160,
      ) ||
      profileLimits.some((key) => !Number.isSafeInteger(profile[key]) || profile[key] < 1 ||
        profile[key] > 1_000_000_000) ||
      (profile.requestsPerDay !== undefined &&
        (!Number.isSafeInteger(profile.requestsPerDay) || profile.requestsPerDay < 1 ||
          profile.requestsPerDay > 1_000_000))) {
    throw new ServiceUnavailableException({
      code: 'AI_PROVIDER_PROFILE_UNAPPROVED',
      message: 'AI provider quota and spending limits have not been approved',
    });
  }
  return profile;
}

// Every quota key shares one hash slot. Counts and weighted limits are evaluated
// atomically using Redis time. The last key is shared by the project's leases.
const RESERVE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-2, 0} end
local nowParts = redis.call('TIME')
local now = nowParts[1] * 1000 + math.floor(nowParts[2] / 1000)
local id = ARGV[1]
local wait = 0
for i = 2, #KEYS do
  local offset = 2 + (i - 2) * 3
  local duration, cap, weight = tonumber(ARGV[offset]), tonumber(ARGV[offset + 1]), tonumber(ARGV[offset + 2])
  if weight > cap then return {-1, 0} end
  local events = KEYS[i]
  local cutoff = i == #KEYS and now or now - duration
  if weight == 0 or (weight == 1 and (string.match(events, ':rpm$') or i == #KEYS or string.match(events, ':rpd$'))) then
    redis.call('ZREMRANGEBYSCORE', events, '-inf', cutoff)
    if redis.call('ZCARD', events) >= cap then
      local next = redis.call('ZRANGE', events, 0, 0, 'WITHSCORES')
      wait = math.max(wait, tonumber(next[2]) + (i == #KEYS and 0 or duration) - now)
    end
  else
    local used = tonumber(redis.call('GET', events .. ':sum') or '0')
    local expired = redis.call('ZRANGEBYSCORE', events, '-inf', cutoff)
    for _, entry in ipairs(expired) do used = used - tonumber(string.match(entry, ':(%d+)$')) end
    if #expired > 0 then
      redis.call('ZREMRANGEBYSCORE', events, '-inf', cutoff)
      redis.call('PSETEX', events .. ':sum', duration + 1000, math.max(used, 0))
    end
    if used + weight > cap then
      local next = redis.call('ZRANGE', events, 0, 0, 'WITHSCORES')
      wait = math.max(wait, tonumber(next[2]) + duration - now)
    end
  end
end
if wait > 0 then return {0, wait} end
for i = 2, #KEYS do
  local offset = 2 + (i - 2) * 3
  local duration, weight = tonumber(ARGV[offset]), tonumber(ARGV[offset + 2])
  local events = KEYS[i]
  local leased = i == #KEYS
  redis.call('ZADD', events, leased and (now + duration) or now, id .. ':' .. weight)
  redis.call('PEXPIRE', events, duration + 1000)
  if not (leased or string.match(events, ':rpm$') or string.match(events, ':rpd$')) then
    redis.call('INCRBY', events .. ':sum', weight)
    redis.call('PEXPIRE', events .. ':sum', duration + 1000)
  end
end
return {1, now}
`;

// Extend each reservation through the actual dispatch interval. An expired reservation
// cannot be revived because another process may already have consumed the capacity.
const ACTIVATE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
for i = 1, #KEYS do
  local index = (i - 1) * 2 + 2
  local duration, weight = tonumber(ARGV[index]), ARGV[index + 1]
  local score = redis.call('ZSCORE', KEYS[i], ARGV[1] .. ':' .. weight)
  if not score or tonumber(score) <= (i == #KEYS and now or now - duration) then return 0 end
end
for i = 1, #KEYS do
  local index = (i - 1) * 2 + 2
  local duration, weight = tonumber(ARGV[index]), ARGV[index + 1]
  redis.call('ZADD', KEYS[i], 'XX', i == #KEYS and now + duration or now, ARGV[1] .. ':' .. weight)
  redis.call('PEXPIRE', KEYS[i], duration + 1000)
  if redis.call('EXISTS', KEYS[i] .. ':sum') == 1 then
    redis.call('PEXPIRE', KEYS[i] .. ':sum', duration + 1000)
  end
end
return 1
`;

const RELEASE_UNSENT = `
for i = 1, #KEYS do
  local weight = ARGV[i + 1]
  if redis.call('ZREM', KEYS[i], ARGV[1] .. ':' .. weight) == 1 and
      redis.call('EXISTS', KEYS[i] .. ':sum') == 1 then
    redis.call('DECRBY', KEYS[i] .. ':sum', weight)
  end
end
return 1
`;

const COOLDOWN = `
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('PSETEX', KEYS[1], ARGV[1], '1')
end
return 1
`;

@Injectable()
export class AiOutboundAccountingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiOutboundAccountingService.name);
  private redis?: Redis;
  private ledgerUnavailable = false;

  constructor(
    private readonly config: ConfigService,
    @InjectConnection() private readonly database: Connection,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.config.get<boolean>('AI_VALIDATION_ENABLED')) return;
    const attempts = this.database.collection('aioutboundattempts');
    const days = this.config.get<number>('AI_USAGE_RETENTION_DAYS') ?? 90;
    try {
      await attempts.createIndex({ requestAt: 1 }, { expireAfterSeconds: days * 86_400 });
      await attempts.createIndex({ attemptId: 1 }, { unique: true });
      await attempts.createIndex({ projectId: 1, requestAt: -1 });
    } catch {
      this.ledgerUnavailable = true;
      this.logger.warn('AI outbound usage indexes could not be verified');
    }
  }

  async send(
    provider: Provider,
    model: string,
    init: RequestInit,
    send: (init: RequestInit, capture: (data: unknown) => void) => Promise<Response>,
  ): Promise<Response> {
    if (this.ledgerUnavailable) {
      throw new ValidationExecutionError('AI_USAGE_UNAVAILABLE', 'AI usage tracking is unavailable', false);
    }
    const context = scope.getStore();
    const fallbackModels =
      provider === 'openai'
        ? `${this.config.get<string>('OPENAI_FALLBACK_MODELS') ?? ''},${this.config.get<string>('OPENAI_MODEL_POOL') ?? ''}`
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
    const modelAuthorized =
      context && (context.model === model || fallbackModels.includes(model));
    if (!context || context.provider !== provider || !modelAuthorized) {
      throw new ValidationExecutionError('AI_OUTBOUND_POLICY_REQUIRED', 'AI gateway authorization is required', false);
    }
    await context.authorize();
    const profile = approvedAiProfile(this.config, provider, model);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (provider === 'gemini') {
      body.generationConfig = { ...(body.generationConfig as object), maxOutputTokens: profile.maxOutputTokens };
    } else {
      body.max_output_tokens = profile.maxOutputTokens;
    }
    const serialized = JSON.stringify(body);
    // A deliberately conservative UTF-8 byte bound plus protocol/prompt overhead.
    const inputEstimate = Buffer.byteLength(serialized, 'utf8') + 256;
    const reservedCost = Math.ceil(
      (inputEstimate * profile.inputMicroUsdPerMillion +
        profile.maxOutputTokens * profile.outputMicroUsdPerMillion) / 1_000_000,
    );
    const orgRpm = this.config.get<number>('AI_RATE_LIMIT_MAX_PER_MIN') ?? 20;
    const account = `${PREFIX}${provider}:${profile.project}`;
    const cooldownKey = `${account}:cooldown`;
    const lease = `${account}:active`;
    const id = randomUUID();
    const dimensions: Array<[string, number, number, number]> = [
      [`${PREFIX}org:${context.organizationId}:rpm`, this.minuteMs(), orgRpm, 1],
      [`${account}:rpm`, this.minuteMs(), profile.projectRpm, 1],
      [`${account}:${model}:rpm`, this.minuteMs(), profile.modelRpm, 1],
      [`${account}:${model}:tpm`, this.minuteMs(), profile.inputTpm, inputEstimate],
      [`${PREFIX}daily-cost`, DAY + SEND_CLOCK_MARGIN_MS, profile.globalDailyMicroUsd, reservedCost],
      [`${PREFIX}org:${context.organizationId}:daily-cost`, DAY + SEND_CLOCK_MARGIN_MS, profile.orgDailyMicroUsd, reservedCost],
    ];
    if (profile.requestsPerDay !== undefined) {
      dimensions.push([`${account}:rpd`, DAY + SEND_CLOCK_MARGIN_MS, profile.requestsPerDay, 1]);
    }
    dimensions.push([lease, (this.config.get<number>('AI_TIMEOUT_MS') ?? 60_000) + 15_000, profile.concurrency, 1]);
    const attempts = this.database.collection('aioutboundattempts');
    let outcome: [number, number];
    try {
      const reserve = () => this.client().eval(
        RESERVE, dimensions.length + 1, QUOTA_EPOCH, ...dimensions.map(([key]) => key),
        id, ...dimensions.flatMap(([, ...limits]) => limits),
      ) as Promise<[number, number]>;
      const cooldown = await this.client().pttl(cooldownKey);
      outcome = cooldown > 0 ? [0, cooldown] : await reserve();
      if (outcome[0] === -2) {
        const sharedRecoveryDisabled =
          this.config.get<boolean>('VALIDATION_DISPATCH_RECOVERY_ENABLED') === false;
        const recent = sharedRecoveryDisabled
          ? null
          : await attempts.findOne({ requestAt: { $gt: new Date(Date.now() - DAY) } },
            { projection: { _id: 1 } });
        if (recent) {
          // A concurrent first request may have initialized the same epoch.
          outcome = await reserve();
          if (outcome[0] === -2) throw new Error('Quota state was lost while usage remained');
        } else {
          await this.client().set(QUOTA_EPOCH, '1', 'NX');
          outcome = await reserve();
        }
      }
    } catch {
      if (context.attempts === 0) {
        throw new AiRateLimitExceededError(orgRpm, Date.now() + 5000, true);
      }
      throw new ValidationExecutionError('AI_QUOTA_UNAVAILABLE', 'Shared AI quota is temporarily unavailable', false);
    }
    if (outcome[0] === -1) {
      throw new ValidationExecutionError('AI_REQUEST_EXCEEDS_BUDGET', 'AI request exceeds the approved token or cost budget', false);
    }
    if (outcome[0] !== 1) {
      if (context.attempts > 0) {
        throw new ValidationExecutionError('AI_RETRY_QUOTA_UNAVAILABLE', 'AI retry was stopped by shared quota', false);
      }
      throw new AiRateLimitExceededError(orgRpm, Date.now() + Math.max(100, outcome[1]), true);
    }

    let response: Response | undefined;
    let usage: Record<string, number> = {};
    let persisted = false;
    let started = false;
    const at = new Date(outcome[1]);
    try {
      if (init.signal?.aborted) {
        throw new ValidationExecutionError('AI_PROVIDER_TIMEOUT', 'AI request expired before it could be sent', false);
      }
      await attempts.insertOne({
        attemptId: id, organizationId: context.organizationId, projectId: context.projectId,
        validationRunId: context.validationRunId, operation: context.operation, provider, model,
        providerProject: profile.project, attempt: context.attempts + 1, requestAt: at,
        estimatedInputTokens: inputEstimate, reservedCostMicroUsd: reservedCost,
        usageStatus: 'RESERVED',
      } as never, { writeConcern: { w: 'majority', j: true } });
      persisted = true;
      const releaseClaim = context.attempts === 0 ? await context.claim?.() : undefined;
      const activationStarted = performance.now();
      const active = await this.client().eval(ACTIVATE, dimensions.length, ...dimensions.map(([key]) => key),
        id, ...dimensions.flatMap(([, duration, , weight]) => [duration, weight])).catch(() => 0);
      if (active !== 1 || performance.now() - activationStarted > SEND_CLOCK_MARGIN_MS || init.signal?.aborted) {
        if (context.attempts === 0 && (!context.claim || await releaseClaim?.())) {
          throw new AiRateLimitExceededError(orgRpm, Date.now() + 300, true);
        }
        throw new ValidationExecutionError('AI_QUOTA_RESERVATION_EXPIRED', 'AI capacity could not be confirmed before sending', false);
      }
      context.attempts++;
      started = true;
      response = await send({ ...init, body: serialized }, (data) => { usage = this.usage(provider, data); });
      const retryAfter = retryAfterMs(response.headers?.get('Retry-After') ?? null, Date.now());
      if (response.status === 429 || (response.status === 503 && retryAfter !== undefined)) {
        await this.client().eval(COOLDOWN, 1, cooldownKey, Math.max(250, Math.min(retryAfter ?? 1000, 3600_000)))
          .catch(() => undefined);
      }
      return response;
    } finally {
      if (persisted) {
        const actualInput = usage.inputTokens;
        const actualOutput = usage.outputTokens;
        const reportCost = actualInput !== undefined && actualOutput !== undefined
          ? Math.ceil((actualInput * profile.inputMicroUsdPerMillion +
              actualOutput * profile.outputMicroUsdPerMillion) / 1_000_000)
          : undefined;
        await attempts.updateOne({ attemptId: id }, { $set: {
          ...usage, ...(reportCost === undefined ? {} : { reportedCostEstimateMicroUsd: reportCost }),
          durationMs: Math.max(0, Date.now() - at.getTime()),
          outcome: !started ? 'NOT_SENT' : response ? `HTTP_${response.status}` : 'UNCONFIRMED',
          usageStatus: !started ? 'NOT_SENT' : Object.keys(usage).length ? 'REPORTED' : 'UNKNOWN',
          ...(context.attempts > 1 ? { retry: true } : {}),
        } }).catch(() => this.logger.warn('AI attempt usage reconciliation write failed'));
      }
      if (!started) {
        await this.client().eval(RELEASE_UNSENT, dimensions.length, ...dimensions.map(([key]) => key),
          id, ...dimensions.map(([, , , weight]) => weight)).catch(() => undefined);
      } else {
        await this.client().zrem(lease, `${id}:1`).catch(() => undefined);
      }
    }
  }

  private usage(provider: Provider, data: unknown): Record<string, number> {
    if (!data || typeof data !== 'object') return {};
    const response = data as Record<string, unknown>;
    const usage = (provider === 'gemini' ? response.usageMetadata : response.usage) as
      Record<string, unknown> | undefined;
    if (!usage || typeof usage !== 'object') return {};
    const numeric = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value : undefined;
    const thinking = numeric(provider === 'gemini' ? usage.thoughtsTokenCount :
      (usage.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens);
    const input = numeric(provider === 'gemini' ? usage.promptTokenCount : usage.input_tokens);
    const output = numeric(provider === 'gemini' ? usage.candidatesTokenCount : usage.output_tokens);
    return {
      ...(input === undefined ? {} : { inputTokens: input }),
      ...(output === undefined ? {} : { outputTokens: output + (provider === 'gemini' ? thinking ?? 0 : 0) }),
      ...(thinking === undefined ? {} : { thinkingTokens: thinking }),
    };
  }

  private client(): Redis {
    if (!this.redis) {
      this.redis = new Redis({
        host: this.config.getOrThrow<string>('REDIS_HOST'),
        port: this.config.getOrThrow<number>('REDIS_PORT'),
        password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        commandTimeout: 2500, maxRetriesPerRequest: 0, connectTimeout: 2000, lazyConnect: true,
      });
      this.redis.on('error', () => this.logger.warn('AI quota Redis connection unavailable'));
    }
    return this.redis;
  }

  private minuteMs(): number {
    return MINUTE + SEND_CLOCK_MARGIN_MS;
  }

  async onModuleDestroy(): Promise<void> {
    this.redis?.disconnect();
  }
}
