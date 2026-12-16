import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { ValidationQueueCapacityError, ValidationQueueJob, ValidationQueuePort } from '../domain/validation-queue.port';

export const VALIDATION_QUEUE_NAME = 'ai-validation';
export const VALIDATION_JOB_NAME = 'execute-ai-validation';
const DISPATCH_PREFIX = 'alsm:{ai-dispatch-v1}:';
const ACTIVE_LEASE_MS = 45_000;

// Like conversion, rank reflects how many deliveries a tenant already has in the queue.
// Registration and the capacity checks share one Redis operation across producers.
const ADMIT = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
for i = 1, 2 do redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now) end
local rank = redis.call('ZCARD', KEYS[2])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then return math.max(0, rank - 1) end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) or rank >= tonumber(ARGV[3]) then return -1 end
for i = 1, 2 do
  redis.call('ZADD', KEYS[i], now + tonumber(ARGV[4]), ARGV[1])
  redis.call('PEXPIRE', KEYS[i], tonumber(ARGV[4]) + 1000)
end
return rank
`;

const ACQUIRE = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]) + 1000)
return 1
`;

const RELEASE = `
for i = 1, #KEYS do redis.call('ZREM', KEYS[i], ARGV[1]) end
return 1
`;
const RENEW = `
local t = redis.call('TIME')
if redis.call('ZADD', KEYS[1], 'XX', 'CH', t[1]*1000+math.floor(t[2]/1000)+ARGV[2], ARGV[1]) == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2]+1000)
end
return 1
`;

@Injectable()
export class BullMqValidationQueue implements ValidationQueuePort, OnModuleDestroy {
  private readonly queue: Queue<ValidationQueueJob>;
  private registered = false;

  constructor(private readonly config: ConfigService) {
    this.queue = new Queue(VALIDATION_QUEUE_NAME, {
      connection: {
        host: this.config.getOrThrow<string>('REDIS_HOST'),
        port: this.config.getOrThrow<number>('REDIS_PORT'),
        password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        maxRetriesPerRequest: 1,
        connectTimeout: 3000,
        commandTimeout: 5000,
      },
    });
  }

  async enqueue(job: ValidationQueueJob): Promise<void> {
    const client = await this.redis();
    const rank = await client.runCommand('alsmAiAdmit', [
      ...this.pendingKeys(job), job.validationRunId,
      this.config.get<number>('VALIDATION_GLOBAL_PENDING_LIMIT') ?? 10_000,
      this.config.get<number>('VALIDATION_ORG_PENDING_LIMIT') ?? 2_000,
      this.maxJobAgeMs(),
    ]) as number;
    if (rank < 0) throw new ValidationQueueCapacityError();
    await this.queue.add(VALIDATION_JOB_NAME, job, {
      jobId: job.validationRunId,
      attempts: this.config.getOrThrow<number>('VALIDATION_JOB_ATTEMPTS'),
      backoff: {
        type: 'exponential',
        delay: this.config.getOrThrow<number>('VALIDATION_JOB_BACKOFF_MS'),
        jitter: 0.25,
      },
      priority: 2 + Math.min(rank, 10_000),
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    });
  }

  async setGlobalConcurrency(): Promise<void> {
    await this.awaitReady();
    await this.queue.setGlobalConcurrency(this.config.get<number>('VALIDATION_GLOBAL_CONCURRENCY') ?? 8);
  }

  async assertAdmissionAvailable(): Promise<void> {
    const client = await this.redis();
    await client.get(`${DISPATCH_PREFIX}pending-health`);
  }

  async getDelivery(job: ValidationQueueJob, ageMs: number): Promise<string> {
    await this.awaitReady();
    const delivery = await this.queue.getJob(job.validationRunId);
    if (!delivery) return 'missing';
    const state = await delivery.getState();
    const maxWait = this.config.get<number>('VALIDATION_FAIR_PROMOTE_AFTER_MS') ?? 300_000;
    if (state === 'prioritized' && ageMs >= maxWait && delivery.opts.priority !== 1) {
      await delivery.changePriority({ priority: 1 }).catch(() => undefined);
    }
    return state;
  }

  async completeAdmission(job: ValidationQueueJob): Promise<void> {
    const client = await this.redis();
    await client.runCommand('alsmAiRelease', [...this.pendingKeys(job), job.validationRunId]);
  }

  async acquireTenantSlot(organizationId: string): Promise<(() => Promise<void>) | undefined> {
    const client = await this.redis();
    const key = `${DISPATCH_PREFIX}active:${organizationId}`;
    const member = randomUUID();
    const acquired = await client.runCommand('alsmAiAcquire', [key, member,
      this.config.get<number>('VALIDATION_ORG_ACTIVE_LIMIT') ?? 2, ACTIVE_LEASE_MS]);
    if (!acquired) return undefined;
    const renew = setInterval(() => {
      void client.runCommand('alsmAiRenew', [key, member, ACTIVE_LEASE_MS]).catch(() => undefined);
    }, 10_000);
    renew.unref();
    return async () => {
      clearInterval(renew);
      await client.runCommand('alsmAiUnlock', [key, member]);
    };
  }

  maxJobAgeMs(): number {
    return this.config.get<number>('VALIDATION_MAX_JOB_AGE_MS') ?? 10_800_000;
  }

  private pendingKeys(job: ValidationQueueJob): [string, string] {
    return [`${DISPATCH_PREFIX}pending`, `${DISPATCH_PREFIX}pending:${job.organizationId}`];
  }

  private async redis() {
    const client = await this.awaitReady();
    if (!this.registered) {
      client.defineCommand('alsmAiAdmit', { numberOfKeys: 2, lua: ADMIT });
      client.defineCommand('alsmAiRelease', { numberOfKeys: 2, lua: RELEASE });
      client.defineCommand('alsmAiUnlock', { numberOfKeys: 1, lua: RELEASE });
      client.defineCommand('alsmAiAcquire', { numberOfKeys: 1, lua: ACQUIRE });
      client.defineCommand('alsmAiRenew', { numberOfKeys: 1, lua: RENEW });
      this.registered = true;
    }
    return client;
  }

  private async awaitReady() {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.queue.waitUntilReady(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('AI queue connection timed out')), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
