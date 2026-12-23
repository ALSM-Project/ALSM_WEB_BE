import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, UnrecoverableError, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import {
  CONVERSION_ENGINE,
  CONVERSION_JOB_REPOSITORY,
  CONVERSION_QUEUE,
  ConversionDelivery,
  ConversionEngineInput,
  ConversionEngineOutput,
  ConversionEnginePort,
  ConversionJobRepository,
  ConversionJobStatus,
  ConversionQueuePort,
} from '../domain/conversion-job.types';
import { MAX_COBOL_BATCH_SIZE } from '../../../config/conversion-limits';
import { CONVERSION_QUEUE_NAME, ConversionQueuePayload } from './bullmq-conversion.queue';
import {
  SCREEN_REPOSITORY,
  ScreenRepository,
  ScreenStatus,
} from '../../screens/domain/screen.types';
import { CopybookDependencyBlockedError } from '../domain/copybook-dependency-blocked.error';
import { classifyConversionError } from '../domain/conversion-error-classifier';
import { NotificationsService } from '../../notifications/notifications.service';
import { ReadyToRunPrebuildService } from '../application/ready-to-run-prebuild.service';
import { TriggerAiValidationService } from '../../validation/application/trigger-ai-validation.service';

@Injectable()
export class ConversionWorkerRunner implements OnModuleDestroy {
  private readonly logger = new Logger(ConversionWorkerRunner.name);
  private worker?: Worker<ConversionQueuePayload>;
  private recoveryTimer?: NodeJS.Timeout;
  private recovery?: Promise<void>;
  private recoveryCursor?: string;
  private screenCursor?: string;

  constructor(
    private readonly config: ConfigService,
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly jobs: ConversionJobRepository,
    @Inject(CONVERSION_ENGINE) private readonly engine: ConversionEnginePort,
    @Inject(SCREEN_REPOSITORY) private readonly screens: ScreenRepository,
    @Inject(CONVERSION_QUEUE) private readonly queue: ConversionQueuePort,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly prebuild?: ReadyToRunPrebuildService,
    @Optional() private readonly triggerAiValidation?: TriggerAiValidationService,
  ) {}

  /** Best-effort: a screen's status is a UI convenience derived from its latest job, never the source of truth (the job record is) — a failure here must never fail the job itself. */
  private async syncScreenStatus(
    job: { screenId?: string; organizationId: string },
    status: ScreenStatus,
  ): Promise<void> {
    if (!job.screenId) return;
    try {
      await this.screens.updateStatus(job.screenId, job.organizationId, status);
    } catch (error) {
      this.logger.warn(
        `Failed to sync screen ${job.screenId} status to ${status}: ${String(error)}`,
      );
    }
  }

  /**
   * A screen reads PROCESSING while one of its jobs is queued or running, and nothing else
   * moves it out of there. When a job ends without the worker getting to report it (lost
   * delivery, stalled worker, crash), put the screen back to what its newest job says —
   * unless a newer job for it is still on its way.
   */
  private async settleScreen(job: {
    projectId: string;
    screenId?: string;
    organizationId: string;
  }): Promise<void> {
    if (!job.screenId) return;
    const history = await this.jobs.listByScreen(job.projectId, job.screenId, job.organizationId);
    if (
      history.some(
        (item) =>
          item.status === ConversionJobStatus.QUEUED ||
          item.status === ConversionJobStatus.PROCESSING,
      )
    ) {
      return;
    }
    const latest = history[0]?.status;
    if (latest === ConversionJobStatus.COMPLETED) {
      await this.syncScreenStatus(job, ScreenStatus.COMPLETED);
    } else if (latest === ConversionJobStatus.FAILED || latest === ConversionJobStatus.DEAD) {
      await this.syncScreenStatus(job, ScreenStatus.FAILED);
    }
  }

  /** CONVERSION_WORKER_CONCURRENCY, default 2, kept between 1 and 8 for both single and batched tool executions. */
  private workerConcurrency(): number {
    const configured = Number(this.config.get<number>('CONVERSION_WORKER_CONCURRENCY') ?? 2);
    if (!Number.isFinite(configured)) return 2;
    return Math.min(8, Math.max(1, Math.trunc(configured)));
  }

  start(): void {
    if (this.worker) return;
    if (!this.config.get<boolean>('CONVERSION_WORKER_ENABLED')) {
      this.logger.warn(
        'Conversion worker is disabled. Set CONVERSION_WORKER_ENABLED=true only after configuring an external engine adapter.',
      );
      return;
    }
    this.worker = new Worker(CONVERSION_QUEUE_NAME, (queueJob) => this.processQueueJob(queueJob), {
      // Mongo leases expire before BullMQ recovers an abandoned lock.
      lockDuration: 60000,
      // Several conversions at once: a bulk of 40+ programs used to wait for each other one by
      // one. Every job claims its own Mongo lease and runs the tool in its own temp folder, so
      // they do not share state.
      concurrency: this.workerConcurrency(),
      connection: {
        host: this.config.getOrThrow('REDIS_HOST'),
        port: this.config.getOrThrow<number>('REDIS_PORT'),
        password: this.config.get<string>('REDIS_PASSWORD') || undefined,
      },
    });
    this.worker.on('error', (error) =>
      this.logger.error(`Conversion worker error: ${String(error)}`),
    );
    this.worker.on('failed', (queueJob) => {
      if (!queueJob) return;
      const deliveries = this.deliveries(queueJob.data);
      if (!deliveries) return;
      // BullMQ can exhaust stalled recovery without entering the processor again.
      void queueJob
        .isFailed()
        .then(async (terminal) => {
          if (!terminal) return;
          for (const delivery of deliveries) {
            const abandoned = await this.jobs.markAbandonedFailed(
              delivery.conversionJobId,
              delivery.executionGeneration ?? 0,
            );
            if (!abandoned) continue;
            const record = await this.jobs.findByIdAnyOrganization(delivery.conversionJobId);
            if (record) await this.settleScreen(record);
          }
        })
        .catch((error: unknown) =>
          this.logger.error(`Failed to reconcile abandoned conversion: ${String(error)}`),
        );
    });
    this.logger.log('Conversion worker started with concurrency ' + this.workerConcurrency() + '.');
    const recover = () => {
      if (this.recovery) return;
      this.recovery = this.reconcileDelivery()
        .catch((error: unknown) =>
          this.logger.error(`Conversion recovery failed: ${String(error)}`),
        )
        .finally(() => {
          this.recovery = undefined;
        });
    };
    recover();
    this.recoveryTimer = setInterval(recover, 30000);
    this.recoveryTimer.unref();
  }

  private deliveries(payload: ConversionQueuePayload): ConversionDelivery[] | undefined {
    if (!payload || typeof payload !== 'object') return;
    const deliveries = 'deliveries' in payload ? payload.deliveries : [payload];
    if (!Array.isArray(deliveries) || deliveries.length < 1 || deliveries.length > MAX_COBOL_BATCH_SIZE) return;
    if (
      !deliveries.every(
        (delivery) =>
          delivery &&
          typeof delivery.conversionJobId === 'string' &&
          /^[a-f\d]{24}$/i.test(delivery.conversionJobId) &&
          (delivery.executionGeneration === undefined ||
            (Number.isSafeInteger(delivery.executionGeneration) &&
              delivery.executionGeneration >= 0)),
      )
    )
      return;
    if (
      new Set(deliveries.map(({ conversionJobId }) => conversionJobId)).size !== deliveries.length
    )
      return;
    return deliveries;
  }

  private async processQueueJob(queueJob: Job<ConversionQueuePayload>): Promise<void> {
    const deliveries = this.deliveries(queueJob.data);
    if (!deliveries) throw new UnrecoverableError('Invalid conversion queue payload');
    this.logger.log(
      `[queue] STARTED ${queueJob.id} programs=${deliveries.length} ` +
        `bullPriority=${queueJob.opts?.priority ?? '-'}`,
    );
    if (!('deliveries' in queueJob.data)) {
      return this.processDelivery(queueJob, deliveries[0], (input) => this.engine.execute(input));
    }

    // Each delivery retains its claim, heartbeat and terminal update. Only jobs still owned
    // by this delivery reach the JVM. A retried envelope skips jobs already completed.
    const inputs: ConversionEngineInput[] = [];
    let publish!: (results: Map<string, ConversionEngineOutput | Error> | Error) => void;
    const result = new Promise<Map<string, ConversionEngineOutput | Error> | Error>((resolve) => {
      publish = resolve;
    });
    const tasks = deliveries.map((delivery) => {
      let ready!: () => void;
      const arrived = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const done = this.processDelivery(
        queueJob,
        delivery,
        async (input) => {
          inputs.push(input);
          ready();
          const results = await result;
          if (results instanceof Error) throw results;
          const output = results.get(input.conversionJobId);
          if (output instanceof Error) throw output;
          if (!output) throw new Error('Batch engine did not return this conversion result');
          return output;
        },
        queueJob.id,
      ).finally(ready);
      return { arrived, done };
    });
    const settled = Promise.allSettled(tasks.map(({ done }) => done));
    await Promise.all(tasks.map(({ arrived }) => arrived));
    try {
      if (inputs.length) {
        if (!this.engine.executeBatch) throw new Error('COBOL batch engine is unavailable');
        publish(await this.engine.executeBatch(inputs));
      }
    } catch (error) {
      publish(error instanceof Error ? error : new Error('COBOL batch process failed'));
    }
    const settledResults = await settled;
    const rejected = settledResults.filter(
      (member): member is PromiseRejectedResult => member.status === 'rejected',
    );
    if (rejected.length > 0) {
      const allUnrecoverable = rejected.every(
        (member) =>
          member.reason instanceof UnrecoverableError ||
          member.reason instanceof CopybookDependencyBlockedError,
      );
      if (allUnrecoverable) {
        throw new UnrecoverableError('One or more conversion deliveries failed');
      }
      throw new Error('One or more conversion deliveries failed', { cause: rejected[0].reason });
    }
  }

  private async processDelivery(
    queueJob: Job<ConversionQueuePayload>,
    payload: ConversionDelivery,
    execute: (input: ConversionEngineInput) => Promise<ConversionEngineOutput>,
    batchId?: string,
  ): Promise<void> {
    const token = randomUUID();
    const leaseDurationMs = 45000;
    const job = await this.jobs.markProcessing(
      payload.conversionJobId,
      token,
      new Date(Date.now() + leaseDurationMs),
      payload.executionGeneration ?? 0,
      ...(batchId ? [batchId] : []),
    );
    if (!job) {
      const existing = await this.jobs.findByIdAnyOrganization(payload.conversionJobId);
      if (!existing) throw new UnrecoverableError('Conversion queue record was not found');
      if ((existing.executionGeneration ?? 0) !== (payload.executionGeneration ?? 0)) {
        this.logger.warn(`Ignoring stale conversion delivery ${queueJob.id}`);
        return;
      }
      if (existing?.status === ConversionJobStatus.PROCESSING) {
        throw new Error('Conversion job has an active processing lease');
      }
      if (existing.status === ConversionJobStatus.QUEUED) {
        throw new Error('Conversion job claim was not acquired');
      }
      this.logger.warn(`Ignoring terminal conversion delivery ${queueJob.id}`);
      return;
    }
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      void this.jobs
        .renewProcessingLease(job.id, token, new Date(Date.now() + leaseDurationMs))
        .then((renewed) => {
          if (!renewed) leaseLost = true;
        })
        .catch((error: unknown) => {
          // A transport failure does not prove that another worker owns the lease.
          // Completion and retry release still atomically check this token/expiry.
          this.logger.warn(
            `Could not confirm conversion lease renewal for ${job.id}: ${String(error)}`,
          );
        });
    }, 10000);
    heartbeat.unref();
    await this.syncScreenStatus(job, ScreenStatus.PROCESSING);
    try {
      const output = await execute({
        conversionJobId: job.id,
        organizationId: job.organizationId,
        projectId: job.projectId,
        screenId: job.screenId,
        inputReference: job.inputReference,
        conversionType: job.conversionType,
        ...(job.sourceSnapshotReference
          ? { sourceSnapshotReference: job.sourceSnapshotReference }
          : {}),
      });
      if (leaseLost) throw new Error('Conversion processing lease was lost');
      const completed = await this.jobs.markCompleted(job.id, output, undefined, token);
      if (!completed) throw new Error('Conversion processing lease was lost');
      await this.syncScreenStatus(job, ScreenStatus.COMPLETED);
      this.prebuild?.schedule({
        projectId: job.projectId,
        organizationId: job.organizationId,
        createdBy: job.createdBy,
      });
      void this.triggerAiValidation
        ?.enqueueFromConversionPipeline(job.id, job.organizationId, job.projectId, job.createdBy)
        .catch(() => {});
      if (this.notifications && job.createdBy) {
        await this.notifications
          .createForUsers({
            recipientUserIds: [job.createdBy],
            type: 'CONVERSION_COMPLETED',
            category: 'MODERNIZATION',
            organizationId: job.organizationId,
            title: 'Modernization Conversion Completed',
            message: `${job.conversionType} conversion job completed and results are ready for inspection.`,
            resourceType: 'CONVERSION_JOB',
            resourceId: job.id,
            actionUrl: job.screenId
              ? `/projects/${job.projectId}/screens/${job.screenId}/result`
              : `/conversion-results`,
            eventKey: `conversion-completed-${job.id}-gen-${job.executionGeneration ?? 0}`,
            metadata: {
              projectId: job.projectId,
              screenId: job.screenId,
              conversionType: job.conversionType,
            },
          })
          .catch(() => {});
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'External conversion engine failed';
      const classified = classifyConversionError(error);
      const code = classified.code;
      // A lost owner must not release or fail a newer owner's execution.
      if (leaseLost) throw error;
      const attemptsAllowed = queueJob.opts.attempts ?? 1;
      const isUnrecoverable =
        error instanceof UnrecoverableError || error instanceof CopybookDependencyBlockedError;
      const isFinalAttempt = isUnrecoverable || queueJob.attemptsMade + 1 >= attemptsAllowed;
      if (isFinalAttempt) {
        const failed = await this.jobs.markFailed(job.id, code, message, token);
        if (failed) {
          await this.syncScreenStatus(job, ScreenStatus.FAILED);
          if (this.notifications && job.createdBy) {
            await this.notifications
              .createForUsers({
                recipientUserIds: [job.createdBy],
                type: 'CONVERSION_FAILED',
                category: 'MODERNIZATION',
                organizationId: job.organizationId,
                title: 'Modernization Job Failed',
                message: `${job.conversionType} conversion job failed: ${message}`,
                resourceType: 'CONVERSION_JOB',
                resourceId: job.id,
                actionUrl: job.screenId
                  ? `/projects/${job.projectId}/screens/${job.screenId}/convert`
                  : `/conversion-queue`,
                eventKey: `conversion-failed-${job.id}-gen-${job.executionGeneration ?? 0}`,
                metadata: {
                  projectId: job.projectId,
                  screenId: job.screenId,
                  conversionType: job.conversionType,
                  errorCode: code,
                },
              })
              .catch(() => {});
          }
        }
      } else {
        await this.jobs.releaseProcessingForRetry(job.id, token);
      }
      if (error instanceof CopybookDependencyBlockedError) {
        throw new UnrecoverableError(message);
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Fail unreachable executions for an explicit manual retry; never replay a tool automatically. */
  private async reconcileDelivery(): Promise<void> {
    const queuedBefore = new Date(Date.now() - 60000);
    const candidates = await this.jobs.listDeliveryRecoveryCandidates(
      queuedBefore,
      this.recoveryCursor,
    );
    if (!candidates.length) this.recoveryCursor = undefined;
    for (const job of candidates) {
      const generation = job.executionGeneration ?? 0;
      const state = job.deliveryBatchId
        ? await this.queue.deliveryState(job.id, generation, job.deliveryBatchId)
        : await this.queue.deliveryState(job.id, generation);
      this.recoveryCursor = job.id;
      if (state === 'pending') continue;
      const failed =
        job.status === ConversionJobStatus.QUEUED
          ? await this.jobs.markUndeliveredFailed(job.id, generation, queuedBefore)
          : await this.jobs.markAbandonedFailed(job.id, generation);
      if (failed) await this.settleScreen(job);
    }
    await this.reconcileScreens(queuedBefore);
  }

  /** Screens already stuck in PROCESSING whose jobs ended earlier (before this fix, or while the worker was down). */
  private async reconcileScreens(staleBefore: Date): Promise<void> {
    const stuck = await this.screens.listStuckProcessing(staleBefore, this.screenCursor);
    if (!stuck.length) this.screenCursor = undefined;
    for (const screen of stuck) {
      this.screenCursor = screen.id;
      await this.settleScreen({
        projectId: screen.projectId,
        screenId: screen.id,
        organizationId: screen.organizationId,
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.recoveryTimer);
    await this.worker?.close();
    await this.recovery;
    this.worker = undefined;
  }
}
