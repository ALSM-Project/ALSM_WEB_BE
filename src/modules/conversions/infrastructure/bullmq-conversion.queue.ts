import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import {
  ConversionDelivery,
  ConversionEnqueueOptions,
  ConversionPriority,
  ConversionQueueHealth,
  ConversionQueuePort,
  LiveQueueDelivery,
} from '../domain/conversion-job.types';

export const CONVERSION_QUEUE_NAME = 'conversion';
export const CONVERSION_QUEUE_READY_TIMEOUT_MS = 3000;
export type ConversionQueuePayload = ConversionDelivery | { deliveries: ConversionDelivery[] };
/**
 * BullMQ serves the lowest priority number first and keeps FIFO order within one number.
 * Each tier owns a band; the organization's fairness rank moves a delivery down inside its
 * band, so every tenant's first waiting delivery runs before any tenant's second one.
 * Bands never overlap (rank is capped), so HIGH always precedes NORMAL, NORMAL precedes LOW,
 * and the largest value stays below BullMQ's 2^21 limit.
 */
export const BULLMQ_PRIORITY: Record<ConversionPriority, number> = {
  [ConversionPriority.HIGH]: 1,
  [ConversionPriority.NORMAL]: 100_000,
  [ConversionPriority.LOW]: 1_000_000,
};
export const MAX_FAIRNESS_RANK = 99_998;

export function conversionQueuePriority(priority: ConversionPriority, fairnessRank = 0): number {
  const rank = Math.min(MAX_FAIRNESS_RANK, Math.max(0, Math.trunc(fairnessRank) || 0));
  return BULLMQ_PRIORITY[priority] + rank;
}

/** Inverse of conversionQueuePriority, for monitoring. */
export function describeQueuePriority(value: number | undefined): {
  tier: ConversionPriority | 'UNKNOWN';
  fairnessRank: number;
} {
  if (!value) return { tier: 'UNKNOWN', fairnessRank: 0 };
  const tiers = [ConversionPriority.LOW, ConversionPriority.NORMAL, ConversionPriority.HIGH];
  const tier = tiers.find((candidate) => value >= BULLMQ_PRIORITY[candidate]);
  if (!tier) return { tier: 'UNKNOWN', fairnessRank: 0 };
  return { tier, fairnessRank: value - BULLMQ_PRIORITY[tier] };
}

@Injectable()
export class BullMqConversionQueue implements ConversionQueuePort, OnModuleDestroy {
  private readonly logger = new Logger(BullMqConversionQueue.name);
  private queue?: Queue<ConversionQueuePayload>;

  constructor(private readonly config: ConfigService) {
    // CONVERSION_WORKER_ENABLED is declared as Joi.boolean() in environment.validation.ts,
    // so ConfigService returns an actual boolean here, not the string 'true' from .env.
    // A strict `=== 'true'` check (as this used to be) is always false against a boolean,
    // which meant this.queue was NEVER initialized through the real app — every real
    // conversion request silently had nowhere to enqueue to. Confirmed by reproduction:
    // ConversionWorkerRunner's `!this.config.get<boolean>(...)` check (a truthy check, not
    // a string comparison) has always worked correctly, which is why the worker itself
    // looked fine while nothing ever reached it through this class.
    if (this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      this.queue = new Queue(CONVERSION_QUEUE_NAME, {
        connection: {
          host: config.getOrThrow('REDIS_HOST'),
          port: config.getOrThrow<number>('REDIS_PORT'),
          password: config.get<string>('REDIS_PASSWORD') || undefined,
          // HTTP producers must fail in bounded time when Redis is unavailable.
          maxRetriesPerRequest: 1,
          connectTimeout: 3000,
          commandTimeout: 5000,
          enableOfflineQueue: false,
        },
      });
      this.queue.on('error', (error) => {
        this.logger.warn(`Redis connection error: ${String(error)}`);
      });
    }
  }

  // A conversion job record is only useful once it's actually reachable by a worker — a job
  // stuck in Mongo as QUEUED with no matching BullMQ entry never gets processed and never
  // surfaces as an error, it just hangs forever. Swallowing this error used to do exactly
  // that (confirmed by reproduction: jobs sitting in Mongo as QUEUED with zero trace in
  // Redis). Let it propagate so the caller can fail the request instead.
  async enqueue(
    conversionJobId: string,
    priority: ConversionPriority,
    executionGeneration = 0,
    options?: ConversionEnqueueOptions,
  ): Promise<void> {
    return this.add(
      `${conversionJobId}-${executionGeneration}`,
      priority,
      { conversionJobId, executionGeneration },
      options,
    );
  }

  async enqueueBatch(
    id: string,
    priority: ConversionPriority,
    deliveries: ConversionDelivery[],
    options?: ConversionEnqueueOptions,
  ): Promise<void> {
    return this.add(id, priority, { deliveries }, options);
  }

  private async add(
    id: string,
    priority: ConversionPriority,
    payload: ConversionQueuePayload,
    options?: ConversionEnqueueOptions,
  ): Promise<void> {
    if (!this.queue || !this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      throw new Error(
        'Conversion queue is not configured (CONVERSION_WORKER_ENABLED is not enabled)',
      );
    }
    // Bound readiness separately: BullMQ awaits its first connection before it
    // issues a command, so commandTimeout alone cannot bound a cold start.
    await this.waitForReady(this.queue);
    const queuePriority = conversionQueuePriority(priority, options?.fairnessRank);
    await this.queue.add('execute-conversion', payload, {
      jobId: id,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      priority: queuePriority,
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
    const size = 'deliveries' in payload ? payload.deliveries.length : 1;
    this.logger.log(
      `[queue] ENQUEUED ${id} org=${options?.organizationId ?? '-'} programs=${size} ` +
        `tier=${priority} rank=${options?.fairnessRank ?? 0} bullPriority=${queuePriority}`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.queue) {
      try {
        await this.queue.close();
      } catch {
        // Ignore shutdown error if Redis is down
      }
    }
  }

  async listLiveOrder(limit: number): Promise<LiveQueueDelivery[]> {
    if (!this.queue) return [];
    await this.waitForReady(this.queue);
    const end = Math.max(0, limit - 1);
    const active = await this.queue.getActive(0, end);
    // Prioritized jobs come back in serving order (priority, then arrival); jobs without a
    // priority sit in the plain wait list and are served before them.
    const waiting = [
      ...(await this.queue.getWaiting(0, end)),
      ...(await this.queue.getPrioritized(0, end)),
    ];
    const toDelivery = (
      job: (typeof active)[number],
      state: LiveQueueDelivery['state'],
    ): LiveQueueDelivery | null => {
      if (!job?.id) return null;
      const deliveries = this.deliveriesOf(job.data);
      return {
        deliveryId: job.id,
        state,
        conversionJobIds: deliveries.map(({ conversionJobId }) => conversionJobId),
        ...describeQueuePriority(job.opts?.priority),
        queuePriority: job.opts?.priority ?? 0,
        enqueuedAt: job.timestamp ? new Date(job.timestamp).toISOString() : null,
        startedAt: job.processedOn ? new Date(job.processedOn).toISOString() : null,
      };
    };
    return [
      ...active.map((job) => toDelivery(job, 'RUNNING')),
      ...waiting.map((job) => toDelivery(job, 'WAITING')),
    ]
      .filter((delivery): delivery is LiveQueueDelivery => delivery !== null)
      .slice(0, limit);
  }

  private deliveriesOf(payload: ConversionQueuePayload | undefined): ConversionDelivery[] {
    if (!payload) return [];
    const list = 'deliveries' in payload ? payload.deliveries : [payload];
    return Array.isArray(list) ? list.filter((item) => item?.conversionJobId) : [];
  }

  async deliveryState(
    conversionJobId: string,
    executionGeneration: number,
    deliveryBatchId?: string,
  ): Promise<'pending' | 'terminal' | 'missing'> {
    if (!this.queue) throw new Error('Conversion queue is not configured');
    await this.waitForReady(this.queue);
    const job = await this.queue.getJob(
      deliveryBatchId ?? `${conversionJobId}-${executionGeneration}`,
    );
    if (!job) return 'missing';
    const state = await job.getState();
    if (state === 'unknown') return 'missing';
    return state === 'failed' || state === 'completed' ? 'terminal' : 'pending';
  }

  async getHealth(): Promise<ConversionQueueHealth> {
    const workerEnabled = Boolean(this.config.get<boolean>('CONVERSION_WORKER_ENABLED'));
    const checkedAt = new Date().toISOString();
    if (!workerEnabled || !this.queue) {
      return {
        workerEnabled,
        queueConnected: false,
        workerAvailable: false,
        workerCount: 0,
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        checkedAt,
      };
    }
    try {
      await this.waitForReady(this.queue);
      const [counts, workers] = await Promise.all([
        this.queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed'),
        this.queue.getWorkers().catch(() => []),
      ]);
      const workerCount = Array.isArray(workers) ? workers.length : 0;
      return {
        workerEnabled: true,
        queueConnected: true,
        workerAvailable: workerCount > 0,
        workerCount,
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
        checkedAt,
      };
    } catch {
      return {
        workerEnabled: true,
        queueConnected: false,
        workerAvailable: false,
        workerCount: 0,
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        checkedAt,
      };
    }
  }

  private async waitForReady(queue: Queue): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        queue.waitUntilReady(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Conversion queue Redis readiness timed out')),
            CONVERSION_QUEUE_READY_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
