import { ContractBillingService } from '../../crm/application/contract-billing.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Queue, Worker } from 'bullmq';
import {
  AiRemediationRun,
  AiRemediationRunDocument,
} from '../infrastructure/ai-remediation-run.schema';
import { OpenAiResponsesClient } from '../../validation/infrastructure/openai-responses.client';
import { GeminiJsonClient } from '../../validation/infrastructure/gemini-json.client';
import { CobolJavaConversionAdapter } from '../infrastructure/cobol-java-conversion.adapter';
import { withAiOutboundScope } from '../../validation/infrastructure/ai-outbound-accounting.service';
import { AiSecurityGatewayService } from '../../validation/application/ai-security-gateway.service';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { isErrorRemediableByAi } from '../domain/conversion-error-classifier';
import {
  buildCobolRemediationContext,
  CobolPatchEdit,
  computeSourceHash,
  parseConversionDiagnostic,
  tryDeterministicCobolFix,
  validateAndApplyCobolPatches,
} from './cobol-remediation-helpers';
import { runConversionTool } from '../infrastructure/conversion-tool-runner.util';
import { DEFAULT_MAX_BULK_CONVERSION_ITEMS } from '../../../config/conversion-limits';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ProjectService } from '../../projects/application/project.service';
import {
  COBOL_BATCH_SOURCE,
  CobolBatchSourcePort,
  CONVERSION_JOB_REPOSITORY,
  CONVERSION_QUEUE,
  ConversionJobRecord,
  ConversionJobRepository,
  ConversionJobStatus,
  ConversionPriority,
  ConversionQueueHealth,
  ConversionQueuePort,
  OperationalStatusCounts,
} from '../domain/conversion-job.types';
import { OrganizationRecord } from '../../organizations/domain/organization.repository';
import { ConversionType, ProjectRecord } from '../../projects/domain/project.types';
import {
  SCREEN_REPOSITORY,
  ScreenRecord,
  ScreenRepository,
} from '../../screens/domain/screen.types';
import { findCopybookBlockers, normalizeCopyName } from '../domain/copybook-dependency-resolver';
import { ConversionProjectAccessService } from './conversion-project-access.service';

/** A screen that a staff-triggered conversion did not start, and why. */
export interface SkippedConversion {
  screenId: string;
  code:
    | 'SCREEN_NOT_FOUND'
    | 'CONVERSION_ALREADY_IN_PROGRESS'
    | 'COPYBOOK_DEPENDENCY_BLOCKED'
    | 'CONVERSION_QUEUE_UNAVAILABLE'
    | 'INCOMPATIBLE_CONVERSION_TYPE'
    | 'UNSUPPORTED_CONVERSION_TYPE';
  message: string;
}

export interface BulkConversionStartResult {
  jobs: ConversionJobRecord[];
  skipped: SkippedConversion[];
}

export type OperationalServiceModel = 'PLATFORM_BASED' | 'MANAGED_SERVICES';
export type FailureCategory = 'INFRASTRUCTURE' | 'SOURCE_OR_VALIDATION' | 'UNKNOWN';

export type AiRemediationRunStatus =
  | 'QUEUED'
  | 'PREPARING_CONTEXT'
  | 'AI_ANALYZING'
  | 'VALIDATING_PATCH'
  | 'RECONVERTING'
  | 'AWAITING_APPROVAL'
  | 'COMPLETED'
  | 'REQUIRES_REVIEW'
  | 'FAILED';

/**
 * Failures after which repeating AI Fix on byte-identical source cannot help: the patch was rejected by the
 * parser, or the original source already converts. Provider/policy errors are not listed: they can be retried.
 */
const REMEDIATION_NOT_RETRYABLE_CODES = [
  'AI_PATCH_FAILED_PARSER_VALIDATION',
  'AI_REMEDIATION_NOT_REPRODUCIBLE',
];
const REMEDIATION_RETRY_BLOCK_WINDOW_MS = 24 * 60 * 60 * 1000;
const REMEDIATION_DEFAULT_MAX_ATTEMPTS = 2;
const REMEDIATION_HARD_MAX_ATTEMPTS = 3;

interface RemediationOutcome {
  fixedSource: string;
  summary: string;
  provider: string;
  model: string;
  deterministicApplied: boolean;
  requiresReview: boolean;
  semanticWarnings: string[];
  patches: CobolPatchEdit[];
}

export interface AiRemediationRunRecord {
  runId: string;
  projectId: string;
  screenId: string;
  organizationId: string;
  status: AiRemediationRunStatus;
  createdAt: string;
  updatedAt: string;
  diagnosticErrorCode?: string;
  diagnosticErrorMessage?: string;
  sourceHash?: string;
  provider?: string;
  model?: string;
  deterministicApplied?: boolean;
  parserVerified?: boolean;
  requiresReview?: boolean;
  semanticWarnings?: string[];
  summary?: string;
  patches?: Array<{
    search: string;
    replace: string;
    explanation?: string;
    semanticImpact?: string;
  }>;
  conversionJobId?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Number of AI request/parser-check rounds this run used. */
  attempts?: number;
  approvedBy?: string;
  approvedAt?: string;
  timingsMs?: Record<string, number>;
}

export interface OperationalJobSummary {
  id: string;
  correlationId: string;
  organizationId: string;
  organizationName: string;
  projectId: string;
  projectName: string;
  serviceMode: OperationalServiceModel;
  screenId?: string;
  conversionType: ConversionType;
  status: ConversionJobStatus;
  priority: ConversionPriority;
  attemptCount: number;
  maxAttempts: number;
  createdAt: Date;
  updatedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  durationMs: number | null;
  errorCode?: string;
  errorMessage?: string;
  failureCategory: FailureCategory;
  responsibility: 'ALSM_OPERATIONS' | 'CUSTOMER_OR_STAFF';
  toolVersion?: string;
}

export interface OperationalMonitoringListResponse {
  items: OperationalJobSummary[];
  total: number;
  page: number;
  limit: number;
  metrics: OperationalStatusCounts;
  scope: 'PLATFORM' | 'ASSIGNED' | 'ORGANIZATION';
  organizations: { id: string; name: string; serviceMode: OperationalServiceModel }[];
  projects: {
    id: string;
    name: string;
    organizationId: string;
    serviceMode: OperationalServiceModel;
  }[];
}

export interface OperationalJobDetail extends OperationalJobSummary {
  statusHistory: { status: string; timestamp?: Date; note: string }[];
}

export interface OperationalWorkerHealthResponse extends ConversionQueueHealth {
  lastCompletedAt: string | null;
}

export interface LiveQueueOrderItem {
  /** 1-based serving position among waiting deliveries; null while running. */
  position: number | null;
  state: 'RUNNING' | 'WAITING';
  deliveryId: string;
  /** False when the delivery belongs to an organization outside the viewer's scope. */
  visible: boolean;
  organizationId: string | null;
  organizationName: string;
  projectName: string | null;
  programCount: number;
  programs: string[];
  tier: string;
  fairnessRank: number;
  queuePriority: number;
  enqueuedAt: string | null;
  startedAt: string | null;
}

export interface LiveQueueOrderResponse {
  fairQueueing: true;
  running: number;
  waiting: number;
  organizationsWaiting: number;
  items: LiveQueueOrderItem[];
  checkedAt: string;
}

const LIVE_QUEUE_LIMIT = 50;

function resolveOperationalServiceMode(
  orgServiceMode?: 'ALSM_MANAGED' | 'CUSTOMER_SELF_SERVICE',
): OperationalServiceModel {
  return orgServiceMode === 'ALSM_MANAGED' ? 'MANAGED_SERVICES' : 'PLATFORM_BASED';
}

function classifyFailureCategory(errorCode?: string, errorMessage?: string): FailureCategory {
  if (!errorCode && !errorMessage) return 'UNKNOWN';
  const combined = `${errorCode || ''} ${errorMessage || ''}`;
  if (
    /(QUEUE|REDIS|TIMEOUT|UNAVAILABLE|RUNNER|STORAGE|SYSTEM|INTERNAL|ENGINE_UNAVAILABLE|ECONNREFUSED|SPAWN|TIMED OUT)/i.test(
      combined,
    )
  ) {
    return 'INFRASTRUCTURE';
  }
  return 'SOURCE_OR_VALIDATION';
}

function sanitizeOperationalErrorMessage(message?: string): string | undefined {
  if (!message) return undefined;
  const firstLine = message.split(/\r?\n\s+at\s+/)[0] || message;
  const redacted = firstLine
    .replace(/(?:[A-Za-z]:\\[^\s'"]+|\/(?:app|tmp|var|home|Users)\/[^\s'"]+)/g, '[redacted-path]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]')
    .trim();
  return redacted.length > 320 ? `${redacted.slice(0, 317)}...` : redacted;
}

const IN_FLIGHT_STATUSES = new Set<ConversionJobStatus>([
  ConversionJobStatus.QUEUED,
  ConversionJobStatus.PROCESSING,
]);
/** A QUEUED/PROCESSING job untouched for this long is treated as stuck (e.g. the worker
 * died) so it cannot lock its screen out of conversion forever. */
const IN_FLIGHT_STALE_AFTER_MS = 15 * 60 * 1000;
/** Waiting jobs older than this no longer count toward an organization's fairness rank, so a
 * job left QUEUED by a lost delivery cannot push that organization back forever. */
const FAIRNESS_WINDOW_MS = 6 * 60 * 60 * 1000;
const CUSTOMER_PRIORITY = ConversionPriority.NORMAL;
@Injectable()
export class ConversionJobService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConversionJobService.name);
  private readonly aiRemediationRuns = new Map<string, AiRemediationRunRecord>();
  private readonly latestAiRemediationByScreen = new Map<string, string>();
  private remediationQueue?: Queue<{
    runId: string;
    userId: string;
    organizationHeader?: string;
    organizationId: string;
    projectId: string;
    projectSourcesDir: string;
    screenId: string;
    screenName: string;
    targetFilePath: string;
    latestFailedJob?: ConversionJobRecord;
  }>;
  private remediationWorker?: Worker<{
    runId: string;
    userId: string;
    organizationHeader?: string;
    organizationId: string;
    projectId: string;
    projectSourcesDir: string;
    screenId: string;
    screenName: string;
    targetFilePath: string;
    latestFailedJob?: ConversionJobRecord;
  }>;

  constructor(
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly jobs: ConversionJobRepository,
    @Inject(CONVERSION_QUEUE) private readonly queue: ConversionQueuePort,
    private readonly projects: ProjectService,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    @Inject(AUDIT_REPOSITORY) private readonly audit: AuditRepository,
    @Inject(SCREEN_REPOSITORY) private readonly screens: ScreenRepository,
    private readonly access: ConversionProjectAccessService,
    @Optional() @Inject(COBOL_BATCH_SOURCE) private readonly cobolSource?: CobolBatchSourcePort,
    @Optional() private readonly contractBilling?: ContractBillingService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly openAiClient?: OpenAiResponsesClient,
    @Optional() private readonly geminiClient?: GeminiJsonClient,
    @Optional() private readonly aiGateway?: AiSecurityGatewayService,
    @Optional()
    @InjectModel(AiRemediationRun.name)
    private readonly remediationRunModel?: Model<AiRemediationRunDocument>,
    @Optional() private readonly cobolAdapter?: CobolJavaConversionAdapter,
  ) {}

  async onModuleInit(): Promise<void> {
    const workerEnabled = Boolean(this.config?.get<boolean>('CONVERSION_WORKER_ENABLED'));
    const redisHost = this.config?.get<string>('REDIS_HOST');
    const redisPort = this.config?.get<number>('REDIS_PORT');
    if (!workerEnabled || !redisHost || !redisPort) {
      return;
    }

    const connection = {
      host: redisHost,
      port: redisPort,
      password: this.config?.get<string>('REDIS_PASSWORD') || undefined,
      maxRetriesPerRequest: null as null,
    };

    this.remediationQueue = new Queue('ai-remediation', {
      connection: {
        ...connection,
        maxRetriesPerRequest: 1,
        connectTimeout: 3000,
        commandTimeout: 5000,
        enableOfflineQueue: false,
      },
    });
    this.remediationQueue.on('error', (err) => {
      this.logger.warn(`AI remediation queue Redis error: ${String(err)}`);
    });

    this.remediationWorker = new Worker(
      'ai-remediation',
      async (job) => {
        const data = job.data;
        const run = await this.loadRunRecord(data.runId);
        if (!run || ['COMPLETED', 'REQUIRES_REVIEW', 'FAILED'].includes(run.status)) return;
        if (run.status !== 'QUEUED') {
          await this.updateRun(run, {
            status: 'FAILED',
            errorCode: 'REMEDIATION_INTERRUPTED_BY_RESTART',
            errorMessage: 'AI remediation was interrupted before completion; safe to retry.',
          });
          return;
        }
        await this.executeAiRemediationRun(run, data);
      },
      {
        connection,
        concurrency: Number(this.config?.get('AI_REMEDIATION_CONCURRENCY') ?? 2),
      },
    );
    this.remediationWorker.on('error', (err) => {
      this.logger.warn(`AI remediation worker error: ${String(err)}`);
    });

    // A process starting up does not own the jobs being executed by other workers.
    // Only mark the specific job failed when BullMQ reports an exhausted failure.
    this.remediationWorker.on('failed', (job, error) => {
      if (!job || !this.remediationRunModel) return;
      void this.remediationRunModel.updateOne(
        { runId: job.data.runId, status: { $in: ['QUEUED', 'PREPARING_CONTEXT', 'AI_ANALYZING', 'VALIDATING_PATCH', 'RECONVERTING'] } },
        { $set: { status: 'FAILED', errorCode: 'AI_REMEDIATION_WORKER_FAILED', errorMessage: error.message } },
      ).exec().catch((err) => this.logger.error(`Failed to persist worker failure for ${job.data.runId}: ${String(err)}`));
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.remediationWorker?.close().catch(() => {});
    await this.remediationQueue?.close().catch(() => {});
  }

  async create(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    input: { screenId?: string; priority?: ConversionPriority; inputReference?: string },
  ): Promise<ConversionJobRecord> {
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    await this.contractBilling?.assertProjectAction(projectId, organization.id, 'CONVERSION_START');
    return this.createJobRecord(organization, project, userId, {
      ...input,
      priority: CUSTOMER_PRIORITY,
    });
  }

  async createBulk(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    requested: { screenIds: string[]; priority?: ConversionPriority; inputReference?: string },
  ): Promise<ConversionJobRecord[]> {
    this.assertBulkSize(requested.screenIds.length);
    // Customers cannot jump the shared queue: only staff endpoints may choose a priority.
    const input = { ...requested, priority: CUSTOMER_PRIORITY };
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    await this.contractBilling?.assertProjectAction(projectId, organization.id, 'CONVERSION_START');
    if (
      project.conversionType === ConversionType.COBOL_TO_JAVA &&
      this.cobolSource?.batchSize() &&
      this.screens.findByProjectIds &&
      new Set(input.screenIds.map((id) => id.toLowerCase())).size === input.screenIds.length
    ) {
      const loaded = await this.screens.findByProjectIds(
        input.screenIds,
        project.id,
        organization.id,
      );
      const byId = new Map(loaded.map((screen) => [screen.id.toLowerCase(), screen]));
      const screens = input.screenIds.flatMap((id) => byId.get(id.toLowerCase()) ?? []);
      if (
        screens.length === input.screenIds.length &&
        screens.every((screen) => !screen.sourceType || screen.sourceType === 'COBOL')
      ) {
        const batch = await this.prepareBulkExecution(organization.id, project, screens);
        if (batch) {
          const fairnessRank = await this.fairnessRank(organization.id);
          const chunks: ScreenRecord[][] = [];
          for (let i = 0; i < screens.length; i += batch.size) {
            chunks.push(screens.slice(i, i + batch.size));
          }
          const jobs: ConversionJobRecord[] = [];
          const concurrency = 5;
          for (let i = 0; i < chunks.length; i += concurrency) {
            const slice = chunks.slice(i, i + concurrency);
            const batchResults = await Promise.all(
              slice.map((chunk, offset) =>
                this.createJobBatch(
                  organization,
                  project,
                  userId,
                  chunk,
                  input.priority,
                  batch.reference,
                  fairnessRank + i + offset,
                ),
              ),
            );
            for (const res of batchResults) {
              jobs.push(...res);
            }
          }
          return jobs;
        }
      }
    }
    const jobs: ConversionJobRecord[] = [];
    const fallbackConcurrency = 8;
    const initialRank = await this.fairnessRank(organization.id);
    for (let i = 0; i < input.screenIds.length; i += fallbackConcurrency) {
      const slice = input.screenIds.slice(i, i + fallbackConcurrency);
      const created = await Promise.all(
        slice.map((screenId, offset) =>
          this.createJobRecord(organization, project, userId, {
            screenId,
            priority: input.priority,
            inputReference: input.inputReference,
          }, undefined, initialRank + i + offset),
        ),
      );
      jobs.push(...created);
    }
    return jobs;
  }

  /**
   * Conversion Staff start (or retry) the conversion of one screen/program of a partner
   * project (UC-47). The screen is the source of truth for the input; a screen that already
   * has a conversion in flight, or a COBOL program blocked by missing copybooks, is rejected
   * up front instead of producing a job that races the running one or fails in the worker.
   */
  async startForPartner(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    input: { screenId: string; priority?: ConversionPriority },
  ): Promise<ConversionJobRecord> {
    const { organization, project } = await this.resolveWritableProject(
      userId,
      organizationHeader,
      projectId,
    );
    const screen = await this.screens.findById(input.screenId, organization.id);
    const problem = await this.findStartProblem(organization.id, project, input.screenId, screen);
    if (problem) throw this.toException(problem);
    return this.createJobRecord(
      organization,
      project,
      userId,
      {
        screenId: input.screenId,
        priority: input.priority,
      },
      screen,
    );
  }

  /**
   * "Run All" for a partner project. Every requested screen is checked first; the ones that
   * cannot start are reported in `skipped` with the reason, the rest are queued. If the
   * queue goes down part-way, the remaining screens are reported as skipped (the jobs
   * already queued stay valid) and the call only fails when nothing could be queued.
   */
  async startBulkForPartner(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    input: { screenIds: string[]; priority?: ConversionPriority },
  ): Promise<BulkConversionStartResult> {
    this.assertBulkSize(input.screenIds.length);
    const { organization, project } = await this.resolveWritableProject(
      userId,
      organizationHeader,
      projectId,
    );
    const skipped: SkippedConversion[] = [];
    const eligible: ScreenRecord[] = [];
    const ids = [...new Map(input.screenIds.map((id) => [id.toLowerCase(), id])).values()];
    const loaded = this.screens.findByProjectIds
      ? new Map(
          (await this.screens.findByProjectIds(ids, project.id, organization.id)).map((screen) => [
            screen.id.toLowerCase(),
            screen,
          ]),
        )
      : undefined;
    const active =
      loaded && this.jobs.findActiveScreens
        ? await this.jobs.findActiveScreens(
            project.id,
            organization.id,
            [...loaded.values()].map(({ id }) => id),
            new Date(Date.now() - IN_FLIGHT_STALE_AFTER_MS),
          )
        : undefined;
    let copyNames: Set<string> | undefined;
    for (const screenId of ids) {
      const screen = loaded
        ? (loaded.get(screenId.toLowerCase()) ?? null)
        : await this.screens.findById(screenId, organization.id);
      const problem = await this.findStartProblem(
        organization.id,
        project,
        screenId,
        screen,
        active,
        () => (copyNames ??= this.findProjectCopyNames(project.id)),
      );
      if (problem) skipped.push(problem);
      else if (screen) eligible.push(screen);
    }

    const batch = await this.prepareBulkExecution(organization.id, project, eligible);
    const size = batch?.size ?? 1;
    const jobs: ConversionJobRecord[] = [];
    for (let i = 0; i < eligible.length; i += size) {
      try {
        if (batch) {
          jobs.push(
            ...(await this.createJobBatch(
              organization,
              project,
              userId,
              eligible.slice(i, i + size),
              input.priority,
              batch.reference,
            )),
          );
        } else {
          const screen = eligible[i];
          jobs.push(
            await this.createJobRecord(
              organization,
              project,
              userId,
              {
                screenId: screen.id,
                priority: input.priority,
              },
              screen,
            ),
          );
        }
      } catch (error) {
        if (!this.isQueueUnavailable(error)) throw error;
        for (const screen of eligible.slice(i)) {
          skipped.push({
            screenId: screen.id,
            code: 'CONVERSION_QUEUE_UNAVAILABLE',
            message: 'Conversion job could not be queued',
          });
        }
        if (jobs.length === 0) throw error;
        break;
      }
    }
    return { jobs, skipped };
  }

  private assertBulkSize(count: number): void {
    const maxItems = this.config?.get<number>('MAX_BULK_CONVERSION_ITEMS') ??
      DEFAULT_MAX_BULK_CONVERSION_ITEMS;
    if (count > maxItems) {
      throw new BadRequestException({
        code: 'MAX_BULK_CONVERSION_ITEMS_EXCEEDED',
        message: `Select up to ${maxItems} programs or screens per bulk conversion. You selected ${count}.`,
        details: { maxItems, requestedItems: count },
      });
    }
  }

  private async prepareBulkExecution(
    organizationId: string,
    project: ProjectRecord,
    screens: ScreenRecord[],
  ): Promise<{ size: number; reference: string } | undefined> {
    const size = this.cobolSource?.batchSize();
    if (
      !size ||
      !this.cobolSource ||
      !this.queue.enqueueBatch ||
      project.conversionType !== ConversionType.COBOL_TO_JAVA ||
      screens.length === 0
    )
      return;
    const prefix = 'sources/' + project.id + '/';
    if (
      screens.some(
        (screen) =>
          !screen.inputReference?.startsWith(prefix) ||
          !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(
            screen.inputReference.slice(prefix.length),
          ) ||
          !screen.name ||
          /[\\/:,]/.test(screen.name),
      )
    )
      return;
    const reference = await this.cobolSource.capture(organizationId, project.id);
    return reference ? { size, reference } : undefined;
  }

  private async createJobBatch(
    organization: OrganizationRecord,
    project: ProjectRecord,
    userId: string,
    screens: ScreenRecord[],
    priority: ConversionPriority | undefined,
    sourceSnapshotReference: string,
    precomputedFairnessRank?: number,
  ): Promise<ConversionJobRecord[]> {
    const deliveryBatchId = 'batch-' + randomUUID();
    const fairnessRank = precomputedFairnessRank ?? (await this.fairnessRank(organization.id));
    // Every record is checked first and the batch is stored with one call: a bulk conversion of hundreds of
    // programs used to spend most of its time on one database round trip per program.
    const inputs = await Promise.all(
      screens.map((screen) =>
        this.buildJobInput(organization, project, userId, { screenId: screen.id, priority }, screen, {
          deliveryBatchId,
          sourceSnapshotReference,
        }),
      ),
    );
    const jobs = this.jobs.createMany
      ? await this.jobs.createMany(inputs)
      : await Promise.all(inputs.map((input) => this.jobs.create(input)));
    await this.dispatchJobs(jobs, () =>
      this.queue.enqueueBatch!(
        deliveryBatchId,
        jobs[0].priority,
        jobs.map(({ id, executionGeneration }) => ({ conversionJobId: id, executionGeneration })),
        { fairnessRank, organizationId: organization.id },
      ),
    );
    return jobs;
  }

  private async resolveWritableProject(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<{ organization: OrganizationRecord; project: ProjectRecord }> {
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    await this.contractBilling?.assertProjectAction(projectId, organization.id, 'CONVERSION_START');
    return { organization, project };
  }

  private async findStartProblem(
    organizationId: string,
    project: ProjectRecord,
    screenId: string,
    screen: ScreenRecord | null,
    active?: Set<string>,
    copyNames = () => this.findProjectCopyNames(project.id),
  ): Promise<SkippedConversion | null> {
    if (!screen || screen.projectId !== project.id) {
      return {
        screenId,
        code: 'SCREEN_NOT_FOUND',
        message: 'Screen was not found in this project',
      };
    }

    const now = Date.now();
    const activeScreens =
      active ??
      (await this.jobs.findActiveScreens?.(
        project.id,
        organizationId,
        [screen.id],
        new Date(now - IN_FLIGHT_STALE_AFTER_MS),
      ));
    const running = activeScreens
      ? activeScreens.has(screen.id)
      : (await this.jobs.listByScreen(project.id, screen.id, organizationId)).some(
          (job) =>
            IN_FLIGHT_STATUSES.has(job.status) &&
            now - new Date(job.updatedAt).getTime() < IN_FLIGHT_STALE_AFTER_MS,
        );
    if (running) {
      return {
        screenId,
        code: 'CONVERSION_ALREADY_IN_PROGRESS',
        message: `"${screen.name}" already has a conversion in progress`,
      };
    }

    if (project.conversionType === ConversionType.COBOL_TO_JAVA) {
      if (screen.sourceType && screen.sourceType !== 'COBOL') {
        return {
          screenId,
          code: 'INCOMPATIBLE_CONVERSION_TYPE',
          message: `"${screen.name}" is a BMS/DSPF screen and cannot be converted in a COBOL project`,
        };
      }
      if (screen.dependencyStatus === 'BLOCKED') {
        const blockers = findCopybookBlockers(screen.dependencies ?? []);
        if (blockers.length > 0) {
          const names = copyNames();
          const allFound = blockers.every((blocker) => {
            const match = blocker.match(/'([^']+)'/);
            return match && names.has(normalizeCopyName(match[1]));
          });
          if (!allFound) {
            return {
              screenId,
              code: 'COPYBOOK_DEPENDENCY_BLOCKED',
              message: `"${screen.name}" is missing copybooks: ${blockers.join(' | ')}`,
            };
          }
        }
      }
    } else if (
      project.conversionType === ConversionType.BMS_DSPF_TO_REACT ||
      project.conversionType === ConversionType.BMS_DSPF_TO_FRONTEND
    ) {
      if (screen.sourceType === 'COBOL') {
        return {
          screenId,
          code: 'INCOMPATIBLE_CONVERSION_TYPE',
          message: `"${screen.name}" is a COBOL program and cannot be converted in a BMS/DSPF project`,
        };
      }
    } else {
      return {
        screenId,
        code: 'UNSUPPORTED_CONVERSION_TYPE',
        message: `Project conversion type "${project.conversionType}" is unsupported`,
      };
    }
    return null;
  }

  private findProjectCopyNames(projectId: string): Set<string> {
    const root = path.resolve(process.env.STORAGE_ROOT || './storage', 'sources', projectId);
    const names = new Set<string>();
    const scan = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) scan(path.join(dir, entry.name));
        else if (entry.isFile()) names.add(normalizeCopyName(entry.name));
      }
    };
    if (fs.existsSync(root)) scan(root);
    return names;
  }

  private toException(problem: SkippedConversion): HttpException {
    const body = { code: problem.code, message: problem.message };
    switch (problem.code) {
      case 'SCREEN_NOT_FOUND':
        return new NotFoundException(body);
      case 'CONVERSION_ALREADY_IN_PROGRESS':
        return new ConflictException(body);
      case 'COPYBOOK_DEPENDENCY_BLOCKED':
        return new UnprocessableEntityException(body);
      default:
        return new BadRequestException(body);
    }
  }

  private isQueueUnavailable(error: unknown): boolean {
    if (!(error instanceof BadRequestException)) return false;
    const response = error.getResponse() as { code?: string };
    return response?.code === 'CONVERSION_QUEUE_UNAVAILABLE';
  }

  private async createJobRecord(
    organization: OrganizationRecord,
    project: ProjectRecord,
    userId: string,
    input: { screenId?: string; priority?: ConversionPriority; inputReference?: string },
    loadedScreen?: ScreenRecord | null,
    precomputedFairnessRank?: number,
  ): Promise<ConversionJobRecord> {
    const fairnessRank = precomputedFairnessRank ?? await this.fairnessRank(organization.id);
    const job = await this.persistJob(organization, project, userId, input, loadedScreen);
    await this.dispatchJobs([job], () =>
      this.queue.enqueue(job.id, job.priority, undefined, {
        fairnessRank,
        organizationId: organization.id,
      }),
    );
    return job;
  }

  /**
   * Number of this organization's deliveries already waiting, read before the new job is
   * stored. Counting never blocks a conversion: on error the job just queues without a rank.
   */
  private async fairnessRank(organizationId: string): Promise<number> {
    if (!this.jobs.countWaitingDeliveries) return 0;
    try {
      return await this.jobs.countWaitingDeliveries(
        organizationId,
        new Date(Date.now() - FAIRNESS_WINDOW_MS),
      );
    } catch (error) {
      this.logger.warn(`Could not compute fairness rank for ${organizationId}: ${String(error)}`);
      return 0;
    }
  }

  private async persistJob(
    organization: OrganizationRecord,
    project: ProjectRecord,
    userId: string,
    input: { screenId?: string; priority?: ConversionPriority; inputReference?: string },
    loadedScreen?: ScreenRecord | null,
    execution?: { deliveryBatchId: string; sourceSnapshotReference: string },
  ): Promise<ConversionJobRecord> {
    return this.jobs.create(
      await this.buildJobInput(organization, project, userId, input, loadedScreen, execution),
    );
  }

  /** Checks the screen and builds the record of a new QUEUED job without storing it. */
  private async buildJobInput(
    organization: OrganizationRecord,
    project: ProjectRecord,
    userId: string,
    input: { screenId?: string; priority?: ConversionPriority; inputReference?: string },
    loadedScreen?: ScreenRecord | null,
    execution?: { deliveryBatchId: string; sourceSnapshotReference: string },
  ): Promise<Parameters<ConversionJobRepository['create']>[0]> {
    // The screen (once one exists) is the source of truth for where its real uploaded
    // file lives — resolve inputReference from it server-side rather than trusting
    // whatever (if anything) the caller passed. This is what makes bulk conversion work:
    // the bulk endpoint only ever received one shared inputReference for the whole
    // batch (or none), which is wrong for every screen but the first.
    const screen =
      loadedScreen !== undefined
        ? loadedScreen
        : input.screenId
          ? await this.screens.findById(input.screenId, organization.id)
          : null;
    if (input.screenId && (!screen || screen.projectId !== project.id)) {
      throw new NotFoundException({ code: 'SCREEN_NOT_FOUND', message: 'Screen was not found' });
    }
    if (project.conversionType === ConversionType.COBOL_TO_JAVA) {
      if (screen && screen.sourceType && screen.sourceType !== 'COBOL') {
        throw new BadRequestException({
          code: 'INCOMPATIBLE_CONVERSION_TYPE',
          message: `COBOL projects cannot convert "${screen.name}" of type ${screen.sourceType}`,
        });
      }
    } else if (
      project.conversionType === ConversionType.BMS_DSPF_TO_REACT ||
      project.conversionType === ConversionType.BMS_DSPF_TO_FRONTEND
    ) {
      if (screen && screen.sourceType === 'COBOL') {
        throw new BadRequestException({
          code: 'INCOMPATIBLE_CONVERSION_TYPE',
          message: `BMS/DSPF projects cannot convert COBOL program "${screen.name}"`,
        });
      }
    } else {
      throw new BadRequestException({
        code: 'UNSUPPORTED_CONVERSION_TYPE',
        message: `Project conversion type "${project.conversionType}" is unsupported`,
      });
    }
    const inputReference = screen ? screen.inputReference : input.inputReference;
    if (!screen) await this.requireSourceAccess(organization.id, project.id, inputReference);
    return {
      organizationId: organization.id,
      projectId: project.id,
      screenId: input.screenId,
      conversionType: project.conversionType,
      status: ConversionJobStatus.QUEUED,
      priority: input.priority ?? ConversionPriority.NORMAL,
      attemptCount: 0,
      maxAttempts: 3,
      inputReference,
      createdBy: userId,
      ...execution,
    };
  }

  private async dispatchJobs(
    jobs: ConversionJobRecord[],
    enqueue: () => Promise<void>,
  ): Promise<void> {
    try {
      await enqueue();
    } catch (error) {
      await Promise.all(jobs.map((job) => this.markQueueUnavailable(job)));
      this.logger.error('Failed to enqueue conversion jobs: ' + String(error));
      throw new BadRequestException({
        code: 'CONVERSION_QUEUE_UNAVAILABLE',
        message: 'Conversion job could not be queued',
      });
    }
    const events = jobs.map((job) => ({
      actorUserId: job.createdBy,
      organizationId: job.organizationId,
      action: 'CONVERSION_JOB_CREATED',
      resourceType: 'CONVERSION_JOB',
      resourceId: job.id,
    }));
    if (this.audit.appendMany) await this.audit.appendMany(events);
    else await Promise.all(events.map((event) => this.audit.append(event)));
  }

  private markQueueUnavailable(job: ConversionJobRecord): Promise<boolean> {
    return this.jobs.markFailed(
      job.id,
      'CONVERSION_QUEUE_UNAVAILABLE',
      'Conversion job could not be queued',
      undefined,
      job.executionGeneration ?? 0,
    );
  }

  listQueueProjects(userId: string, organizationHeader?: string): Promise<ProjectRecord[]> {
    return this.access.listQueueProjects(userId, organizationHeader);
  }

  async listOperationalJobs(
    userId: string,
    organizationHeader: string | undefined,
    filters: {
      organizationId?: string;
      projectId?: string;
      serviceMode?: OperationalServiceModel;
      status?: ConversionJobStatus;
      conversionType?: ConversionType;
      from?: string;
      to?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<OperationalMonitoringListResponse> {
    const scope = await this.access.resolveMonitoringScope(userId, organizationHeader);
    const orgMap = new Map(scope.organizations.map((org) => [org.id, org]));
    const projectMap = new Map(scope.projects.map((proj) => [proj.id, proj]));

    const organizationsList = scope.organizations.map((org) => ({
      id: org.id,
      name: org.name,
      serviceMode: resolveOperationalServiceMode(org.serviceMode),
    }));
    const projectsList = scope.projects.map((proj) => ({
      id: proj.id,
      name: proj.name,
      organizationId: proj.organizationId,
      serviceMode: resolveOperationalServiceMode(orgMap.get(proj.organizationId)?.serviceMode),
    }));

    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters.limit) || 20));

    let allowedOrgIds: string[] | undefined =
      scope.scope === 'PLATFORM' ? undefined : scope.organizations.map((org) => org.id);
    if (filters.serviceMode) {
      const matchingOrgIds = organizationsList
        .filter((org) => org.serviceMode === filters.serviceMode)
        .map((org) => org.id);
      allowedOrgIds = allowedOrgIds
        ? allowedOrgIds.filter((id) => matchingOrgIds.includes(id))
        : matchingOrgIds;
    }
    if (filters.organizationId) {
      allowedOrgIds = allowedOrgIds
        ? allowedOrgIds.filter((id) => id === filters.organizationId)
        : scope.scope === 'PLATFORM'
          ? [filters.organizationId]
          : [];
    }

    let allowedProjectIds: string[] | undefined =
      scope.scope === 'ASSIGNED' ? scope.projects.map((p) => p.id) : undefined;
    if (filters.projectId) {
      const inScope =
        scope.scope === 'PLATFORM' || scope.projects.some((p) => p.id === filters.projectId);
      allowedProjectIds = inScope ? [filters.projectId] : [];
    }

    const fromDate = filters.from ? new Date(filters.from) : undefined;
    const toDate = filters.to ? new Date(filters.to) : undefined;

    if (!this.jobs.queryOperationalJobs) {
      return {
        items: [],
        total: 0,
        page,
        limit,
        metrics: {
          total: 0,
          queued: 0,
          processing: 0,
          completed: 0,
          failed: 0,
          dead: 0,
          cancelled: 0,
        },
        scope: scope.scope,
        organizations: organizationsList,
        projects: projectsList,
      };
    }

    const result = await this.jobs.queryOperationalJobs({
      organizationIds: allowedOrgIds,
      projectIds: allowedProjectIds,
      status: filters.status,
      conversionType: filters.conversionType,
      from: fromDate && !Number.isNaN(fromDate.getTime()) ? fromDate : undefined,
      to: toDate && !Number.isNaN(toDate.getTime()) ? toDate : undefined,
      search: filters.search,
      page,
      limit,
    });

    const items = result.items.map((job) => this.toOperationalSummary(job, orgMap, projectMap));

    return {
      items,
      total: result.total,
      page,
      limit,
      metrics: result.counts,
      scope: scope.scope,
      organizations: organizationsList,
      projects: projectsList,
    };
  }

  async getOperationalJobDetail(
    userId: string,
    organizationHeader: string | undefined,
    id: string,
  ): Promise<OperationalJobDetail> {
    const scope = await this.access.resolveMonitoringScope(userId, organizationHeader);
    const job = await this.jobs.findByIdAnyOrganization(id);
    if (!job) throw this.notFound();

    const orgAllowed =
      scope.scope === 'PLATFORM'
        ? !organizationHeader?.trim() || job.organizationId === organizationHeader.trim()
        : scope.organizations.some((org) => org.id === job.organizationId);
    const projAllowed =
      scope.scope === 'ASSIGNED' ? scope.projects.some((proj) => proj.id === job.projectId) : true;
    if (!orgAllowed || !projAllowed) {
      throw this.notFound();
    }

    const orgMap = new Map(scope.organizations.map((org) => [org.id, org]));
    const projectMap = new Map(scope.projects.map((proj) => [proj.id, proj]));
    const summary = this.toOperationalSummary(job, orgMap, projectMap);

    const statusHistory: OperationalJobDetail['statusHistory'] = [
      {
        status: ConversionJobStatus.QUEUED,
        timestamp: job.createdAt,
        note: 'Job submitted to conversion queue',
      },
    ];
    if (job.startedAt) {
      statusHistory.push({
        status: ConversionJobStatus.PROCESSING,
        timestamp: job.startedAt,
        note: `Worker started execution (attempt ${Math.max(1, job.attemptCount)}/${job.maxAttempts})`,
      });
    }
    if (
      job.completedAt ||
      [
        ConversionJobStatus.COMPLETED,
        ConversionJobStatus.FAILED,
        ConversionJobStatus.DEAD,
        ConversionJobStatus.CANCELLED,
      ].includes(job.status)
    ) {
      statusHistory.push({
        status: job.status,
        timestamp: job.completedAt ?? job.updatedAt,
        note:
          job.status === ConversionJobStatus.COMPLETED
            ? 'Conversion completed'
            : summary.errorMessage || `Ended with status ${job.status}`,
      });
    }

    return {
      ...summary,
      statusHistory,
    };
  }

  async getWorkerHealth(
    userId: string,
    organizationHeader?: string,
  ): Promise<OperationalWorkerHealthResponse> {
    const scope = await this.access.resolveMonitoringScope(userId, organizationHeader);
    const health: ConversionQueueHealth = this.queue.getHealth
      ? await this.queue.getHealth()
      : {
          workerEnabled: false,
          queueConnected: false,
          workerAvailable: false,
          workerCount: 0,
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
          checkedAt: new Date().toISOString(),
        };

    const orgIds =
      scope.scope === 'PLATFORM' ? undefined : scope.organizations.map((org) => org.id);
    const projIds = scope.scope === 'ASSIGNED' ? scope.projects.map((proj) => proj.id) : undefined;
    const lastCompleted = this.jobs.findLatestCompletedAt
      ? await this.jobs.findLatestCompletedAt(orgIds, projIds)
      : null;

    return {
      ...health,
      lastCompletedAt: lastCompleted ? lastCompleted.toISOString() : null,
    };
  }

  /**
   * The shared queue as the worker will serve it, for showing fair queueing between
   * organizations. Viewers outside platform scope see other tenants only as anonymous rows.
   */
  async getLiveQueueOrder(
    userId: string,
    organizationHeader?: string,
  ): Promise<LiveQueueOrderResponse> {
    const scope = await this.access.resolveMonitoringScope(userId, organizationHeader);
    const deliveries = this.queue.listLiveOrder
      ? await this.queue.listLiveOrder(LIVE_QUEUE_LIMIT)
      : [];
    const ids = [...new Set(deliveries.flatMap((delivery) => delivery.conversionJobIds))];
    const records =
      ids.length && this.jobs.findManyAnyOrganization
        ? await this.jobs.findManyAnyOrganization(ids)
        : [];
    const jobById = new Map(records.map((job) => [job.id, job]));
    const orgMap = new Map(scope.organizations.map((org) => [org.id, org]));
    const projectMap = new Map(scope.projects.map((project) => [project.id, project]));
    const inScope = (job: ConversionJobRecord) =>
      scope.scope === 'PLATFORM' ||
      (orgMap.has(job.organizationId) &&
        (scope.scope !== 'ASSIGNED' || projectMap.has(job.projectId)));

    let position = 0;
    const items = deliveries.map((delivery): LiveQueueOrderItem => {
      const jobs = delivery.conversionJobIds.flatMap((id) => jobById.get(id) ?? []);
      const first = jobs[0];
      const visible = Boolean(first && inScope(first));
      return {
        position: delivery.state === 'WAITING' ? ++position : null,
        state: delivery.state,
        deliveryId: delivery.deliveryId,
        visible,
        organizationId: visible ? first.organizationId : null,
        organizationName: visible
          ? (orgMap.get(first.organizationId)?.name ?? first.organizationId)
          : 'Another organization',
        projectName: visible ? (projectMap.get(first.projectId)?.name ?? null) : null,
        programCount: delivery.conversionJobIds.length,
        programs: visible
          ? jobs.flatMap((job) => (job.screenId ? [job.screenId] : [])).slice(0, 10)
          : [],
        tier: delivery.tier,
        fairnessRank: delivery.fairnessRank,
        queuePriority: delivery.queuePriority,
        enqueuedAt: delivery.enqueuedAt,
        startedAt: delivery.startedAt,
      };
    });
    const waitingItems = items.filter((item) => item.state === 'WAITING');
    return {
      fairQueueing: true,
      running: items.length - waitingItems.length,
      waiting: waitingItems.length,
      organizationsWaiting: new Set(
        waitingItems.map((item) => item.organizationId ?? `hidden-${item.deliveryId}`),
      ).size,
      items,
      checkedAt: new Date().toISOString(),
    };
  }

  private toOperationalSummary(
    job: ConversionJobRecord,
    orgMap: Map<string, OrganizationRecord>,
    projectMap: Map<string, ProjectRecord>,
  ): OperationalJobSummary {
    const org = orgMap.get(job.organizationId);
    const project = projectMap.get(job.projectId);
    const serviceMode = resolveOperationalServiceMode(org?.serviceMode);
    const failureCategory =
      job.status === ConversionJobStatus.FAILED || job.status === ConversionJobStatus.DEAD
        ? classifyFailureCategory(job.errorCode, job.errorMessage)
        : 'UNKNOWN';
    const durationMs =
      job.startedAt && job.completedAt
        ? Math.max(0, new Date(job.completedAt).getTime() - new Date(job.startedAt).getTime())
        : null;

    return {
      id: job.id,
      correlationId: job.id,
      organizationId: job.organizationId,
      organizationName: org?.name || job.organizationId,
      projectId: job.projectId,
      projectName: project?.name || job.projectId,
      serviceMode,
      screenId: job.screenId,
      conversionType: job.conversionType,
      status: job.status,
      priority: job.priority,
      attemptCount: job.attemptCount,
      maxAttempts: job.maxAttempts,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      durationMs,
      errorCode: job.errorCode,
      errorMessage: sanitizeOperationalErrorMessage(job.errorMessage),
      failureCategory,
      responsibility:
        failureCategory === 'INFRASTRUCTURE' ? 'ALSM_OPERATIONS' : 'CUSTOMER_OR_STAFF',
      toolVersion: job.toolVersion,
    };
  }

  async list(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<ConversionJobRecord[]> {
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    await this.access.requireAssignment(userId, organization.id, projectId);
    await this.projects.getForOrganization(projectId, organization.id);
    return this.jobs.listByProject(projectId, organization.id);
  }

  async listByScreen(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    screenId: string,
  ): Promise<ConversionJobRecord[]> {
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    await this.access.requireAssignment(userId, organization.id, projectId);
    await this.projects.getForOrganization(projectId, organization.id);
    return this.jobs.listByScreen(projectId, screenId, organization.id);
  }

  async get(
    userId: string,
    organizationHeader: string | undefined,
    id: string,
  ): Promise<ConversionJobRecord> {
    let job = await this.jobs.findByIdAnyOrganization(id);
    if (!job) {
      const organization = await this.organizationContext.resolve(userId, organizationHeader);
      job = await this.jobs.findById(id, organization.id);
    }
    if (!job) throw this.notFound();
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      job.projectId,
    );
    if (organization.id !== job.organizationId) throw this.notFound();
    await this.access.requireAssignment(userId, organization.id, job.projectId);
    await this.projects.getForOrganization(job.projectId, organization.id);
    return job;
  }

  async retry(
    userId: string,
    organizationHeader: string | undefined,
    id: string,
    reason?: string,
  ): Promise<ConversionJobRecord> {
    let targetOrgId: string;
    let retryScope: 'ORGANIZATION' | 'OPERATIONS' = 'ORGANIZATION';

    try {
      const organization = await this.organizationContext.resolve(userId, organizationHeader);
      this.authorization.require(organization, userId, [
        OrganizationRole.OWNER,
        OrganizationRole.ADMIN,
        OrganizationRole.MEMBER,
      ]);
      const existing = await this.jobs.findById(id, organization.id);
      if (!existing) throw this.notFound();
      await this.access.requireAssignment(userId, organization.id, existing.projectId);
      await this.projects.getForOrganization(existing.projectId, organization.id);
      await this.contractBilling?.assertProjectAction(existing.projectId, organization.id, 'CONVERSION_START');
      await this.requireSourceAccess(
        organization.id,
        existing.projectId,
        existing.inputReference,
        existing.screenId,
      );
      targetOrgId = organization.id;
    } catch (err) {
      const scope =
        typeof this.access.resolveMonitoringScope === 'function'
          ? await this.access.resolveMonitoringScope(userId, organizationHeader).catch(() => null)
          : null;
      if (
        !scope ||
        scope.scope !== 'PLATFORM' ||
        !scope.permissions.includes('conversions.retry')
      ) {
        throw err;
      }
      const existing = await this.jobs.findByIdAnyOrganization(id);
      if (!existing) throw this.notFound();
      const targetOrg = scope.organizations.find((o) => o.id === existing.organizationId);
      if (targetOrg?.status === 'SUSPENDED') {
        throw new ForbiddenException({
          code: 'ORGANIZATION_SUSPENDED',
          message: 'Cannot retry conversions for a suspended organization',
        });
      }
      targetOrgId = existing.organizationId;
      retryScope = 'OPERATIONS';
    }

    const fairnessRank = await this.fairnessRank(targetOrgId);
    const job = await this.jobs.retry(id, targetOrgId);
    if (!job) throw this.notFound();
    try {
      await this.queue.enqueue(job.id, job.priority, job.executionGeneration ?? 0, {
        fairnessRank,
        organizationId: targetOrgId,
      });
    } catch (error) {
      await this.jobs.markFailed(
        job.id,
        'CONVERSION_QUEUE_UNAVAILABLE',
        'Conversion job could not be queued',
        undefined,
        job.executionGeneration ?? 0,
      );
      this.logger.error(`Failed to re-enqueue retried conversion job ${job.id}: ${String(error)}`);
      throw new BadRequestException({
        code: 'CONVERSION_QUEUE_UNAVAILABLE',
        message: 'Conversion job could not be queued',
      });
    }
    await this.audit.append({
      actorUserId: userId,
      organizationId: targetOrgId,
      action: 'CONVERSION_JOB_RETRIED',
      resourceType: 'CONVERSION_JOB',
      resourceId: job.id,
      metadata: {
        outcome: 'QUEUED',
        scope: retryScope,
        ...(reason?.trim() ? { reason: reason.trim().slice(0, 200) } : {}),
      },
    });
    return job;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'JOB_NOT_FOUND',
      message: 'Conversion job was not found',
    });
  }

  private async requireSourceAccess(
    organizationId: string,
    projectId: string,
    inputReference: string | undefined,
    screenId?: string,
  ): Promise<void> {
    if (!inputReference) return;
    const candidates = screenId
      ? [await this.screens.findById(screenId, organizationId)]
      : await this.screens.listByProject(projectId, organizationId);
    if (
      !candidates.some(
        (screen) =>
          screen?.projectId === projectId &&
          screen.organizationId === organizationId &&
          screen.inputReference === inputReference,
      )
    ) {
      throw new BadRequestException({
        code: 'CONVERSION_SOURCE_NOT_ACCESSIBLE',
        message: 'Conversion source is not available in this project',
      });
    }
  }

  private async loadRunRecord(runId: string): Promise<AiRemediationRunRecord | null> {
    if (!this.remediationRunModel) return this.aiRemediationRuns.get(runId) ?? null;
    const doc = await this.remediationRunModel.findOne({ runId }).lean().exec();
    if (!doc) return null;
    return this.toRemediationRunRecord(doc);
  }

  private toRemediationRunRecord(doc: AiRemediationRun): AiRemediationRunRecord {
    return {
      runId: doc.runId,
      projectId: doc.projectId,
      screenId: doc.screenId,
      organizationId: doc.organizationId,
      status: doc.status as AiRemediationRunStatus,
      createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
      updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : new Date().toISOString(),
      diagnosticErrorCode: doc.diagnosticErrorCode,
      diagnosticErrorMessage: doc.diagnosticErrorMessage,
      sourceHash: doc.sourceHash,
      provider: doc.provider,
      model: doc.model,
      deterministicApplied: doc.deterministicApplied,
      parserVerified: doc.parserVerified,
      requiresReview: doc.requiresReview,
      semanticWarnings: doc.semanticWarnings,
      summary: doc.summary,
      patches: doc.patches,
      conversionJobId: doc.conversionJobId,
      errorCode: doc.errorCode,
      errorMessage: doc.errorMessage,
      attempts: doc.attempts,
      approvedBy: doc.approvedBy,
      approvedAt: doc.approvedAt ? new Date(doc.approvedAt).toISOString() : undefined,
      timingsMs: doc.timingsMs,
    };
  }

  async getLatestAiRemediation(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    screenId: string,
  ): Promise<AiRemediationRunRecord | null> {
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    if (this.remediationRunModel) {
      const doc = await this.remediationRunModel
        .findOne({ organizationId: organization.id, projectId, screenId })
        .sort({ createdAt: -1 })
        .lean()
        .exec();
      return doc ? this.toRemediationRunRecord(doc) : null;
    }
    const key = `${organization.id}:${projectId}:${screenId}`;
    const runId = this.latestAiRemediationByScreen.get(key);
    if (!runId) return null;
    return this.aiRemediationRuns.get(runId) ?? null;
  }

  async aiRemediate(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    screenId: string,
  ): Promise<AiRemediationRunRecord> {
    // Checked before the stored source is patched, not only when the new job is created.
    const { organization } = await this.resolveWritableProject(userId, organizationHeader, projectId);
    const screen = await this.screens.findById(screenId, organization.id);
    if (!screen || screen.projectId !== projectId) throw new NotFoundException('Screen not found');

    const storageRoot = process.env.STORAGE_ROOT || './storage';
    const projectSourcesDir = path.resolve(storageRoot, `sources/${projectId}`);
    const targetFilePath = this.locateScreenSource(projectSourcesDir, screen.name);

    if (!targetFilePath || !fs.existsSync(targetFilePath)) {
      throw new NotFoundException(`Source file ${screen.name} not found for AI remediation`);
    }

    const recentJobs = await this.jobs.listByScreen(screenId, projectId, organization.id);
    const latestFailedJob = recentJobs.find(
      (j) => j.status === ConversionJobStatus.FAILED || j.status === ConversionJobStatus.DEAD,
    );

    if (
      latestFailedJob &&
      !isErrorRemediableByAi(latestFailedJob.errorCode, latestFailedJob.errorMessage)
    ) {
      throw new UnprocessableEntityException({
        code: 'AI_REMEDIATION_NOT_APPLICABLE',
        message: `AI remediation cannot fix infrastructure/dependency error (${latestFailedJob.errorCode || 'UNKNOWN'}).`,
      });
    }

    const screenKey = `${organization.id}:${projectId}:${screenId}`;
    const currentSourceHash = computeSourceHash(await fs.promises.readFile(targetFilePath, 'utf8'));
    const activeStatuses = [
      'QUEUED',
      'PREPARING_CONTEXT',
      'AI_ANALYZING',
      'VALIDATING_PATCH',
      'RECONVERTING',
      'AWAITING_APPROVAL',
    ];
    // A proposal waiting for approval belongs to the source it was written for; once the source changed it is stale.
    const isLiveRun = (run: { status: string; sourceHash?: string }) =>
      run.status !== 'AWAITING_APPROVAL' || run.sourceHash === currentSourceHash;
    if (this.remediationRunModel) {
      const activeDoc = await this.remediationRunModel
        .findOne({
          organizationId: organization.id,
          projectId,
          screenId,
          status: { $in: activeStatuses },
        })
        .sort({ createdAt: -1 })
        .lean()
        .exec();
      if (activeDoc && isLiveRun(activeDoc)) {
        return this.toRemediationRunRecord(activeDoc);
      }
    } else {
      const existingRunId = this.latestAiRemediationByScreen.get(screenKey);
      const existingRun = existingRunId ? this.aiRemediationRuns.get(existingRunId) : undefined;
      if (existingRun && activeStatuses.includes(existingRun.status) && isLiveRun(existingRun)) {
        return existingRun;
      }
    }

    // Re-running on byte-identical source that already failed just spends tokens again.
    const priorAttempt = await this.findNonRetryablePriorRun(organization.id, projectId, screenId, currentSourceHash);
    if (priorAttempt) {
      throw new UnprocessableEntityException({
        code: 'AI_REMEDIATION_ALREADY_ATTEMPTED',
        message:
          `AI Fix already ran on this exact source and failed (${priorAttempt.errorCode}). ` +
          'Change the source, or re-run the conversion if the converter was updated, instead of repeating AI Fix.',
        runId: priorAttempt.runId,
        previousErrorCode: priorAttempt.errorCode,
      });
    }

    const now = new Date().toISOString();
    const runId = randomUUID();
    const run: AiRemediationRunRecord = {
      runId,
      projectId,
      screenId,
      organizationId: organization.id,
      status: 'QUEUED',
      createdAt: now,
      updatedAt: now,
      diagnosticErrorCode: latestFailedJob?.errorCode,
      diagnosticErrorMessage: latestFailedJob?.errorMessage,
      timingsMs: {},
    };
    if (this.remediationRunModel) {
      await this.remediationRunModel
        .create({
          runId,
          organizationId: organization.id,
          projectId,
          screenId,
          createdBy: userId,
          status: 'QUEUED',
          diagnosticErrorCode: latestFailedJob?.errorCode,
          diagnosticErrorMessage: latestFailedJob?.errorMessage,
          timingsMs: {},
        });
    } else {
      this.aiRemediationRuns.set(runId, run);
      this.latestAiRemediationByScreen.set(screenKey, runId);
    }

    const jobPayload = {
      runId,
      userId,
      organizationHeader,
      organizationId: organization.id,
      projectId,
      projectSourcesDir,
      screenId,
      screenName: screen.name,
      targetFilePath,
      latestFailedJob,
    };

    if (this.remediationQueue) {
      try {
        await this.remediationQueue.add(`ai-remediate-${runId}`, jobPayload, {
          jobId: runId,
          attempts: 1,
          removeOnComplete: 50,
          removeOnFail: 50,
        });
        return run;
      } catch (err) {
        this.logger.warn(`BullMQ ai-remediation enqueue failed (${String(err)}); executing in-process.`);
      }
    }

    void this.executeAiRemediationRun(run, jobPayload).catch((err) => {
      this.logger.error(`Failed to persist AI remediation run ${runId}: ${String(err)}`);
    });

    return run;
  }

  private async updateRun(run: AiRemediationRunRecord, patch: Partial<AiRemediationRunRecord>): Promise<void> {
    if (this.remediationRunModel) {
      await this.remediationRunModel
        .updateOne({ runId: run.runId }, { $set: patch })
        .exec();
    }
    Object.assign(run, patch, { updatedAt: new Date().toISOString() });
  }

  private async executeAiRemediationRun(
    run: AiRemediationRunRecord,
    ctx: {
      userId: string;
      organizationHeader?: string | undefined;
      organizationId: string;
      projectId: string;
      projectSourcesDir: string;
      screenId: string;
      screenName: string;
      targetFilePath: string;
      latestFailedJob?: ConversionJobRecord;
    },
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.updateRun(run, { status: 'PREPARING_CONTEXT' });
      const content = await fs.promises.readFile(ctx.targetFilePath, 'utf8');
      const sourceHash = computeSourceHash(content);
      await this.updateRun(run, { sourceHash });

      const conversionType =
        ctx.latestFailedJob?.conversionType ??
        (/\.(bms|dspf|txt)$/i.test(ctx.screenName)
          ? ConversionType.BMS_DSPF_TO_REACT
          : ConversionType.COBOL_TO_JAVA);

      const isCobol = conversionType === ConversionType.COBOL_TO_JAVA;

      // Before spending tokens: does the failure reproduce on the untouched source? If the converter parses it
      // fine, the original error did not come from the COBOL text and no edit can fix it.
      if (isCobol) {
        const baseline = await this.verifyPatchedCobolWithEngine(
          ctx.projectSourcesDir,
          ctx.targetFilePath,
          ctx.screenName,
          content,
        );
        if (baseline.executed && baseline.passed) {
          this.logger.warn(
            `[AI Remediation] Run ${run.runId}: ${ctx.screenName} parses cleanly as-is; skipping AI (failure not reproducible).`,
          );
          await this.updateRun(run, {
            status: 'FAILED',
            parserVerified: true,
            attempts: 0,
            errorCode: 'AI_REMEDIATION_NOT_REPRODUCIBLE',
            errorMessage:
              'The converter parses this source successfully on its own, so the earlier failure did not come from the COBOL text. ' +
              'No AI request was made and the source was not changed. Re-run the conversion.',
            timingsMs: { ...(run.timingsMs ?? {}), total: Date.now() - startedAt },
          });
          return;
        }
      }

      const maxAttempts = this.remediationMaxAttempts();
      const allPatches: CobolPatchEdit[] = [];
      const allWarnings = new Set<string>();
      let anyRequiresReview = false;
      let providerMs = 0;
      let workingSource = content;
      let errorForAi = ctx.latestFailedJob?.errorMessage;
      let remediated: RemediationOutcome | undefined;
      let parserVerified = false;
      let lastVerificationError: string | undefined;
      let attemptsUsed = 0;
      let accepted = false;

      for (let attempt = 1; attempt <= maxAttempts && !accepted; attempt += 1) {
        attemptsUsed = attempt;
        remediated = await this.remediateSourceWithLlm(
          {
            organizationId: ctx.organizationId,
            projectId: ctx.projectId,
            conversionJobId: ctx.latestFailedJob?.id ?? ctx.screenId,
            conversionType,
            fileName: ctx.screenName,
            sourceContent: workingSource,
            errorMessage: errorForAi,
          },
          run,
        );
        providerMs += run.timingsMs?.providerRequest ?? 0;
        allPatches.push(...remediated.patches);
        remediated.semanticWarnings.forEach((w) => allWarnings.add(w));
        anyRequiresReview = anyRequiresReview || remediated.requiresReview;

        await this.updateRun(run, {
          status: 'VALIDATING_PATCH',
          attempts: attempt,
          provider: remediated.provider,
          model: remediated.model,
          deterministicApplied: remediated.deterministicApplied,
          requiresReview: anyRequiresReview,
          semanticWarnings: [...allWarnings],
          summary: remediated.summary,
          patches: allPatches,
        });

        // Closed-loop parser check on a temporary working copy before mutating stored source
        if (!isCobol) {
          accepted = true;
          break;
        }
        const tVerify = Date.now();
        const verification = await this.verifyPatchedCobolWithEngine(
          ctx.projectSourcesDir,
          ctx.targetFilePath,
          ctx.screenName,
          remediated.fixedSource,
        );
        run.timingsMs = {
          ...(run.timingsMs ?? {}),
          parserVerification: (run.timingsMs?.parserVerification ?? 0) + (Date.now() - tVerify),
        };
        if (!verification.executed || verification.passed) {
          parserVerified = verification.executed && verification.passed;
          accepted = true;
          break;
        }

        // Feed the parser's new complaint back into the next round, unless it is the same one (no progress).
        lastVerificationError = verification.errorMessage;
        if (!lastVerificationError || lastVerificationError === errorForAi) break;
        workingSource = remediated.fixedSource;
        errorForAi = lastVerificationError;
      }

      run.timingsMs = { ...(run.timingsMs ?? {}), providerRequest: providerMs };
      if (!accepted || !remediated) {
        await this.updateRun(run, {
          status: 'FAILED',
          parserVerified: false,
          attempts: attemptsUsed,
          errorCode: 'AI_PATCH_FAILED_PARSER_VALIDATION',
          errorMessage:
            lastVerificationError ||
            'AI patch did not pass COBOL parser verification; original source preserved.',
          timingsMs: { ...(run.timingsMs ?? {}), total: Date.now() - startedAt },
        });
        return;
      }

      // Ensure source file has not been modified concurrently before applying patch
      const currentDiskContent = await fs.promises.readFile(ctx.targetFilePath, 'utf8');
      if (computeSourceHash(currentDiskContent) !== sourceHash) {
        await this.updateRun(run, {
          status: 'FAILED',
          errorCode: 'SOURCE_VERSION_CONFLICT',
          errorMessage: 'Source file changed during AI remediation; original source preserved.',
          timingsMs: { ...(run.timingsMs ?? {}), total: Date.now() - startedAt },
        });
        return;
      }

      // Preserve original source and the proposed patch in a durable versioned archive
      const archiveDir = this.remediationArchiveDir(ctx.projectId, run.runId);
      await fs.promises.mkdir(archiveDir, { recursive: true });
      await fs.promises.writeFile(path.join(archiveDir, `${ctx.screenName}.original`), currentDiskContent, 'utf8');
      await fs.promises.writeFile(path.join(archiveDir, `${ctx.screenName}.patched`), remediated.fixedSource, 'utf8');

      // A patch that touches numeric/currency/CICS logic is a proposal until a person approves it: the stored
      // source is only replaced by POST .../ai-remediate/:runId/apply.
      if (anyRequiresReview) {
        await Promise.resolve(
          this.audit.append({
            actorUserId: ctx.userId,
            organizationId: ctx.organizationId,
            action: 'AI_REMEDIATION_PROPOSED',
            resourceType: 'SCREEN',
            resourceId: ctx.screenId,
            metadata: {
              runId: run.runId,
              projectId: ctx.projectId,
              screenName: ctx.screenName,
              sourceHash,
              provider: remediated.provider,
              model: remediated.model,
              parserVerified: String(parserVerified),
              attempts: String(attemptsUsed),
            },
          }),
        ).catch(() => {});
        this.logger.log(
          `[AI Remediation] ${ctx.screenName}: patch needs approval before it is applied (provider=${remediated.provider}, parserVerified=${parserVerified}).`,
        );
        await this.updateRun(run, {
          status: 'AWAITING_APPROVAL',
          parserVerified,
          attempts: attemptsUsed,
          timingsMs: { ...(run.timingsMs ?? {}), total: Date.now() - startedAt },
        });
        return;
      }

      await this.updateRun(run, { attempts: attemptsUsed });
      await this.commitRemediationAndReconvert(
        run,
        ctx,
        {
          fixedSource: remediated.fixedSource,
          sourceHash,
          provider: remediated.provider,
          model: remediated.model,
          parserVerified,
          requiresReview: false,
          summary: remediated.summary,
        },
        startedAt,
      );
    } catch (error) {
      const errObj = error as { code?: string; message?: string; response?: { code?: string; message?: string } };
      const code = errObj?.code || errObj?.response?.code || 'AI_REMEDIATION_FAILED';
      const message =
        errObj?.message || errObj?.response?.message || 'AI remediation failed unexpectedly';
      this.logger.warn(`[AI Remediation] Run ${run.runId} failed (${code}): ${message}`);
      await this.updateRun(run, {
        status: 'FAILED',
        errorCode: code,
        errorMessage: message,
        timingsMs: { ...(run.timingsMs ?? {}), total: Date.now() - startedAt },
      });
    }
  }

  private remediationMaxAttempts(): number {
    const raw = Number(this.config?.get('AI_REMEDIATION_MAX_ATTEMPTS') ?? process.env.AI_REMEDIATION_MAX_ATTEMPTS);
    if (!Number.isFinite(raw) || raw < 1) return REMEDIATION_DEFAULT_MAX_ATTEMPTS;
    return Math.min(REMEDIATION_HARD_MAX_ATTEMPTS, Math.floor(raw));
  }

  private remediationArchiveDir(projectId: string, runId: string): string {
    return path.resolve(process.env.STORAGE_ROOT || './storage', `remediations/${projectId}/${runId}`);
  }

  private locateScreenSource(projectSourcesDir: string, screenName: string): string {
    let found = '';
    const scan = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) scan(path.join(dir, ent.name));
        else if (ent.name.toLowerCase() === screenName.toLowerCase()) found = path.join(dir, ent.name);
      }
    };
    scan(projectSourcesDir);
    return found;
  }

  /** The most recent recent run on this exact source that failed in a way a repeat cannot change. */
  private async findNonRetryablePriorRun(
    organizationId: string,
    projectId: string,
    screenId: string,
    sourceHash: string,
  ): Promise<{ runId: string; errorCode: string } | null> {
    const since = Date.now() - REMEDIATION_RETRY_BLOCK_WINDOW_MS;
    const qualifies = (run: { status?: string; sourceHash?: string; errorCode?: string; createdAt?: Date | string }) =>
      run.status === 'FAILED' &&
      run.sourceHash === sourceHash &&
      REMEDIATION_NOT_RETRYABLE_CODES.includes(run.errorCode ?? '') &&
      (!run.createdAt || new Date(run.createdAt).getTime() >= since);
    if (this.remediationRunModel) {
      const doc = await this.remediationRunModel
        .findOne({
          organizationId,
          projectId,
          screenId,
          sourceHash,
          status: { $in: ['FAILED'] },
          errorCode: { $in: REMEDIATION_NOT_RETRYABLE_CODES },
        })
        .sort({ createdAt: -1 })
        .lean()
        .exec();
      return doc && qualifies(doc) ? { runId: doc.runId, errorCode: doc.errorCode as string } : null;
    }
    for (const run of this.aiRemediationRuns.values()) {
      if (run.organizationId === organizationId && run.projectId === projectId && run.screenId === screenId && qualifies(run)) {
        return { runId: run.runId, errorCode: run.errorCode as string };
      }
    }
    return null;
  }

  /** Writes the verified patch over the stored source, audits it and starts the re-conversion. */
  private async commitRemediationAndReconvert(
    run: AiRemediationRunRecord,
    ctx: {
      userId: string;
      organizationHeader?: string | undefined;
      organizationId: string;
      projectId: string;
      screenId: string;
      screenName: string;
      targetFilePath: string;
    },
    patch: {
      fixedSource: string;
      sourceHash: string;
      provider?: string;
      model?: string;
      parserVerified: boolean;
      requiresReview: boolean;
      summary?: string;
    },
    startedAt: number,
    approvedBy?: string,
  ): Promise<void> {
    await fs.promises.writeFile(ctx.targetFilePath, patch.fixedSource, 'utf8');
    await Promise.resolve(
      this.audit.append({
        actorUserId: ctx.userId,
        organizationId: ctx.organizationId,
        action: 'AI_REMEDIATION_APPLIED',
        resourceType: 'SCREEN',
        resourceId: ctx.screenId,
        metadata: {
          runId: run.runId,
          projectId: ctx.projectId,
          screenName: ctx.screenName,
          sourceHash: patch.sourceHash,
          provider: patch.provider ?? '',
          model: patch.model ?? '',
          parserVerified: String(patch.parserVerified),
          requiresReview: String(patch.requiresReview),
          approved: String(Boolean(approvedBy)),
          remediatedFileReference: `remediations/${ctx.projectId}/${run.runId}/${ctx.screenName}.patched`,
        },
      }),
    ).catch(() => {});

    this.logger.log(
      `[AI Remediation] Patched ${ctx.screenName} (provider=${patch.provider}, parserVerified=${patch.parserVerified}, approved=${Boolean(approvedBy)}): ${patch.summary ?? ''}`,
    );

    await this.updateRun(run, { status: 'RECONVERTING', parserVerified: patch.parserVerified });
    const job = await this.create(ctx.userId, ctx.organizationHeader, ctx.projectId, { screenId: ctx.screenId });
    await this.updateRun(run, {
      status: 'COMPLETED',
      conversionJobId: job.id,
      ...(approvedBy ? { approvedBy, approvedAt: new Date().toISOString() } : {}),
      ...(approvedBy ? {} : { timingsMs: { ...(run.timingsMs ?? {}), total: Date.now() - startedAt } }),
    });
  }

  /** Approves a proposed patch (status AWAITING_APPROVAL), applies it to the stored source and re-converts. */
  async applyAiRemediation(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    screenId: string,
    runId: string,
  ): Promise<AiRemediationRunRecord> {
    const { organization } = await this.resolveWritableProject(userId, organizationHeader, projectId);
    const run = await this.loadRunRecord(runId);
    if (!run || run.organizationId !== organization.id || run.projectId !== projectId || run.screenId !== screenId) {
      throw new NotFoundException('AI remediation run not found');
    }
    if (run.status !== 'AWAITING_APPROVAL') {
      throw new ConflictException({
        code: 'AI_REMEDIATION_NOT_AWAITING_APPROVAL',
        message: `This AI remediation run is ${run.status}, not waiting for approval.`,
      });
    }
    const screen = await this.screens.findById(screenId, organization.id);
    if (!screen || screen.projectId !== projectId) throw new NotFoundException('Screen not found');
    const projectSourcesDir = path.resolve(process.env.STORAGE_ROOT || './storage', `sources/${projectId}`);
    const targetFilePath = this.locateScreenSource(projectSourcesDir, screen.name);
    if (!targetFilePath) throw new NotFoundException(`Source file ${screen.name} not found for AI remediation`);

    const current = await fs.promises.readFile(targetFilePath, 'utf8');
    if (!run.sourceHash || computeSourceHash(current) !== run.sourceHash) {
      await this.updateRun(run, {
        status: 'FAILED',
        errorCode: 'SOURCE_VERSION_CONFLICT',
        errorMessage: 'The source changed after this patch was proposed; it was not applied. Run AI Fix again.',
      });
      throw new ConflictException({
        code: 'SOURCE_VERSION_CONFLICT',
        message: 'The source changed after this patch was proposed; it was not applied. Run AI Fix again.',
      });
    }
    const patchedPath = path.join(this.remediationArchiveDir(projectId, runId), `${screen.name}.patched`);
    if (!fs.existsSync(patchedPath)) {
      throw new NotFoundException('The proposed patch is no longer available');
    }
    const fixedSource = await fs.promises.readFile(patchedPath, 'utf8');
    await this.commitRemediationAndReconvert(
      run,
      {
        userId,
        organizationHeader,
        organizationId: organization.id,
        projectId,
        screenId,
        screenName: screen.name,
        targetFilePath,
      },
      {
        fixedSource,
        sourceHash: run.sourceHash,
        provider: run.provider,
        model: run.model,
        parserVerified: run.parserVerified === true,
        requiresReview: run.requiresReview === true,
        summary: run.summary,
      },
      Date.now(),
      userId,
    );
    return run;
  }

  private async verifyPatchedCobolWithEngine(
    projectSourcesDir: string,
    targetFilePath: string,
    screenName: string,
    patchedSource: string,
  ): Promise<{ executed: boolean; passed: boolean; errorMessage?: string }> {
    const configuredJar = this.config?.get<string>('TOOL2JAVA_JAR_PATH');
    const jarCandidates = [
      configuredJar ? path.resolve(process.cwd(), configuredJar) : '',
      path.resolve(process.cwd(), '../ALSM_TOOL_BE/target/akaBatch-1.0.jar'),
      path.resolve(process.cwd(), '../ALSM_TOOL/tool2java/target/akaBatch-1.0.jar'),
    ].filter(Boolean);
    const jarPath = jarCandidates.find((p) => fs.existsSync(p));
    if (!jarPath) {
      return { executed: false, passed: false };
    }

    const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-ai-verify-'));
    const tempProjectDir = path.join(workDir, 'src');
    const tempOutDir = path.join(workDir, 'out');
    try {
      const relTarget = path.relative(projectSourcesDir, targetFilePath);
      await fs.promises.cp(projectSourcesDir, tempProjectDir, {
        recursive: true,
        filter: (src) => {
          const st = fs.statSync(src);
          if (st.isDirectory()) return true;
          const rel = path.relative(projectSourcesDir, src);
          if (rel === relTarget) return true;
          return /\.(cpy|mac|copy)$/i.test(src);
        },
      });
      const tempTarget = path.join(tempProjectDir, relTarget);
      await fs.promises.mkdir(path.dirname(tempTarget), { recursive: true });
      await fs.promises.writeFile(tempTarget, patchedSource, 'utf8');
      await fs.promises.mkdir(tempOutDir, { recursive: true });

      const configProp = [
        path.join(path.dirname(jarPath), 'Config.properties'),
        path.join(path.dirname(jarPath), '..', 'Config.properties'),
      ].find((p) => fs.existsSync(p));
      if (configProp) {
        await fs.promises.copyFile(configProp, path.join(workDir, 'Config.properties')).catch(() => {});
      }

      const javaExe = this.config?.get<string>('JAVA_EXECUTABLE') || 'java';
      const relUnix = relTarget.split(path.sep).join('/');
      const warmRes = await this.cobolAdapter?.runWarmVerify(
        jarPath,
        tempProjectDir,
        tempOutDir,
        [relUnix],
        45_000,
      );
      const res =
        warmRes ??
        (await runConversionTool(
          javaExe,
          [
            '-XX:+TieredCompilation',
            '-XX:TieredStopAtLevel=1',
            '-Xms128m',
            '-Xmx512m',
            '-jar',
            jarPath,
            '-project',
            tempProjectDir,
            '-odir',
            tempOutDir,
            '-basePackage',
            'jp.co.alsm.batch',
            '-only',
            relUnix,
            '-noverify',
          ],
          { cwd: workDir, timeoutMs: 45_000 },
        ));

      const reportPath = path.join(tempOutDir, 'conversion_report.json');
      if (fs.existsSync(reportPath)) {
        const report = JSON.parse(await fs.promises.readFile(reportPath, 'utf8')) as {
          converted?: number;
          failures?: Array<{ programId?: string; reason?: string }>;
        };
        if ((report.converted ?? 0) > 0 && (!report.failures || report.failures.length === 0)) {
          return { executed: true, passed: true };
        }
        const reason = report.failures?.[0]?.reason || `${screenName} failed parser verification`;
        return { executed: true, passed: false, errorMessage: reason };
      }
      return {
        executed: true,
        passed: res.code === 0 && !res.timedOut,
        errorMessage: res.stderr || res.stdout || 'Parser verification failed',
      };
    } catch (err) {
      return {
        executed: true,
        passed: false,
        errorMessage: err instanceof Error ? err.message : 'Parser verification error',
      };
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async remediateSourceWithLlm(
    params: {
      organizationId: string;
      projectId: string;
      conversionJobId: string;
      conversionType: ConversionType;
      fileName: string;
      sourceContent: string;
      errorMessage?: string;
    },
    run?: AiRemediationRunRecord,
  ): Promise<RemediationOutcome> {
    const {
      organizationId,
      projectId,
      conversionJobId,
      conversionType,
      fileName,
      sourceContent,
      errorMessage,
    } = params;
    const rawEnabled =
      this.config?.get<boolean | string>('AI_VALIDATION_ENABLED') ??
      process.env.AI_VALIDATION_ENABLED;
    if (rawEnabled !== true && String(rawEnabled).trim().toLowerCase() !== 'true') {
      throw new ServiceUnavailableException({
        code: 'AI_REMEDIATION_DISABLED',
        message: 'AI remediation is disabled because AI_VALIDATION_ENABLED is not true',
      });
    }

    const tContext = Date.now();
    const diagnostic = parseConversionDiagnostic(errorMessage);
    const deterministic = tryDeterministicCobolFix(sourceContent, fileName, diagnostic);
    if (deterministic) {
      if (run) {
        run.timingsMs = { ...(run.timingsMs ?? {}), contextAndRules: Date.now() - tContext };
      }
      return {
        fixedSource: deterministic.fixedSource,
        summary:
          deterministic.appliedEdits[0]?.explanation ||
          'Deterministic ANSI-85 syntax normalization applied',
        provider: 'deterministic-rules',
        model: 'cobol-rule-normalizer-v1',
        deterministicApplied: true,
        requiresReview: deterministic.requiresReview,
        semanticWarnings: deterministic.semanticWarnings,
        patches: deterministic.appliedEdits,
      };
    }

    const context = buildCobolRemediationContext(sourceContent, diagnostic);
    if (run) {
      run.timingsMs = { ...(run.timingsMs ?? {}), contextAndRules: Date.now() - tContext };
      await this.updateRun(run, { status: 'AI_ANALYZING' });
    }

    const normalizedProvider = (
      this.config?.get<string>('AI_PROVIDER') ??
      process.env.AI_PROVIDER ??
      'openai'
    )
      .trim()
      .toLowerCase();
    const isClaudeOrOpenAi = normalizedProvider === 'openai' || normalizedProvider === 'claude';
    const isBms = /\.(bms|dspf|txt)$/i.test(fileName);
    const operation = 'AI_SUGGESTED_FIX' as const;
    const instructions = [
      `You are a senior ${isBms ? 'IBM 3270 BMS / IBM i DSPF' : 'IBM Enterprise COBOL'} compiler & modernization engineer.`,
      'Return ONLY minimal, targeted search-and-replace edits to fix the parse/syntax error without rewriting the entire file.',
      isBms
        ? 'Preserve all DFHMSD/DFHMDI/DFHMDF macro names, POS/LENGTH/ATTRB attributes, and column-72 continuation characters.'
        : 'Preserve all business logic, financial/currency semantics, file I/O, and ANSI-85 fixed-format columns (cols 1-7 indicator/sequence, cols 8-72 code).',
      'Each edit.search must be an exact multi-line or single-line substring copied verbatim from the provided source.',
      'If relatedOccurrences are provided, fix ALL related occurrences of the same root cause in one response.',
      'Keep explanation and semanticImpact concise (1 sentence, <= 120 chars each) so JSON output is never truncated.',
      'Return strictly JSON matching {"edits": [{"search": string, "replace": string, "explanation": string, "semanticImpact": string}], "summary": string}.',
    ].join(' ');

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['edits', 'summary'],
      properties: {
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['search', 'replace'],
            properties: {
              search: { type: 'string', minLength: 1 },
              replace: { type: 'string' },
              explanation: { type: 'string' },
              semanticImpact: { type: 'string' },
            },
          },
        },
        summary: { type: 'string', minLength: 1 },
      },
    };

    const applyEdits = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') {
        throw new UnprocessableEntityException('AI remediation returned invalid JSON object');
      }
      const obj = raw as Record<string, unknown>;
      const edits = Array.isArray(obj.edits) ? (obj.edits as CobolPatchEdit[]) : [];
      if (edits.length === 0) {
        throw new UnprocessableEntityException('AI remediation returned no edits');
      }
      const applied = validateAndApplyCobolPatches(sourceContent, context.sourceHash, edits);
      if (applied.appliedCount === 0) {
        throw new UnprocessableEntityException(
          'AI remediation edits did not match any lines in the source file',
        );
      }
      return {
        fixedSource: applied.fixedSource,
        summary: typeof obj.summary === 'string' ? obj.summary.slice(0, 300) : 'LLM syntax fix applied',
        requiresReview: applied.requiresReview,
        semanticWarnings: applied.semanticWarnings,
        patches: applied.appliedEdits,
      };
    };

    const payload = {
      fileName,
      errorMessage: errorMessage ?? 'Unknown parser/conversion error',
      diagnostic: {
        line: diagnostic.line,
        column: diagnostic.column,
        encounteredToken: diagnostic.encounteredToken,
        lineShiftDetected: context.lineShiftDetected,
        ambiguousLocation: context.ambiguousLocation,
        anchorReason: context.anchorReason,
      },
      excerptStartLine: context.excerptStartLine,
      excerptEndLine: context.excerptEndLine,
      ...(context.dataDeclarationsExcerpt ? { relevantDeclarations: context.dataDeclarationsExcerpt } : {}),
      ...(context.relatedOccurrences ? { rootCauseGroup: context.rootCauseGroup, relatedOccurrences: context.relatedOccurrences } : {}),
      ...(context.copybookReferences.length > 0 ? { copybooks: context.copybookReferences } : {}),
      sourceContent: context.excerpt,
    };

    const policyRequest = {
      organizationId,
      projectId,
      conversionJobId,
      conversionType,
      operation,
    };

    // Policy check once per execution scope (reused by outbound scope authorize)
    const tPolicy = Date.now();
    if (this.aiGateway) {
      await this.aiGateway.assertPolicy(policyRequest);
    }
    if (run) {
      run.timingsMs = { ...(run.timingsMs ?? {}), policyCheck: Date.now() - tPolicy };
    }

    const invokeOpenAi = async () => {
      const model =
        this.config?.get<string>('OPENAI_MODEL') ?? process.env.OPENAI_MODEL ?? 'gpt-5-mini';
      const tAi = Date.now();
      const result = await withAiOutboundScope(
        {
          provider: 'openai',
          model,
          organizationId,
          projectId,
          operation,
          authorize: async () => undefined,
        },
        () =>
          this.openAiClient!.generateJson(
            {
              model,
              instructions,
              input: payload,
              schemaName: 'alsm_source_remediation',
              schema,
            },
            applyEdits,
          ),
      );
      if (run) {
        run.timingsMs = { ...(run.timingsMs ?? {}), providerRequest: Date.now() - tAi };
      }
      return {
        ...result.output,
        provider: 'openai',
        model: String(result.modelVersion ?? model),
        deterministicApplied: false,
      };
    };

    const invokeGemini = async () => {
      const model =
        this.config?.get<string>('GEMINI_MODEL') ??
        process.env.GEMINI_MODEL ??
        'gemini-2.5-flash';
      const tAi = Date.now();
      const result = await withAiOutboundScope(
        {
          provider: 'gemini',
          model,
          organizationId,
          projectId,
          operation,
          authorize: async () => undefined,
        },
        () =>
          this.geminiClient!.generateJson(
            model,
            {
              systemInstruction: { parts: [{ text: instructions }] },
              contents: [{ role: 'user', parts: [{ text: JSON.stringify(payload) }] }],
              generationConfig: {
                responseMimeType: 'application/json',
                temperature: 0,
              },
            },
            applyEdits,
          ),
      );
      if (run) {
        run.timingsMs = { ...(run.timingsMs ?? {}), providerRequest: Date.now() - tAi };
      }
      return {
        ...result.output,
        provider: 'gemini',
        model: String(result.modelVersion ?? model),
        deterministicApplied: false,
      };
    };

    if (isClaudeOrOpenAi && this.openAiClient) {
      const allowCrossProviderFallback =
        String(
          this.config?.get<string>('AI_ALLOW_CROSS_PROVIDER_FALLBACK') ??
            process.env.AI_ALLOW_CROSS_PROVIDER_FALLBACK ??
            'false',
        ).toLowerCase() === 'true';
      try {
        return await invokeOpenAi();
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const canFallbackToGemini =
          allowCrossProviderFallback &&
          Boolean(this.geminiClient) &&
          Boolean(this.config?.get<string>('GEMINI_API_KEY') ?? process.env.GEMINI_API_KEY) &&
          code !== 'AI_PROVIDER_AUTHENTICATION_FAILED' &&
          code !== 'AI_RATE_LIMIT_EXCEEDED' &&
          !(err instanceof HttpException);
        if (!canFallbackToGemini) {
          throw err;
        }
        this.logger.warn(
          `[AI Remediation] Primary provider "${normalizedProvider}" failed (${code ?? 'UNKNOWN'}); falling back to approved Gemini provider.`,
        );
        return invokeGemini();
      }
    }

    if (normalizedProvider === 'gemini' && this.geminiClient) {
      return invokeGemini();
    }

    throw new ServiceUnavailableException({
      code: 'AI_REMEDIATION_UNAVAILABLE',
      message: 'No configured LLM provider client is available for AI remediation',
    });
  }
}
