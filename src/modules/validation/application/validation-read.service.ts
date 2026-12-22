import { createHash } from 'crypto';
import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { ProjectService } from '../../projects/application/project.service';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRecord,
  ConversionJobRepository,
} from '../../conversions/domain/conversion-job.types';
import {
  SCREEN_REPOSITORY,
  ScreenRepository,
} from '../../screens/domain/screen.types';
import {
  VALIDATION_FINDING_REPOSITORY,
  ValidationFindingRepository,
} from '../domain/validation-finding.repository';
import {
  ValidationFindingRecord,
  ValidationFindingSource,
  ValidationFindingStatus,
} from '../domain/validation-finding.types';
import {
  VALIDATION_RUN_REPOSITORY,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationRunRecord, ValidationRunStatus } from '../domain/validation-run.types';
import { ValidationExecutionOutcome } from '../domain/validation-execution-metadata';
import { validationArtifactFingerprint } from '../domain/validation-artifact-fingerprint';
import { BuildValidationContextService } from './build-validation-context.service';
import { CobolRuleValidationService } from './cobol-rule-validation.service';

export type ProjectValidationStatusCategory =
  | 'PASSED'
  | 'STATIC_PASSED'
  | 'STATIC_ISSUES'
  | 'ISSUES_FOUND'
  | 'REQUIRES_REVIEW'
  | 'QUEUED'
  | 'WAITING_FOR_RATE_LIMIT'
  | 'PROCESSING'
  | 'FAILED'
  | 'STALE'
  | 'NOT_VALIDATED'
  | 'CONVERSION_INCOMPLETE';

export interface ProjectValidationProgramRow {
  screenId: string;
  screenName: string;
  conversionJobId?: string;
  conversionStatus: string;
  latestRun: ValidationRunRecord | null;
  statusCategory: ProjectValidationStatusCategory;
}

export interface ProjectValidationSummaryResponse {
  projectId: string;
  totalPrograms: number;
  conversionCompleted: number;
  conversionFailed: number;
  eligibleForValidation: number;
  queued: number;
  waitingForRateLimit: number;
  processing: number;
  passed: number;
  staticPassed: number;
  staticIssues: number;
  requiresReview: number;
  programsWithFindings: number;
  totalFindings: number;
  failed: number;
  notValidated: number;
  staleCount: number;
  completedCount: number;
  fullyValidated: boolean;
  programs: ProjectValidationProgramRow[];
}

@Injectable()
export class ValidationReadService {
  constructor(
    @Inject(VALIDATION_RUN_REPOSITORY)
    private readonly validationRuns: ValidationRunRepository,
    @Inject(VALIDATION_FINDING_REPOSITORY)
    private readonly validationFindings: ValidationFindingRepository,
    @Inject(CONVERSION_JOB_REPOSITORY)
    private readonly conversionJobs: ConversionJobRepository,
    private readonly organizationContext: OrganizationContextService,
    private readonly projects: ProjectService,
    @Optional() private readonly projectAccess?: ConversionProjectAccessService,
    @Optional() @Inject(SCREEN_REPOSITORY) private readonly screens?: ScreenRepository,
    @Optional() private readonly buildContext?: BuildValidationContextService,
    @Optional() private readonly cobolRules?: CobolRuleValidationService,
  ) {}

  async listRuns(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    conversionJobId: string,
  ): Promise<ValidationRunRecord[]> {
    const organizationId = await this.resolveProjectAccess(userId, organizationHeader, projectId);
    const conversion = await this.conversionJobs.findById(conversionJobId, organizationId);
    if (!conversion || conversion.projectId !== projectId) {
      throw new NotFoundException({
        code: 'VALIDATION_CONVERSION_NOT_FOUND',
        message: 'Conversion job was not found for validation',
      });
    }
    const fingerprint = validationArtifactFingerprint(conversion);
    return (await this.validationRuns.listByConversionJob(conversionJobId, projectId, organizationId))
      .map((run) => run.aiValidationEnabled ? { ...run, stale: run.artifactFingerprint !== fingerprint } : run);
  }

  async getRun(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    validationRunId: string,
  ): Promise<ValidationRunRecord> {
    const organizationId = await this.resolveProjectAccess(userId, organizationHeader, projectId);
    const run = await this.requireRun(validationRunId, projectId, organizationId);
    if (!run.aiValidationEnabled) return run;
    const conversion = await this.conversionJobs.findById(run.conversionJobId, organizationId);
    return { ...run, stale: !conversion || run.artifactFingerprint !== validationArtifactFingerprint(conversion) };
  }

  async listFindings(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    validationRunId: string,
  ): Promise<ValidationFindingRecord[]> {
    const organizationId = await this.resolveProjectAccess(userId, organizationHeader, projectId);
    await this.requireRun(validationRunId, projectId, organizationId);
    return this.validationFindings.listByRun(validationRunId, projectId, organizationId);
  }

  async getProjectSummary(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<ProjectValidationSummaryResponse> {
    const organizationId = await this.resolveProjectAccess(userId, organizationHeader, projectId);
    const [screenList, jobs, allRuns] = await Promise.all([
      this.screens ? this.screens.listByProject(projectId, organizationId) : Promise.resolve([]),
      this.conversionJobs.listByProject(projectId, organizationId),
      this.validationRuns.listByProject(projectId, organizationId),
    ]);

    const sortedJobs = [...jobs].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
    const latestJobByScreen = new Map<string, ConversionJobRecord>();
    for (const job of sortedJobs) {
      const key = job.screenId || job.id;
      const prev = latestJobByScreen.get(key);
      if (!prev || (prev.status !== 'COMPLETED' && job.status === 'COMPLETED')) {
        latestJobByScreen.set(key, job);
      }
    }

    const latestRunByJobId = new Map<string, ValidationRunRecord>();
    for (const run of allRuns) {
      const existing = latestRunByJobId.get(run.conversionJobId);
      if (!existing || run.createdAt.getTime() > existing.createdAt.getTime()) {
        latestRunByJobId.set(run.conversionJobId, run);
      }
    }

    const programs: ProjectValidationProgramRow[] = [];
    let conversionCompleted = 0;
    let conversionFailed = 0;
    let queued = 0;
    let waitingForRateLimit = 0;
    let processing = 0;
    let passed = 0;
    let staticPassed = 0;
    let staticIssues = 0;
    let requiresReview = 0;
    let programsWithFindings = 0;
    let totalFindings = 0;
    let failed = 0;
    let notValidated = 0;
    let staleCount = 0;

    for (const screen of screenList) {
      const job = latestJobByScreen.get(screen.id);
      const conversionStatus = job?.status ?? screen.status ?? 'UPLOADED';
      const isConvCompleted = conversionStatus === 'COMPLETED';
      const isConvFailed = conversionStatus === 'FAILED' || conversionStatus === 'DEAD';
      if (isConvCompleted) conversionCompleted += 1;
      if (isConvFailed) conversionFailed += 1;

      const rawRun = job ? latestRunByJobId.get(job.id) ?? null : null;
      const fingerprint = job ? validationArtifactFingerprint(job) : undefined;
      const stale = Boolean(
        rawRun && rawRun.aiValidationEnabled && fingerprint && rawRun.artifactFingerprint !== fingerprint,
      );
      const latestRun = rawRun ? { ...rawRun, stale } : null;

      let statusCategory: ProjectValidationStatusCategory;
      if (!isConvCompleted) {
        statusCategory = 'CONVERSION_INCOMPLETE';
      } else if (!latestRun) {
        statusCategory = 'NOT_VALIDATED';
        notValidated += 1;
      } else if (latestRun.status === ValidationRunStatus.QUEUED) {
        if (latestRun.waitReason === 'AI_QUOTA') {
          statusCategory = 'WAITING_FOR_RATE_LIMIT';
          waitingForRateLimit += 1;
        } else {
          statusCategory = 'QUEUED';
          queued += 1;
        }
      } else if (latestRun.status === ValidationRunStatus.PROCESSING) {
        statusCategory = 'PROCESSING';
        processing += 1;
      } else if (latestRun.status === ValidationRunStatus.FAILED) {
        statusCategory = 'FAILED';
        failed += 1;
      } else if (stale) {
        statusCategory = 'STALE';
        staleCount += 1;
      } else if (!latestRun.aiValidationEnabled && latestRun.ruleValidationEnabled) {
        if (latestRun.findingCount > 0) {
          statusCategory = 'STATIC_ISSUES';
          staticIssues += 1;
          totalFindings += latestRun.findingCount;
        } else {
          statusCategory = 'STATIC_PASSED';
          staticPassed += 1;
        }
      } else if (latestRun.findingCount > 0) {
        statusCategory = 'ISSUES_FOUND';
        programsWithFindings += 1;
        totalFindings += latestRun.findingCount;
      } else if (
        latestRun.executionOutcome === ValidationExecutionOutcome.HEURISTIC_FALLBACK ||
        (latestRun.truncatedFileCount ?? 0) > 0 ||
        (latestRun.coverageRatio !== undefined && latestRun.coverageRatio < 1)
      ) {
        statusCategory = 'REQUIRES_REVIEW';
        requiresReview += 1;
      } else {
        statusCategory = 'PASSED';
        passed += 1;
      }

      programs.push({
        screenId: screen.id,
        screenName: screen.name,
        conversionJobId: job?.id,
        conversionStatus,
        latestRun,
        statusCategory,
      });
    }

    const totalPrograms = programs.length;
    const completedCount = passed + programsWithFindings + requiresReview;
    const fullyValidated =
      totalPrograms > 0 &&
      conversionCompleted === totalPrograms &&
      passed + programsWithFindings === totalPrograms &&
      requiresReview === 0 &&
      staticPassed === 0 &&
      staticIssues === 0 &&
      failed === 0 &&
      staleCount === 0 &&
      queued === 0 &&
      waitingForRateLimit === 0 &&
      processing === 0;

    return {
      projectId,
      totalPrograms,
      conversionCompleted,
      conversionFailed,
      eligibleForValidation: conversionCompleted,
      queued,
      waitingForRateLimit,
      processing,
      passed,
      staticPassed,
      staticIssues,
      requiresReview,
      programsWithFindings,
      totalFindings,
      failed,
      notValidated,
      staleCount,
      completedCount,
      fullyValidated,
      programs,
    };
  }

  async runProjectStaticValidation(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ) {
    const startedAt = Date.now();
    const organizationId = await this.resolveProjectAccess(userId, organizationHeader, projectId);
    if (!this.buildContext || !this.cobolRules || !this.screens) {
      return {
        projectId,
        programsChecked: 0,
        totalStaticFindings: 0,
        durationMs: Date.now() - startedAt,
        crossProgram: null,
        summary: await this.getProjectSummary(userId, organizationHeader, projectId),
      };
    }

    const [screenList, jobs, allRuns] = await Promise.all([
      this.screens.listByProject(projectId, organizationId),
      this.conversionJobs.listByProject(projectId, organizationId),
      this.validationRuns.listByProject(projectId, organizationId),
    ]);

    const sortedJobs = [...jobs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const latestJobByScreen = new Map<string, ConversionJobRecord>();
    for (const job of sortedJobs) {
      const key = job.screenId || job.id;
      const prev = latestJobByScreen.get(key);
      if (!prev || (prev.status !== 'COMPLETED' && job.status === 'COMPLETED')) {
        latestJobByScreen.set(key, job);
      }
    }

    const latestRunByJobId = new Map<string, ValidationRunRecord>();
    for (const run of allRuns) {
      const existing = latestRunByJobId.get(run.conversionJobId);
      if (!existing || run.createdAt.getTime() > existing.createdAt.getTime()) {
        latestRunByJobId.set(run.conversionJobId, run);
      }
    }

    const eligible = screenList
      .map((s) => ({ screen: s, job: latestJobByScreen.get(s.id) }))
      .filter((item): item is { screen: typeof item.screen; job: ConversionJobRecord } =>
        Boolean(item.job && item.job.status === 'COMPLETED'),
      );

    let programsChecked = 0;
    let totalStaticFindings = 0;
    const crossProgramInputs: Array<{ programName: string; sourceFiles: Array<{ path: string; content: string }> }> = [];

    const BATCH = 8;
    for (let i = 0; i < eligible.length; i += BATCH) {
      const slice = eligible.slice(i, i + BATCH);
      await Promise.all(
        slice.map(async ({ screen, job }) => {
          const fingerprint = validationArtifactFingerprint(job);
          const existing = latestRunByJobId.get(job.id);
          const hasFreshAi =
            existing &&
            existing.status === ValidationRunStatus.COMPLETED &&
            existing.aiValidationEnabled &&
            existing.executionOutcome === ValidationExecutionOutcome.AI_COMPLETED &&
            existing.artifactFingerprint === fingerprint;

          try {
            const ctx = await this.buildContext!.execute({
              organizationId,
              projectId,
              conversionJobId: job.id,
            });
            crossProgramInputs.push({
              programName: screen.name,
              sourceFiles: ctx.sourceFiles,
            });
            if (hasFreshAi) {
              programsChecked += 1;
              return;
            }
            const ruleRes = this.cobolRules!.validateBundle(ctx.sourceFiles, ctx.targetFiles);
            programsChecked += 1;
            totalStaticFindings += ruleRes.findings.length;

            const run = await this.validationRuns.create({
              organizationId,
              projectId,
              conversionJobId: job.id,
              screenId: screen.id,
              requestedBy: userId,
              artifactFingerprint: fingerprint,
              status: ValidationRunStatus.PROCESSING,
              ruleValidationEnabled: true,
              aiValidationEnabled: false,
              findingCount: ruleRes.findings.length,
              provider: 'static-engine',
              model: 'cobol-rule-engine-v1',
              promptVersion: 'static-rules-v1',
              coverageRatio: 1,
              startedAt: new Date(),
            });

            if (ruleRes.findings.length > 0) {
              await this.validationFindings.upsertManyForRun(
                ruleRes.findings.map((f, idx) => ({
                  organizationId,
                  projectId,
                  conversionJobId: job.id,
                  validationRunId: run.id,
                  screenId: screen.id,
                  source: ValidationFindingSource.RULE,
                  category: f.category,
                  severity: f.severity,
                  status: ValidationFindingStatus.PENDING,
                  title: f.title,
                  explanation: f.explanation,
                  expectedBehavior: f.expectedBehavior,
                  actualBehavior: f.actualBehavior,
                  suggestion: f.suggestion,
                  sourceLocation: f.sourceLocation,
                  targetLocation: f.targetLocation,
                  confidence: f.confidence,
                  modelProvider: 'static-engine',
                  modelName: 'cobol-rule-engine-v1',
                  fingerprint: createHash('sha256')
                    .update(`${run.id}:${idx}:${f.category}:${f.title}`)
                    .digest('hex'),
                })),
              );
            }

            await this.validationRuns.markResultsPersisted(run.id, projectId, organizationId, {
              findingCount: ruleRes.findings.length,
              redactionCount: 0,
              selectedFileCount: ctx.sourceFiles.length + ctx.targetFiles.length,
              inputCharacterCount: 0,
              coverageRatio: 1,
              resultsPersistedAt: new Date(),
              executionOutcome: ValidationExecutionOutcome.HEURISTIC_ONLY,
              resultProvider: 'static-engine',
              resultModel: 'cobol-rule-engine-v1',
            });
            await this.validationRuns.markCompleted(run.id, projectId, organizationId, {
              findingCount: ruleRes.findings.length,
              redactionCount: 0,
              selectedFileCount: ctx.sourceFiles.length + ctx.targetFiles.length,
              inputCharacterCount: 0,
              coverageRatio: 1,
            });
          } catch {
            // Skip unreadable artifact without crashing the whole static sweep
          }
        }),
      );
    }

    const crossProgram = this.cobolRules.analyzeCrossProgramDependencies(crossProgramInputs);
    const summary = await this.getProjectSummary(userId, organizationHeader, projectId);
    return {
      projectId,
      programsChecked,
      totalStaticFindings,
      durationMs: Date.now() - startedAt,
      crossProgram,
      summary,
    };
  }

  private async resolveProjectAccess(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<string> {
    const organization = await this.organizationContext.resolve(
      userId,
      organizationHeader,
      projectId,
    );
    await this.projects.getForOrganization(projectId, organization.id);
    if (this.projectAccess) {
      await this.projectAccess.requireAssignment(userId, organization.id, projectId);
    }
    return organization.id;
  }

  private async requireRun(
    validationRunId: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord> {
    const run = await this.validationRuns.findById(validationRunId, projectId, organizationId);
    if (!run || run.projectId !== projectId || run.organizationId !== organizationId) {
      throw new NotFoundException({
        code: 'VALIDATION_RUN_NOT_FOUND',
        message: 'Validation run was not found',
      });
    }
    return run;
  }
}
