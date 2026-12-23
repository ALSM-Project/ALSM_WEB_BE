import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAiDevAccessRelaxed } from '../domain/ai-dev-access';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { ContractBillingService } from '../../crm/application/contract-billing.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ProjectService } from '../../projects/application/project.service';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { isManagedWork } from '../../crm/domain/contract-entitlement';

@Injectable()
export class AiProjectAuthorizationService {
  private readonly logger = new Logger(AiProjectAuthorizationService.name);

  constructor(
    private readonly organizations: OrganizationContextService,
    private readonly projects: ProjectService,
    private readonly assignments: ConversionProjectAccessService,
    private readonly permissions: EffectivePermissionsService,
    private readonly contracts: ContractBillingService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async require(userId: string | undefined, organizationId: string, projectId: string, correction: boolean): Promise<void> {
    if (!userId) throw this.denied();
    const organization = await this.organizations.resolve(userId, organizationId, projectId);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    const managed = isManagedWork(organization, project);
    if (organization.id !== organizationId) {
      throw this.denied();
    }
    if (this.config && isAiDevAccessRelaxed((key) => this.config?.get(key))) {
      this.logger.warn('AI_DEV_RELAXED_ACCESS is on: role, entitlement and consent checks are skipped (test only)');
      return;
    }
    if (organization.status !== 'ACTIVE') {
      const code = organization.status === 'TRIAL' ? 'AI_ORGANIZATION_TRIAL' :
        organization.status === 'SUSPENDED' ? 'AI_ORGANIZATION_SUSPENDED' : 'AI_ORGANIZATION_INACTIVE';
      throw new ForbiddenException({
        code,
        message: 'AI validation requires an active organization',
      });
    }
    if (project.isDemo) {
      throw new ForbiddenException({
        code: 'AI_DEMO_PROJECT_UNSUPPORTED',
        message: 'External AI is unavailable for demo projects',
      });
    }
    const requiredPermission = correction || managed ? 'quality-review.manage' : 'conversion.execute';
    const memberRole = organization.members.find((member) => member.userId === userId)?.role;
    const isSelfServiceOwner = !managed && !correction &&
      (memberRole === OrganizationRole.OWNER || memberRole === OrganizationRole.ORGANIZATION_OWNER);
    if (!isSelfServiceOwner) {
      const permissions = await this.permissions.getEffectivePermissions(userId);
      if (!permissions.includes(requiredPermission)) {
        throw this.denied();
      }
    }
    if (managed) {
      const roles = await this.permissions.getUserRoles(userId);
      if (!roles.some((role) => ['CONVERSION_STAFF', 'STAFF', 'TEAM_LEAD'].includes(role.toUpperCase()))) {
        throw this.denied();
      }
    }
    await this.assignments.requireAssignment(userId, organization.id, projectId);
    if (
      organization.aiPrivacyPolicy !== 'EXTERNAL_AI_ALLOWED' ||
      organization.limits?.aiValidationEnabled !== true ||
      (correction && organization.limits.aiSuggestedFixEnabled !== true)
    ) {
      throw new ForbiddenException({
        code: 'AI_PLATFORM_ENTITLEMENT_REQUIRED',
        message: 'The platform has not enabled this AI operation for your organization',
      });
    }
    const consent = organization.aiConsent;
    if (consent?.policy !== 'EXTERNAL_AI_ALLOWED' || consent.validation !== true ||
        (correction && consent.suggestedFix !== true)) {
      throw new ForbiddenException({
        code: 'AI_ORGANIZATION_CONSENT_REQUIRED',
        message: 'Your organization has not approved external AI for this operation',
      });
    }
    await this.contracts.assertProjectAction(projectId, organizationId, 'CONVERSION_START', {
      contractNumber: organization.activeContractNumber, managed,
    });
  }

  private denied(): ForbiddenException {
    return new ForbiddenException({
      code: 'AI_PROJECT_ACCESS_DENIED', message: 'Your account or project is not eligible for this AI operation',
    });
  }
}
