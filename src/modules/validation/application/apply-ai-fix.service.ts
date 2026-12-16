import { GoneException, Inject, Injectable, Optional } from '@nestjs/common';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';

export interface ApplyAiFixCommand {
  userId: string;
  organizationHeader?: string;
  projectId: string;
  validationRunId: string;
  findingId: string;
  instruction?: string;
}

export interface ApplyAiFixResult {
  findingId: string;
  targetFile: string;
  fixedContent: string;
  summary: string;
  status: string;
}

/**
 * Contained legacy endpoint handler for direct AI Quick-Fix.
 * Direct external AI transmission and unverified file overwrites are permanently disabled;
 * callers must use the gated AI Suggested Fix preview/validate/apply workflow.
 */
@Injectable()
export class ApplyAiFixService {
  constructor(
    private readonly organizationContext: OrganizationContextService,
    private readonly projectAccess: ConversionProjectAccessService,
    @Optional()
    @Inject(AUDIT_REPOSITORY)
    private readonly auditRepository?: AuditRepository,
  ) {}

  async execute(input: ApplyAiFixCommand): Promise<ApplyAiFixResult> {
    const organization = await this.organizationContext.resolve(
      input.userId,
      input.organizationHeader,
      input.projectId,
    );
    await this.projectAccess.requireAssignment(input.userId, organization.id, input.projectId);

    if (this.auditRepository) {
      await this.auditRepository.append({
        actorUserId: input.userId,
        organizationId: organization.id,
        action: 'AI_QUICK_FIX_CONTAINED_BLOCKED',
        resourceType: 'validation_finding',
        resourceId: input.findingId,
        metadata: {
          projectId: input.projectId,
          validationRunId: input.validationRunId,
          reasonCode: 'AI_QUICK_FIX_CONTAINED',
        },
      });
    }

    throw new GoneException({
      code: 'AI_QUICK_FIX_CONTAINED',
      message:
        'Direct AI Quick-Fix auto-overwrite has been disabled. Use the gated AI Suggested Fix preview, validation, and approval workflow.',
    });
  }
}
