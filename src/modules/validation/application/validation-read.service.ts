import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { ProjectService } from '../../projects/application/project.service';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRepository,
} from '../../conversions/domain/conversion-job.types';
import {
  VALIDATION_FINDING_REPOSITORY,
  ValidationFindingRepository,
} from '../domain/validation-finding.repository';
import { ValidationFindingRecord } from '../domain/validation-finding.types';
import {
  VALIDATION_RUN_REPOSITORY,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationRunRecord } from '../domain/validation-run.types';
import { validationArtifactFingerprint } from '../domain/validation-artifact-fingerprint';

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
