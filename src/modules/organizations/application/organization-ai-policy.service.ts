import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ORGANIZATION_REPOSITORY,
  OrganizationAiProcessingPolicy,
  OrganizationRepository,
} from '../domain/organization.repository';
import { OrganizationContextService } from './organization-context.service';
import { OrganizationAuthorizationService } from './organization-authorization.service';
import { OrganizationRole } from '../domain/organization.types';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { OrganizationAiPrivacySettings } from '../../validation/domain/ai-security-policy.types';

export interface UpdateOrganizationAiPolicyCommand {
  userId: string;
  organizationId?: string;
  aiProcessingPolicy: OrganizationAiProcessingPolicy;
  aiValidationEnabled: boolean;
  aiSuggestedFixEnabled: boolean;
}

@Injectable()
export class OrganizationAiPolicyService {
  constructor(
    @Inject(ORGANIZATION_REPOSITORY) private readonly organizations: OrganizationRepository,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    @Optional()
    @Inject(AUDIT_REPOSITORY)
    private readonly auditRepository?: AuditRepository,
  ) {}

  async getPolicy(userId: string, organizationHeader?: string): Promise<OrganizationAiPrivacySettings> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
      OrganizationRole.VIEWER,
    ]);
    return {
      organizationId: organization.id,
      aiProcessingPolicy:
        organization.aiPrivacyPolicy === 'EXTERNAL_AI_ALLOWED'
          ? 'EXTERNAL_AI_ALLOWED'
          : 'RULE_BASED_ONLY',
      aiValidationEnabled: organization.limits?.aiValidationEnabled === true,
      aiSuggestedFixEnabled: organization.limits?.aiSuggestedFixEnabled === true,
      aiPolicyUpdatedAt: organization.aiPolicyUpdatedAt,
      aiPolicyUpdatedBy: organization.aiPolicyUpdatedBy,
    };
  }

  async updatePolicy(
    command: UpdateOrganizationAiPolicyCommand,
  ): Promise<OrganizationAiPrivacySettings> {
    if (
      command.aiProcessingPolicy !== 'RULE_BASED_ONLY' &&
      command.aiProcessingPolicy !== 'EXTERNAL_AI_ALLOWED'
    ) {
      throw new BadRequestException({
        code: 'INVALID_AI_PROCESSING_POLICY',
        message: 'aiProcessingPolicy must be RULE_BASED_ONLY or EXTERNAL_AI_ALLOWED',
      });
    }

    const organization = await this.organizationContext.resolve(
      command.userId,
      command.organizationId,
    );
    this.authorization.require(organization, command.userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
    ]);

    const effectiveValidation =
      command.aiProcessingPolicy === 'EXTERNAL_AI_ALLOWED' && Boolean(command.aiValidationEnabled);
    const effectiveSuggestedFix =
      effectiveValidation && Boolean(command.aiSuggestedFixEnabled);
    const updatedAt = new Date();

    if (!this.organizations.updateAiPrivacyPolicy) {
      throw new NotFoundException({
        code: 'ORGANIZATION_POLICY_UPDATE_UNSUPPORTED',
        message: 'Organization AI policy storage is not available',
      });
    }

    const updated = await this.organizations.updateAiPrivacyPolicy(organization.id, {
      aiPrivacyPolicy: command.aiProcessingPolicy,
      aiValidationEnabled: effectiveValidation,
      aiSuggestedFixEnabled: effectiveSuggestedFix,
      updatedBy: command.userId,
      updatedAt,
    });
    if (!updated) {
      throw new NotFoundException({
        code: 'ORGANIZATION_NOT_FOUND',
        message: 'Organization not found',
      });
    }

    if (this.auditRepository) {
      await this.auditRepository.append({
        actorUserId: command.userId,
        organizationId: organization.id,
        action: 'ORGANIZATION_AI_POLICY_UPDATED',
        resourceType: 'organization',
        resourceId: organization.id,
        metadata: {
          previousPolicy: organization.aiPrivacyPolicy ?? 'RULE_BASED_ONLY',
          nextPolicy: command.aiProcessingPolicy,
          aiValidationEnabled: String(effectiveValidation),
          aiSuggestedFixEnabled: String(effectiveSuggestedFix),
        },
      });
    }

    return {
      organizationId: updated.id,
      aiProcessingPolicy:
        updated.aiPrivacyPolicy === 'EXTERNAL_AI_ALLOWED'
          ? 'EXTERNAL_AI_ALLOWED'
          : 'RULE_BASED_ONLY',
      aiValidationEnabled: updated.limits?.aiValidationEnabled === true,
      aiSuggestedFixEnabled: updated.limits?.aiSuggestedFixEnabled === true,
      aiPolicyUpdatedAt: updated.aiPolicyUpdatedAt,
      aiPolicyUpdatedBy: updated.aiPolicyUpdatedBy,
    };
  }
}
