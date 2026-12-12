import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Queue, Worker } from 'bullmq';
import {
  BuildArtifactDispatcher,
  BuildArtifactService,
} from '../application/build-artifact.service';

export const BUILD_ARTIFACT_QUEUE = 'build-artifact';

interface BuildArtifactJobData {
  artifactId: string;
  organizationId: string;
  projectId: string;
}

@Injectable()
export class BuildArtifactWorker implements BuildArtifactDispatcher, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BuildArtifactWorker.name);
  private queue: Queue<BuildArtifactJobData> | null = null;
  private worker: Worker<BuildArtifactJobData> | null = null;
  private staleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly moduleRef: ModuleRef,
  ) {}

  private getBuildArtifactsService(): BuildArtifactService {
    return this.moduleRef.get(BuildArtifactService, { strict: false });
  }

  async onModuleInit(): Promise<void> {
    const redisHost = this.config.get<string>('REDIS_HOST');
    if (!redisHost) {
      this.logger.log(
        'REDIS_HOST not configured; build artifact worker using bounded in-process fallback.',
      );
      return;
    }

    const redisPort = Number(this.config.get<number>('REDIS_PORT') ?? 6379);
    const redisPassword = this.config.get<string>('REDIS_PASSWORD') || undefined;
    const connection = {
      host: redisHost,
      port: redisPort,
      password: redisPassword,
      maxRetriesPerRequest: null,
      lazyConnect: true,
    };

    try {
      this.queue = new Queue<BuildArtifactJobData>(BUILD_ARTIFACT_QUEUE, {
        connection,
        defaultJobOptions: {
          attempts: 2,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 200 },
        },
      });

      const workerEnabled =
        this.config.get<boolean>('BUILD_WORKER_ENABLED') ||
        this.config.get<boolean>('CONVERSION_WORKER_ENABLED');
      if (workerEnabled) {
        const concurrency = Number(this.config.get<number>('BUILD_WORKER_CONCURRENCY') ?? 1);
        this.worker = new Worker<BuildArtifactJobData>(
          BUILD_ARTIFACT_QUEUE,
          async (job) => {
            await this.getBuildArtifactsService().executeBuild(job.data.artifactId);
          },
          { connection, concurrency },
        );

        this.worker.on('error', (err) => {
          this.logger.warn(`Build artifact worker error: ${err.message}`);
        });
      }

      const timeoutMs = Number(this.config.get<number>('BUILD_JOB_TIMEOUT_MS') ?? 300_000);
      const recoverStale = () => {
        void this.getBuildArtifactsService()
          .failStaleBuilds(timeoutMs + 30_000)
          .catch(() => undefined);
      };
      recoverStale();
      this.staleTimer = setInterval(recoverStale, 60_000);
      this.staleTimer.unref();
    } catch (err) {
      this.logger.warn(`Failed to initialize build artifact queue: ${(err as Error).message}`);
    }
  }

  async enqueue(artifactId: string, organizationId: string, projectId: string): Promise<void> {
    if (!this.queue) {
      throw new Error('Build artifact queue is not initialized');
    }
    await this.queue.add(
      'build-artifact',
      { artifactId, organizationId, projectId },
      { jobId: `build-${artifactId}` },
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.staleTimer) clearInterval(this.staleTimer);
    await this.worker?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
  }
}
