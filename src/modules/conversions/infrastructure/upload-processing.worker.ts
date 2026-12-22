import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import {
  UploadProcessingDispatcher,
  UploadSessionService,
} from '../application/upload-session.service';

export const UPLOAD_PROCESSING_QUEUE_NAME = 'upload-processing';

interface UploadProcessingPayload {
  sessionId: string;
  projectId: string;
  organizationId: string;
  userId: string;
}

@Injectable()
export class UploadProcessingWorker
  implements UploadProcessingDispatcher, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(UploadProcessingWorker.name);
  private queue?: Queue<UploadProcessingPayload>;
  private worker?: Worker<UploadProcessingPayload>;
  private recoveryTimer?: NodeJS.Timeout;
  private readonly activeByOrg = new Map<string, number>();

  constructor(
    private readonly config: ConfigService,
    private readonly moduleRef: ModuleRef,
  ) {
    if (this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      const connection = {
        host: this.config.getOrThrow('REDIS_HOST'),
        port: this.config.getOrThrow<number>('REDIS_PORT'),
        password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        maxRetriesPerRequest: 1,
        connectTimeout: 3000,
        commandTimeout: 5000,
        enableOfflineQueue: false,
      };
      this.queue = new Queue(UPLOAD_PROCESSING_QUEUE_NAME, { connection });
      this.queue.on('error', (error) => {
        this.logger.warn(`Upload processing Redis queue error: ${String(error)}`);
      });
    }
  }

  onModuleInit(): void {
    if (!this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      return;
    }
    this.worker = new Worker<UploadProcessingPayload>(
      UPLOAD_PROCESSING_QUEUE_NAME,
      (job) => this.processJob(job),
      {
        concurrency: 2,
        lockDuration: 60000,
        connection: {
          host: this.config.getOrThrow('REDIS_HOST'),
          port: this.config.getOrThrow<number>('REDIS_PORT'),
          password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        },
      },
    );
    this.worker.on('error', (error) => {
      this.logger.warn(`Upload processing worker error: ${String(error)}`);
    });

    const recover = () => {
      void this.reconcileStaleSessions().catch((err) => {
        this.logger.warn(`Upload session recovery failed: ${String(err)}`);
      });
    };
    recover();
    this.recoveryTimer = setInterval(recover, 60000);
    this.recoveryTimer.unref();
  }

  async enqueueFinalize(
    sessionId: string,
    projectId: string,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    if (!this.queue || !this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      return false;
    }
    try {
      await Promise.race([
        this.queue.waitUntilReady(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Redis ready timeout')), 3000),
        ),
      ]);
      const activeForOrg = this.activeByOrg.get(organizationId) ?? 0;
      const priority = 1 + activeForOrg * 10;
      await this.queue.add(
        'finalize-upload-session',
        { sessionId, projectId, organizationId, userId },
        {
          jobId: `upload-finalize-${sessionId}`,
          priority,
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: 500,
          removeOnFail: 1000,
        },
      );
      return true;
    } catch (error) {
      this.logger.warn(`Failed to enqueue upload finalize for ${sessionId}: ${String(error)}`);
      return false;
    }
  }

  private getSessionsService(): UploadSessionService {
    return this.moduleRef.get(UploadSessionService, { strict: false });
  }

  private async processJob(job: Job<UploadProcessingPayload>): Promise<void> {
    const { sessionId, projectId, organizationId, userId } = job.data;
    if (!sessionId || !projectId || !organizationId || !userId) {
      throw new UnrecoverableError('Invalid upload processing job payload');
    }
    this.activeByOrg.set(organizationId, (this.activeByOrg.get(organizationId) ?? 0) + 1);
    try {
      await this.getSessionsService().processSessionBackground(
        sessionId,
        projectId,
        organizationId,
        userId,
      );
    } finally {
      const next = (this.activeByOrg.get(organizationId) ?? 1) - 1;
      if (next <= 0) this.activeByOrg.delete(organizationId);
      else this.activeByOrg.set(organizationId, next);
    }
  }

  private async reconcileStaleSessions(): Promise<void> {
    const sessions = this.getSessionsService();
    const staleBefore = new Date(Date.now() - 45000);
    const stale = await sessions.listStaleProcessingSessions(staleBefore);
    for (const session of stale) {
      const enqueued = await this.enqueueFinalize(
        session.sessionId,
        session.projectId.toString(),
        session.organizationId.toString(),
        session.createdBy.toString(),
      );
      if (!enqueued) {
        await sessions.processSessionBackground(
          session.sessionId,
          session.projectId.toString(),
          session.organizationId.toString(),
          session.createdBy.toString(),
        );
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    await this.worker?.close().catch(() => {});
    await this.queue?.close().catch(() => {});
  }
}
