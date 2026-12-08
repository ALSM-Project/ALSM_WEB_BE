import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import {
  ConversionDelivery,
  ConversionPriority,
  ConversionQueueHealth,
  ConversionQueuePort,
} from '../domain/conversion-job.types';

export const CONVERSION_QUEUE_NAME = 'conversion';
export const CONVERSION_QUEUE_READY_TIMEOUT_MS = 3000;
export type ConversionQueuePayload = ConversionDelivery | { deliveries: ConversionDelivery[] };
export const BULLMQ_PRIORITY: Record<ConversionPriority, number> = {
  [ConversionPriority.HIGH]: 1,
  [ConversionPriority.NORMAL]: 5,
  [ConversionPriority.LOW]: 10,
};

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
  ): Promise<void> {
    return this.add(`${conversionJobId}-${executionGeneration}`, priority, {
      conversionJobId,
      executionGeneration,
    });
  }

  async enqueueBatch(
    id: string,
    priority: ConversionPriority,
    deliveries: ConversionDelivery[],
  ): Promise<void> {
    return this.add(id, priority, { deliveries });
  }

  private async add(
    id: string,
    priority: ConversionPriority,
    payload: ConversionQueuePayload,
  ): Promise<void> {
    if (!this.queue || !this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      throw new Error(
        'Conversion queue is not configured (CONVERSION_WORKER_ENABLED is not enabled)',
      );
    }
    // Bound readiness separately: BullMQ awaits its first connection before it
    // issues a command, so commandTimeout alone cannot bound a cold start.
    await this.waitForReady(this.queue);
    await this.queue.add('execute-conversion', payload, {
      jobId: id,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      priority: BULLMQ_PRIORITY[priority],
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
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
