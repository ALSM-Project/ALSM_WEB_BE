import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, Job, Worker } from 'bullmq';
import { AiRateLimitExceededError } from '../application/ai-rate-limit.error';
import { ExecuteAiValidationService } from '../application/execute-ai-validation.service';
import { ValidationExecutionError } from '../domain/validation-execution.error';
import { VALIDATION_QUEUE, ValidationQueueJob } from '../domain/validation-queue.port';
import {
  VALIDATION_RUN_REPOSITORY,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationRunRecord, ValidationRunStatus } from '../domain/validation-run.types';
import { BullMqValidationQueue, VALIDATION_QUEUE_NAME } from './bullmq-validation.queue';
import { NotificationsService } from '../../notifications/notifications.service';

@Injectable()
export class ValidationWorkerRunner implements OnModuleDestroy {
  private readonly logger = new Logger(ValidationWorkerRunner.name);
  private worker?: Worker<ValidationQueueJob>;
  private dispatchTimer?: NodeJS.Timeout;
  private dispatchSweep?: Promise<void>;
  private queueStarted = false;

  constructor(
    private readonly config: ConfigService,
    @Inject(VALIDATION_RUN_REPOSITORY)
    private readonly validationRuns: ValidationRunRepository,
    private readonly executeAiValidation: ExecuteAiValidationService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() @Inject(VALIDATION_QUEUE) private readonly queue?: BullMqValidationQueue,
  ) {}

  start(): void {
    if (!this.config.get<boolean>('VALIDATION_WORKER_ENABLED')) {
      this.logger.warn('AI validation worker is disabled.');
      return;
    }
    const aiEnabled = this.config.get<boolean | string>('AI_VALIDATION_ENABLED') ?? process.env.AI_VALIDATION_ENABLED;
    if (aiEnabled !== true && String(aiEnabled).trim().toLowerCase() !== 'true') {
      this.logger.warn('AI validation worker skipped startup because AI_VALIDATION_ENABLED is not true.');
      return;
    }
    if (this.worker) return;

    const aiTimeoutMs = Number(this.config.get<number>('AI_TIMEOUT_MS') ?? 90_000);
    const lockDurationMs = Math.max(aiTimeoutMs + 60_000, 180_000);

    this.worker = new Worker<ValidationQueueJob>(
      VALIDATION_QUEUE_NAME,
      async (job, token) => this.process(job, token),
      {
        connection: {
          host: this.config.getOrThrow<string>('REDIS_HOST'),
          port: this.config.getOrThrow<number>('REDIS_PORT'),
          password: this.config.get<string>('REDIS_PASSWORD') || undefined,
        },
        concurrency: this.config.getOrThrow<number>('VALIDATION_WORKER_CONCURRENCY'),
        lockDuration: lockDurationMs,
        stalledInterval: 60_000,
        autorun: !this.queue,
      },
    );
    this.worker.on('error', () => this.logger.warn('AI validation worker connection unavailable'));
    if (this.queue) {
      const tick = () => {
        if (this.dispatchSweep) return;
        this.dispatchSweep = this.startQueueAndRecover()
          .catch(() => this.logger.warn('AI dispatch reconciliation could not complete'))
          .finally(() => { this.dispatchSweep = undefined; });
      };
      tick();
      this.dispatchTimer = setInterval(tick, 3000);
      this.dispatchTimer.unref();
    }
    this.logger.log('AI validation worker started.');
  }

  private async startQueueAndRecover(): Promise<void> {
    if (!this.queueStarted) {
      try {
        await this.queue?.setGlobalConcurrency();
        this.queueStarted = true;
        void this.worker?.run().catch(() => {
          this.queueStarted = false;
          this.logger.warn('AI validation delivery loop stopped');
        });
      } catch {
        this.logger.warn('AI global worker concurrency could not be verified');
      }
    }
    if (this.config.get<boolean>('VALIDATION_DISPATCH_RECOVERY_ENABLED') !== false) {
      await this.recoverDispatches();
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.dispatchTimer);
    await this.dispatchSweep;
    await this.worker?.close();
  }

  private async process(job: Job<ValidationQueueJob>, token?: string): Promise<void> {
    const payload = job.data;
    let run: ValidationRunRecord | null = null;
    let releaseSlot: (() => Promise<void>) | undefined;
    let delayed = false;
    try {
      run = await this.validationRuns.findById(
        payload.validationRunId,
        payload.projectId,
        payload.organizationId,
      );
      if (!run) {
        this.logger.warn(
          `Validation run ${payload.validationRunId} was not found for queued work.`,
        );
        return;
      }
      if (run.conversionJobId !== payload.conversionJobId) {
        await this.failRun(
          run,
          'VALIDATION_JOB_PAYLOAD_MISMATCH',
          'Validation job metadata is invalid',
        );
        return;
      }
      if (this.isTerminal(run)) return;
      const maxAge = this.queue?.maxJobAgeMs();
      if (maxAge && Date.now() - run.createdAt.getTime() >= maxAge) {
        await this.failRun(run, 'VALIDATION_JOB_EXPIRED', 'AI validation exceeded its maximum queue age');
        return;
      }

      if (this.queue) {
        releaseSlot = await this.queue.acquireTenantSlot(payload.organizationId);
        if (!releaseSlot && token) {
          const retryAt = Date.now() + 1000 + Math.floor(Math.random() * 1000);
          await this.validationRuns.markQueuedBeforeProviderExecution(
            run.id, run.projectId, run.organizationId, 'TENANT_CAPACITY', new Date(retryAt),
          );
          await job.moveToDelayed(retryAt, token);
          delayed = true;
          throw new DelayedError();
        }
      }

      if (run.status === ValidationRunStatus.QUEUED) {
        const claimed = await this.validationRuns.markProcessing(
          run.id,
          run.projectId,
          run.organizationId,
        );
        if (!claimed) {
          run = await this.validationRuns.findById(run.id, run.projectId, run.organizationId);
          if (!run || this.isTerminal(run)) return;
          if (run.status !== ValidationRunStatus.PROCESSING) return;
        } else {
          run = claimed;
        }
      }
      if (run.status !== ValidationRunStatus.PROCESSING) return;

      await this.executeAiValidation.execute(payload);
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      if (error instanceof AiRateLimitExceededError && token) {
        try {
          await this.validationRuns.markQueuedBeforeProviderExecution(
            payload.validationRunId,
            payload.projectId,
            payload.organizationId,
            'AI_QUOTA',
            new Date(error.retryAt),
          );
          await job.moveToDelayed(Math.max(error.retryAt, Date.now() + 1) + Math.floor(Math.random() * 75), token);
          delayed = true;
        } catch (delayError) {
          await this.handleFailure(job, run, delayError);
          return;
        }
        throw new DelayedError();
      }
      await this.handleFailure(job, run, error);
    } finally {
      await releaseSlot?.().catch(() => undefined);
      if (this.queue && !delayed) {
        const latest = await this.validationRuns.findById(
          payload.validationRunId, payload.projectId, payload.organizationId,
        ).catch(() => undefined);
        if (latest === null || (latest && this.isTerminal(latest))) {
          await this.queue.completeAdmission(payload).catch(() => undefined);
        }
      }
    }
  }

  private async recoverDispatches(): Promise<void> {
    if (!this.queue || !this.validationRuns.leaseDispatchCheck) return;
    for (let index = 0; index < 24; index++) {
      const pending = await this.validationRuns.leaseDispatchCheck();
      if (!pending) return;
      const { run, providerStarted, failures } = pending;
      const job = { validationRunId: run.id, organizationId: run.organizationId,
        projectId: run.projectId, conversionJobId: run.conversionJobId };
      const age = Date.now() - run.createdAt.getTime();
      try {
        const state = await this.queue.getDelivery(job, age);
        if (state === 'active') {
          await this.validationRuns.scheduleDispatchCheck?.(run, false);
          continue;
        }
        if (age >= this.queue.maxJobAgeMs() || failures >= 8 || state === 'failed' ||
            state === 'completed' || (state === 'missing' && providerStarted && !run.resultsPersistedAt)) {
          await this.failRun(run,
            providerStarted ? 'VALIDATION_PROVIDER_EXECUTION_UNCONFIRMED' : 'VALIDATION_JOB_EXPIRED',
            providerStarted ? 'Prior AI execution could not be confirmed' : 'AI validation delivery could not be recovered',
          );
          await this.queue.completeAdmission(job);
          continue;
        }
        if (state === 'missing') await this.queue.enqueue(job);
        await this.validationRuns.confirmDispatch?.(run);
      } catch (error) {
        if (age >= this.queue.maxJobAgeMs() || (!providerStarted && failures >= 8)) {
          await this.failRun(run,
            providerStarted ? 'VALIDATION_PROVIDER_EXECUTION_UNCONFIRMED' : 'VALIDATION_JOB_EXPIRED',
            'AI validation delivery could not be confirmed before its recovery deadline',
          );
        } else {
          await this.validationRuns.scheduleDispatchCheck?.(run, true);
        }
      }
    }
  }

  private async handleFailure(
    job: Job<ValidationQueueJob>,
    run: ValidationRunRecord | null,
    error: unknown,
  ): Promise<void> {
    const failure = this.classify(error);
    const configuredAttempts = this.config.getOrThrow<number>('VALIDATION_JOB_ATTEMPTS');
    const maximumAttempts =
      typeof job.opts.attempts === 'number' ? job.opts.attempts : configuredAttempts;
    const isFinalAttempt = job.attemptsMade + 1 >= maximumAttempts;

    if (!failure.retryable || isFinalAttempt) {
      const failureRun = run ?? (await this.reloadForFinalFailure(job.data));
      if (failureRun && !this.isTerminal(failureRun)) {
        await this.failRun(failureRun, failure.code, failure.message);
      }
      if (!failure.retryable) return;
    }
    throw failure;
  }

  private async reloadForFinalFailure(
    payload: ValidationQueueJob,
  ): Promise<ValidationRunRecord | null> {
    return this.validationRuns.findById(
      payload.validationRunId,
      payload.projectId,
      payload.organizationId,
    );
  }

  private isTerminal(run: ValidationRunRecord): boolean {
    return (
      run.status === ValidationRunStatus.COMPLETED || run.status === ValidationRunStatus.FAILED
    );
  }

  private async failRun(run: ValidationRunRecord, code: string, message: string): Promise<void> {
    await this.validationRuns.markFailed(run.id, run.projectId, run.organizationId, {
      failureCode: code,
      failureMessage: message,
      redactionCount: run.redactionCount,
      selectedFileCount: run.selectedFileCount,
      inputCharacterCount: run.inputCharacterCount,
    });
    if (this.notifications && run.organizationId) {
      await this.notifications
        .createForOrganizationMembers({
          organizationId: run.organizationId,
          roles: ['OWNER', 'ADMIN', 'MEMBER'],
          type: 'VALIDATION_FAILED',
          category: 'MODERNIZATION',
          title: 'AI Validation Failed',
          message: `AI validation failed: ${message}`,
          resourceType: 'VALIDATION_RUN',
          resourceId: run.id,
          actionUrl: `/projects/${run.projectId}/screens/${run.screenId || ''}/review`,
          eventKey: `validation-failed-${run.id}`,
          metadata: {
            projectId: run.projectId,
            screenId: run.screenId,
            failureCode: code,
          },
        })
        .catch(() => {});
    }
  }

  private classify(error: unknown): ValidationExecutionError {
    if (error instanceof ValidationExecutionError) return error;
    return new ValidationExecutionError(
      'VALIDATION_EXECUTION_TRANSIENT_FAILURE',
      'AI validation could not be completed',
      true,
    );
  }
}
