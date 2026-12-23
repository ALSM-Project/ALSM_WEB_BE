import { createHash } from 'crypto';
import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConversionType } from '../../projects/domain/project.types';
import {
  ORGANIZATION_REPOSITORY,
  OrganizationRepository,
} from '../../organizations/domain/organization.repository';
import { AiSecurityGatewayService } from './ai-security-gateway.service';
import { AiRateLimitExceededError } from './ai-rate-limit.error';
import { AiProjectAuthorizationService } from './ai-project-authorization.service';
import { randomUUID } from 'node:crypto';
import { AiValidationRuntimeGuard } from './ai-validation-runtime.guard';
import { BuildValidationContextService } from './build-validation-context.service';
import { PrepareAiValidationContextService } from './prepare-ai-validation-context.service';
import { aiPromptRevision } from '../infrastructure/ai-validation-prompt-revision';
import { ReconcileValidationRunService } from './reconcile-validation-run.service';
import { AiValidatorError } from '../domain/ai-validator.error';
import {
  AI_VALIDATOR,
  BMS_AI_VALIDATOR,
  AiValidationFindingDraft,
  AiValidationInput,
  AiValidationResult,
  AiValidatorPort,
} from '../domain/ai-validator.port';
import { ValidationExecutionError } from '../domain/validation-execution.error';
import {
  UpsertValidationFindingInput,
  VALIDATION_FINDING_REPOSITORY,
  ValidationFindingRepository,
} from '../domain/validation-finding.repository';
import {
  ValidationFindingSource,
  ValidationFindingStatus,
} from '../domain/validation-finding.types';
import {
  VALIDATION_RUN_REPOSITORY,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationRunRecord, ValidationRunStatus } from '../domain/validation-run.types';
import { AI_RESPONSE_METADATA } from '../domain/ai-response-metadata';
import {
  ValidationExecutionMetadata,
  ValidationExecutionOutcome,
} from '../domain/validation-execution-metadata';
import { NotificationsService } from '../../notifications/notifications.service';

export interface ExecuteAiValidationInput {
  validationRunId: string;
  organizationId: string;
  projectId: string;
  conversionJobId: string;
}

export interface ExecuteAiValidationResult {
  validationRunId: string;
  findingCount: number;
}

@Injectable()
export class ExecuteAiValidationService {
  constructor(
    private readonly buildContext: BuildValidationContextService,
    private readonly prepareContext: PrepareAiValidationContextService,
    private readonly runtimeGuard: AiValidationRuntimeGuard,
    private readonly reconcileRun: ReconcileValidationRunService,
    @Inject(BMS_AI_VALIDATOR) private readonly bmsAiValidator: AiValidatorPort,
    @Inject(AI_VALIDATOR) private readonly aiValidator: AiValidatorPort,
    @Inject(VALIDATION_RUN_REPOSITORY)
    private readonly validationRuns: ValidationRunRepository,
    @Inject(VALIDATION_FINDING_REPOSITORY)
    private readonly validationFindings: ValidationFindingRepository,
    @Optional() private readonly gateway?: AiSecurityGatewayService,
    @Optional()
    @Inject(ORGANIZATION_REPOSITORY)
    private readonly organizations?: OrganizationRepository,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly aiAccess?: AiProjectAuthorizationService,
  ) {}

  async execute(input: ExecuteAiValidationInput): Promise<ExecuteAiValidationResult> {
    try {
      const run = await this.requireProcessingRun(input);
      if (run.resultsPersistedAt) {
        return {
          validationRunId: run.id,
          findingCount: await this.reconcileRun.execute(run),
        };
      }
      await this.aiAccess?.require(run.requestedBy, run.organizationId, run.projectId, false);

      const existingFindingCount = await this.validationFindings.countByRun(
        run.id,
        run.projectId,
        run.organizationId,
      );
      if (existingFindingCount > 0) {
        throw new ValidationExecutionError(
          'VALIDATION_RESULT_PERSISTENCE_AMBIGUOUS',
          'AI validation result persistence is incomplete',
          false,
        );
      }

      const context = await this.buildContext.execute(
        {
          ...input,
          ...(run.targetFilePath ? { targetFilePath: run.targetFilePath } : {}),
          ...(run.artifactFingerprint ? { artifactFingerprint: run.artifactFingerprint } : {}),
        },
      );
      if (
        context.conversionType !== ConversionType.COBOL_TO_JAVA &&
        context.conversionType !== ConversionType.BMS_DSPF_TO_FRONTEND &&
        context.conversionType !== ConversionType.BMS_DSPF_TO_REACT
      ) {
        throw new ValidationExecutionError(
          'VALIDATION_UNSUPPORTED_CONVERSION_TYPE',
          'AI semantic validation supports COBOL_TO_JAVA and BMS_DSPF_TO_REACT',
          false,
        );
      }

      const operation =
        context.conversionType === ConversionType.BMS_DSPF_TO_FRONTEND ||
        context.conversionType === ConversionType.BMS_DSPF_TO_REACT
          ? 'BMS_VALIDATION'
          : 'COBOL_VALIDATION';
      const liveOrg = this.organizations
        ? await this.organizations.findById(context.organizationId)
        : undefined;

      const metadata = this.gateway
        ? await this.gateway.assertPolicy({
            organizationId: context.organizationId,
            organization: liveOrg,
            projectId: context.projectId,
            conversionJobId: context.conversionJobId,
            conversionType: context.conversionType,
            operation,
          })
        : this.runtimeGuard.assertAvailable(
            context.conversionType,
            liveOrg !== undefined
              ? { operation, organization: liveOrg, requireOrganizationPolicy: true }
              : undefined,
          );
      this.requireStableProvider(run, metadata);
      const prepared = this.gateway
        ? await this.gateway.prepareValidationPayload(context)
        : this.prepareContext.execute(context);
      const validator =
        context.conversionType === ConversionType.BMS_DSPF_TO_FRONTEND ||
        context.conversionType === ConversionType.BMS_DSPF_TO_REACT
          ? this.bmsAiValidator
          : this.aiValidator;
      // Content-hash cache: the same files, provider, model and prompt give the same answer, so a program whose
      // COBOL and Java did not change since a previous conversion reuses that run's findings without an AI call.
      const contentHash = this.contentHash(prepared.input, context.conversionType, metadata);
      const reusable = await this.findReusableRun(run, contentHash, metadata);
      let result: AiValidationResult;
      if (reusable) {
        result = await this.reuseFindings(reusable, metadata);
      } else {
        if (this.gateway) {
          result = await this.gateway.executeValidation({
            validator,
            prepared,
            organizationId: context.organizationId,
            organization: liveOrg,
            projectId: context.projectId,
            conversionJobId: context.conversionJobId,
            validationRunId: run.id,
            actorUserId: run.requestedBy,
            conversionType: context.conversionType,
            beforeProviderCall: () => this.claimProviderExecution(run, true),
            authorizeProviderCall: async () => {
              await this.aiAccess?.require(run.requestedBy, run.organizationId, run.projectId, false);
            },
          });
        } else {
          await this.claimProviderExecution(run);
          result = await validator.validate(prepared.input);
        }
      }
      const execution = result.execution ?? {
        outcome: ValidationExecutionOutcome.AI_COMPLETED,
        provider: metadata.provider,
        model: metadata.model,
      };
      const resultMetadata: ValidationExecutionMetadata = {
        executionOutcome: execution.outcome,
        resultProvider: execution.provider,
        resultModel: execution.model,
        providerFailureCode: execution.providerFailureCode,
        providerFailureDetail: execution.providerFailureDetail,
        modelVersion: result[AI_RESPONSE_METADATA]?.modelVersion,
      };

      const findings = this.uniqueFindings(
        result.findings.map((finding) =>
          this.toPersistenceInput(input, run.screenId, resultMetadata, finding),
        ),
      );

      await this.validationFindings.upsertManyForRun(findings);
      const resultsPersistedAt = new Date();
      const markerPersisted = await this.validationRuns.markResultsPersisted(
        run.id,
        run.projectId,
        run.organizationId,
        {
          findingCount: findings.length,
          redactionCount: prepared.redactionCount,
          selectedFileCount: prepared.selectedFileCount,
          inputCharacterCount: prepared.inputCharacterCount,
          ...(prepared.truncatedFileCount ? { truncatedFileCount: prepared.truncatedFileCount } : {}),
          ...(prepared.coverageRatio !== undefined ? { coverageRatio: prepared.coverageRatio } : {}),
          ...(prepared.analyzedRangesCount !== undefined ? { analyzedRangesCount: prepared.analyzedRangesCount } : {}),
          ...(prepared.skippedRangesCount !== undefined ? { skippedRangesCount: prepared.skippedRangesCount } : {}),
          resultsPersistedAt,
          contentHash,
          ...(reusable ? { reusedFromRunId: reusable.id } : {}),
          ...resultMetadata,
        },
      );
      if (!markerPersisted) {
        throw new ValidationExecutionError(
          'VALIDATION_RUN_STATE_CONFLICT',
          'AI validation run state changed during result persistence',
          false,
        );
      }

      const persistedRun: ValidationRunRecord = {
        ...run,
        ...resultMetadata,
        findingCount: findings.length,
        expectedFindingCount: findings.length,
        resultsPersistedAt,
        redactionCount: prepared.redactionCount,
        selectedFileCount: prepared.selectedFileCount,
        inputCharacterCount: prepared.inputCharacterCount,
      };
      const finalCount = await this.reconcileRun.execute(persistedRun);
      if (this.notifications && run.organizationId) {
        await this.notifications
          .createForOrganizationMembers({
            organizationId: run.organizationId,
            roles: ['OWNER', 'ADMIN', 'MEMBER'],
            type: finalCount > 0 ? 'VALIDATION_FINDINGS_READY' : 'VALIDATION_COMPLETED',
            category: 'MODERNIZATION',
            title:
              finalCount > 0
                ? 'AI Validation Findings Ready for Review'
                : 'AI Validation Completed',
            message:
              finalCount > 0
                ? `AI validation detected ${finalCount} finding${finalCount === 1 ? '' : 's'} awaiting your review.`
                : 'AI validation completed with 0 issues detected.',
            resourceType: 'VALIDATION_RUN',
            resourceId: run.id,
            actionUrl: `/projects/${run.projectId}/screens/${run.screenId || ''}/review`,
            eventKey: `validation-completed-${run.id}`,
            metadata: {
              projectId: run.projectId,
              screenId: run.screenId,
              findingCount: finalCount,
            },
          })
          .catch(() => {});
      }
      return {
        validationRunId: run.id,
        findingCount: finalCount,
      };
    } catch (error) {
      if (error instanceof AiRateLimitExceededError) throw error;
      throw this.toExecutionError(error);
    }
  }

  private contentHash(
    input: { sourceFiles: AiValidationInput['sourceFiles']; targetFiles: AiValidationInput['targetFiles'] },
    conversionType: ConversionType,
    metadata: { provider: string; model: string; promptVersion: string },
  ): string {
    const files = (list: AiValidationInput['sourceFiles']) =>
      [...list]
        .sort((x, y) => x.path.localeCompare(y.path))
        .map((file) => [file.path, file.lineCount, createHash('sha256').update(file.content).digest('hex')]);
    return createHash('sha256')
      .update(JSON.stringify([
        'content-v1', conversionType, metadata.provider, metadata.model, metadata.promptVersion,
        aiPromptRevision(conversionType),
        files(input.sourceFiles), files(input.targetFiles),
      ]))
      .digest('hex');
  }

  private async findReusableRun(
    run: ValidationRunRecord,
    contentHash: string,
    metadata: { provider: string; model: string; promptVersion: string },
  ): Promise<ValidationRunRecord | null> {
    if (!this.validationRuns.findReusableByContentHash) return null;
    try {
      const found = await this.validationRuns.findReusableByContentHash(run.organizationId, contentHash, metadata);
      return found && found.id !== run.id ? found : null;
    } catch {
      return null; // a cache lookup problem must never block validation
    }
  }

  private async reuseFindings(
    source: ValidationRunRecord,
    metadata: { provider: string; model: string },
  ): Promise<AiValidationResult> {
    const stored = await this.validationFindings.listByRun(source.id, source.projectId, source.organizationId);
    return {
      findings: stored.map((finding) => ({
        category: finding.category,
        severity: finding.severity,
        title: finding.title,
        ...(finding.fieldName ? { fieldName: finding.fieldName } : {}),
        explanation: finding.explanation,
        ...(finding.expectedBehavior ? { expectedBehavior: finding.expectedBehavior } : {}),
        ...(finding.actualBehavior ? { actualBehavior: finding.actualBehavior } : {}),
        ...(finding.suggestion ? { suggestion: finding.suggestion } : {}),
        ...(finding.sourceLocation ? { sourceLocation: finding.sourceLocation } : {}),
        ...(finding.targetLocation ? { targetLocation: finding.targetLocation } : {}),
        ...(finding.confidence !== undefined ? { confidence: finding.confidence } : {}),
      })),
      execution: {
        outcome: ValidationExecutionOutcome.AI_COMPLETED,
        provider: source.resultProvider ?? metadata.provider,
        model: source.resultModel ?? metadata.model,
      },
    };
  }

  private async claimProviderExecution(run: ValidationRunRecord, allowRelease = false): Promise<(() => Promise<boolean>) | undefined> {
    const claimId = allowRelease && this.validationRuns.releaseUnsentProviderExecution ? randomUUID() : undefined;
    const claimed = claimId
      ? await this.validationRuns.claimProviderExecution(run.id, run.projectId, run.organizationId, claimId)
      : await this.validationRuns.claimProviderExecution(run.id, run.projectId, run.organizationId);
    if (!claimed) {
      throw new ValidationExecutionError(
        'VALIDATION_PROVIDER_EXECUTION_UNCONFIRMED',
        'A previous provider execution may have started; automatic replay was prevented. Review this run before requesting another validation.',
        false,
      );
    }
    if (claimId) return () => this.validationRuns.releaseUnsentProviderExecution!(
      run.id, run.projectId, run.organizationId, claimId,
    );
    return undefined;
  }

  private async requireProcessingRun(
    input: ExecuteAiValidationInput,
  ): Promise<ValidationRunRecord> {
    const run = await this.validationRuns.findById(
      input.validationRunId,
      input.projectId,
      input.organizationId,
    );
    if (
      !run ||
      run.conversionJobId !== input.conversionJobId ||
      run.status !== ValidationRunStatus.PROCESSING
    ) {
      throw new ValidationExecutionError(
        'VALIDATION_RUN_NOT_PROCESSING',
        'AI validation run is not available for processing',
        false,
      );
    }
    return run;
  }

  private requireStableProvider(
    run: ValidationRunRecord,
    metadata: ReturnType<AiValidatorPort['getMetadata']>,
  ): void {
    if (
      run.provider !== metadata.provider ||
      run.model !== metadata.model ||
      run.promptVersion !== metadata.promptVersion
    ) {
      throw new ValidationExecutionError(
        'VALIDATION_AI_CONFIGURATION_CHANGED',
        'AI validation configuration changed after the run was queued',
        false,
      );
    }
  }

  private toPersistenceInput(
    input: ExecuteAiValidationInput,
    screenId: string | undefined,
    metadata: ValidationExecutionMetadata,
    finding: AiValidationFindingDraft,
  ): UpsertValidationFindingInput {
    const base = {
      organizationId: input.organizationId,
      projectId: input.projectId,
      conversionJobId: input.conversionJobId,
      validationRunId: input.validationRunId,
      screenId,
      source:
        metadata.executionOutcome === ValidationExecutionOutcome.AI_COMPLETED
          ? ValidationFindingSource.AI
          : ValidationFindingSource.RULE,
      status: ValidationFindingStatus.PENDING,
      category: finding.category,
      severity: finding.severity,
      title: finding.title,
      fieldName: finding.fieldName,
      explanation: finding.explanation,
      expectedBehavior: finding.expectedBehavior,
      actualBehavior: finding.actualBehavior,
      suggestion: finding.suggestion,
      sourceLocation: finding.sourceLocation,
      targetLocation: finding.targetLocation,
      confidence: finding.confidence,
      modelProvider: metadata.resultProvider,
      modelName: metadata.resultModel,
      modelVersion: metadata.modelVersion,
    };
    return { ...base, fingerprint: this.fingerprint(finding) };
  }

  private uniqueFindings(findings: UpsertValidationFindingInput[]): UpsertValidationFindingInput[] {
    return [...new Map(findings.map((finding) => [finding.fingerprint, finding])).values()];
  }

  private fingerprint(finding: AiValidationFindingDraft): string {
    const normalize = (value: string | undefined): string | null =>
      value ? value.trim().replace(/\s+/g, ' ').toLowerCase() : null;
    const location = (value: AiValidationFindingDraft['sourceLocation']) =>
      value
        ? {
            file: value.file?.replace(/\\/g, '/').toLowerCase() ?? null,
            startLine: value.startLine ?? null,
            endLine: value.endLine ?? null,
          }
        : null;
    const canonical = {
      category: finding.category,
      severity: finding.severity,
      title: normalize(finding.title),
      explanation: normalize(finding.explanation),
      expectedBehavior: normalize(finding.expectedBehavior),
      actualBehavior: normalize(finding.actualBehavior),
      suggestion: normalize(finding.suggestion),
      sourceLocation: location(finding.sourceLocation),
      targetLocation: location(finding.targetLocation),
    };
    return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }

  private toExecutionError(error: unknown): ValidationExecutionError {
    if (error instanceof ValidationExecutionError) return error;
    if (error instanceof AiValidatorError) {
      return new ValidationExecutionError(
        error.code,
        error.message,
        // Adapters own retries; BullMQ must not replay exhausted provider failures.
        false,
      );
    }
    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (typeof response === 'object' && response !== null) {
        const code = 'code' in response ? response.code : undefined;
        const message = 'message' in response ? response.message : undefined;
        if (typeof code === 'string' && typeof message === 'string') {
          return new ValidationExecutionError(code, message, false);
        }
      }
    }
    return new ValidationExecutionError(
      'VALIDATION_EXECUTION_TRANSIENT_FAILURE',
      'AI validation could not be completed',
      true,
    );
  }
}
