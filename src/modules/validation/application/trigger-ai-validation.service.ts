import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { AiSecurityGatewayService } from './ai-security-gateway.service';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRepository,
  ConversionJobStatus,
} from '../../conversions/domain/conversion-job.types';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ProjectService } from '../../projects/application/project.service';
import { ConversionType } from '../../projects/domain/project.types';
import { VALIDATION_QUEUE, ValidationQueuePort } from '../domain/validation-queue.port';
import {
  VALIDATION_RUN_REPOSITORY,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationRunRecord, ValidationRunStatus } from '../domain/validation-run.types';
import { AiValidationRuntimeGuard } from './ai-validation-runtime.guard';
import { validationArtifactFingerprint } from '../domain/validation-artifact-fingerprint';
import { ValidationQueueCapacityError } from '../domain/validation-queue.port';
import { AiProjectAuthorizationService } from './ai-project-authorization.service';

export interface TriggerAiValidationResult {
  run: ValidationRunRecord;
  created: boolean;
}

@Injectable()
export class TriggerAiValidationService {
  constructor(
    @Inject(VALIDATION_RUN_REPOSITORY)
    private readonly validationRuns: ValidationRunRepository,
    @Inject(VALIDATION_QUEUE) private readonly queue: ValidationQueuePort,
    @Inject(CONVERSION_JOB_REPOSITORY)
    private readonly conversionJobs: ConversionJobRepository,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    private readonly projects: ProjectService,
    private readonly runtimeGuard: AiValidationRuntimeGuard,
    @Optional() private readonly projectAccess?: ConversionProjectAccessService,
    @Optional() private readonly gateway?: AiSecurityGatewayService,
    @Optional() private readonly aiAccess?: AiProjectAuthorizationService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async checkReadiness(userId: string, organizationHeader: string | undefined, projectId: string): Promise<{ ready: true }> {
    const { organization, project } = await this.resolveProject(userId, organizationHeader, projectId);
    this.runtimeGuard.assertAvailable(project.conversionType, {
      operation: this.operationFor(project.conversionType),
      organization,
      requireOrganizationPolicy: true,
    });
    return { ready: true };
  }

  async execute(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    conversionJobId: string,
    rawTargetFilePath?: string,
    forceRerun = false,
  ): Promise<TriggerAiValidationResult> {
    const { organization } = await this.resolveProject(userId, organizationHeader, projectId);

    const conversion = await this.conversionJobs.findById(conversionJobId, organization.id);
    if (!conversion || conversion.projectId !== projectId) {
      throw new NotFoundException({
        code: 'VALIDATION_CONVERSION_NOT_FOUND',
        message: 'Conversion job was not found for validation',
      });
    }
    if (conversion.status !== ConversionJobStatus.COMPLETED) {
      throw new BadRequestException({
        code: 'VALIDATION_CONVERSION_NOT_READY',
        message: 'Conversion job must be completed before AI validation',
      });
    }
    const operation = this.operationFor(conversion.conversionType);
    const metadata = this.gateway
      ? await this.gateway.assertPolicy({
          actorUserId: userId,
          organizationId: organization.id,
          organization,
          projectId,
          conversionJobId,
          conversionType: conversion.conversionType,
          operation,
        })
      : this.runtimeGuard.assertAvailable(conversion.conversionType, {
          operation,
          organization,
          requireOrganizationPolicy: true,
        });

    const targetFilePath = this.normalizeTargetFilePath(rawTargetFilePath);
    const fingerprint = validationArtifactFingerprint(conversion);

    // Incremental validation cache: reuse clean AI_COMPLETED result when fingerprint, provider, model, and prompt match.
    if (!forceRerun && !targetFilePath) {
      const existingRuns = await this.validationRuns.listByConversionJob(
        conversionJobId,
        projectId,
        organization.id,
      );
      const cached = existingRuns.find(
        (r) =>
          r.status === ValidationRunStatus.COMPLETED &&
          r.aiValidationEnabled &&
          r.executionOutcome === 'AI_COMPLETED' &&
          r.artifactFingerprint === fingerprint &&
          r.provider === metadata.provider &&
          r.model === metadata.model &&
          r.promptVersion === metadata.promptVersion &&
          (r.truncatedFileCount ?? 0) === 0,
      );
      if (cached) {
        return { run: cached, created: false };
      }
    }

    try {
      await this.queue.assertAdmissionAvailable?.();
    } catch {
      throw new ServiceUnavailableException({ code: 'VALIDATION_QUEUE_UNAVAILABLE',
        message: 'AI validation queue is temporarily unavailable' });
    }

    const claim = await this.validationRuns.createOrGetActiveAiRun({
      organizationId: organization.id,
      projectId,
      conversionJobId,
      requestedBy: userId,
      artifactFingerprint: validationArtifactFingerprint(conversion),
      screenId: conversion.screenId,
      ...(targetFilePath ? { targetFilePath } : {}),
      status: ValidationRunStatus.QUEUED,
      ruleValidationEnabled: false,
      aiValidationEnabled: true,
      findingCount: 0,
      provider: metadata.provider,
      model: metadata.model,
      promptVersion: metadata.promptVersion,
    });

    if (!claim.created) return claim;

    try {
      await this.queue.enqueue({
        validationRunId: claim.run.id,
        organizationId: organization.id,
        projectId,
        conversionJobId,
      });
    } catch (error) {
      if (error instanceof ValidationQueueCapacityError || !this.validationRuns.confirmDispatch) {
        await this.failEnqueue(claim.run);
        if (error instanceof ValidationQueueCapacityError) throw error;
        throw new ServiceUnavailableException({
          code: 'VALIDATION_QUEUE_ENQUEUE_FAILED',
          message: 'AI validation could not be queued',
        });
      }
      // Redis may have accepted the delivery. The durable intent will repair or
      // confirm it without making the caller submit a second execution.
      return claim;
    }

    await this.validationRuns.confirmDispatch?.(claim.run).catch(() => undefined);
    return claim;
  }

  /**
   * Best-effort background pipelining: enqueues AI validation as soon as a conversion job completes,
   * deduplicating by artifactFingerprint so repeated conversions do not trigger duplicate LLM calls.
   */
  async enqueueFromConversionPipeline(
    conversionJobId: string,
    organizationId: string,
    projectId: string,
    requestedBy?: string,
  ): Promise<void> {
    if (
      this.config?.get<boolean>('VALIDATION_AUTO_PIPELINE_ENABLED') === false ||
      this.config?.get<boolean>('AI_VALIDATION_ENABLED') !== true ||
      this.config?.get<boolean>('AI_PROVIDER_PRIVACY_APPROVED') !== true
    ) {
      return;
    }
    const conversion = await this.conversionJobs.findById(conversionJobId, organizationId);
    if (!conversion || conversion.projectId !== projectId || conversion.status !== ConversionJobStatus.COMPLETED) {
      return;
    }
    if (
      conversion.conversionType !== ConversionType.COBOL_TO_JAVA &&
      conversion.conversionType !== ConversionType.BMS_DSPF_TO_REACT &&
      conversion.conversionType !== ConversionType.BMS_DSPF_TO_FRONTEND
    ) {
      return;
    }
    const operation = this.operationFor(conversion.conversionType);
    const metadata = this.runtimeGuard.assertAvailable(conversion.conversionType, {
      operation,
      requireOrganizationPolicy: false,
    });
    const claim = await this.validationRuns.createOrGetActiveAiRun({
      organizationId,
      projectId,
      conversionJobId,
      requestedBy: requestedBy || 'system-pipeline',
      artifactFingerprint: validationArtifactFingerprint(conversion),
      screenId: conversion.screenId,
      status: ValidationRunStatus.QUEUED,
      ruleValidationEnabled: false,
      aiValidationEnabled: true,
      findingCount: 0,
      provider: metadata.provider,
      model: metadata.model,
      promptVersion: metadata.promptVersion,
    });
    if (!claim.created) return;
    try {
      await this.queue.enqueue({
        validationRunId: claim.run.id,
        organizationId,
        projectId,
        conversionJobId,
      });
      await this.validationRuns.confirmDispatch?.(claim.run).catch(() => undefined);
    } catch {
      await this.failEnqueue(claim.run).catch(() => undefined);
    }
  }

  private async resolveProject(userId: string, organizationHeader: string | undefined, projectId: string) {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId, {
      provisionWorkspace: false,
    });
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER, OrganizationRole.ADMIN, OrganizationRole.MEMBER,
    ]);
    await this.projectAccess?.requireAssignment(userId, organization.id, projectId);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    await this.aiAccess?.require(userId, organization.id, projectId, false);
    return { organization, project };
  }

  private operationFor(conversionType: ConversionType): 'COBOL_VALIDATION' | 'BMS_VALIDATION' {
    switch (conversionType) {
      case ConversionType.COBOL_TO_JAVA:
        return 'COBOL_VALIDATION';
      case ConversionType.BMS_DSPF_TO_FRONTEND:
      case ConversionType.BMS_DSPF_TO_REACT:
        return 'BMS_VALIDATION';
      default:
        throw new BadRequestException({
          code: 'VALIDATION_UNSUPPORTED_CONVERSION_TYPE',
          message: 'AI semantic validation supports COBOL_TO_JAVA and BMS_DSPF_TO_REACT',
        });
    }
  }

  private normalizeTargetFilePath(raw?: string): string | undefined {
    const trimmed = raw?.trim().replace(/\\/g, '/');
    if (!trimmed) return undefined;
    const segments = trimmed.split('/');
    if (
      trimmed.startsWith('/') ||
      trimmed.includes(':') ||
      segments.some((s) => !s || s === '.' || s === '..')
    ) {
      return undefined;
    }
    return trimmed;
  }

  private async failEnqueue(run: ValidationRunRecord): Promise<void> {
    try {
      await this.validationRuns.markFailed(run.id, run.projectId, run.organizationId, {
        failureCode: 'VALIDATION_QUEUE_ENQUEUE_FAILED',
        failureMessage: 'AI validation could not be queued',
      });
    } catch {
      // The public error remains sanitized even if terminal persistence is unavailable.
    }
  }
}
