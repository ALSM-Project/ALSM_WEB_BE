import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import type {
  DataMigrationQueueHealth,
  DataMigrationQueuePort,
} from '../domain/data-migration.types';

export const DATA_MIGRATION_QUEUE_NAME = 'data-migration';
const READY_TIMEOUT_MS = 3000;

@Injectable()
export class BullMqDataMigrationQueue implements DataMigrationQueuePort, OnModuleDestroy {
  private readonly logger = new Logger(BullMqDataMigrationQueue.name);
  private queue?: Queue<{ jobId: string; executionGeneration: number }>;

  constructor(private readonly config: ConfigService) {
    if (this.isQueueEnabled()) {
      this.queue = new Queue(DATA_MIGRATION_QUEUE_NAME, {
        connection: {
          host: config.getOrThrow('REDIS_HOST'),
          port: config.getOrThrow<number>('REDIS_PORT'),
          password: config.get<string>('REDIS_PASSWORD') || undefined,
          maxRetriesPerRequest: 1,
          connectTimeout: 3000,
          commandTimeout: 5000,
          enableOfflineQueue: false,
        },
      });
      this.queue.on('error', (err) => {
        this.logger.warn(`Redis connection error on data-migration queue: ${String(err)}`);
      });
    }
  }

  private isQueueEnabled(): boolean {
    return Boolean(
      this.config.get<boolean>('DATA_MIGRATION_WORKER_ENABLED') ??
        this.config.get<boolean>('CONVERSION_WORKER_ENABLED'),
    );
  }

  private async waitForReady(queue: Queue): Promise<void> {
    await Promise.race([
      queue.waitUntilReady(),
      new Promise<never>((_res, rej) =>
        setTimeout(() => rej(new Error('Data migration Redis connection timed out')), READY_TIMEOUT_MS),
      ),
    ]);
  }

  async enqueue(jobId: string, executionGeneration = 0): Promise<void> {
    if (!this.queue || !this.isQueueEnabled()) {
      throw new Error(
        'Data migration queue is not configured (set CONVERSION_WORKER_ENABLED=true or DATA_MIGRATION_WORKER_ENABLED=true)',
      );
    }
    await this.waitForReady(this.queue);
    await this.queue.add(
      'transform-vsam-data',
      { jobId, executionGeneration },
      {
        jobId: `${jobId}-${executionGeneration}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: 2000,
      },
    );
  }

  async getHealth(): Promise<DataMigrationQueueHealth> {
    const workerEnabled = this.isQueueEnabled();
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
      return {
        workerEnabled,
        queueConnected: true,
        workerAvailable: workers.length > 0,
        workerCount: workers.length,
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
        checkedAt,
      };
    } catch {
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
  }

  async onModuleDestroy(): Promise<void> {
    if (this.queue) {
      await this.queue.close().catch(() => undefined);
    }
  }
}
