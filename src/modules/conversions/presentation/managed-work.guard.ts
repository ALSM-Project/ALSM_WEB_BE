import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { isManagedWork } from '../../crm/domain/contract-entitlement';
import {
  ORGANIZATION_REPOSITORY,
  OrganizationRepository,
} from '../../organizations/domain/organization.repository';
import { PROJECT_REPOSITORY, ProjectRepository } from '../../projects/domain/project.types';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { CONVERSION_JOB_REPOSITORY, ConversionJobRepository } from '../domain/conversion-job.types';

const STAFF_ROLES = new Set([
  'CONVERSION_STAFF',
  'STAFF',
  'TEAM_LEAD',
  'INTERNAL_SUPPORT',
  'ADMIN',
  'PLATFORM_ADMIN',
  'SYSTEM_ADMIN',
]);

/**
 * Under a managed contract ALSM staff convert, correct and export; the partner uploads, follows
 * progress and downloads what was released. The rule depends on the project, not on the caller's
 * PARTNER role: self-service customers can hold that role too and keep their own tools.
 */
@Injectable()
export class ManagedWorkGuard implements CanActivate {
  constructor(
    @Inject(PROJECT_REPOSITORY) private readonly projects: ProjectRepository,
    @Inject(ORGANIZATION_REPOSITORY) private readonly organizations: OrganizationRepository,
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly jobs: ConversionJobRepository,
    private readonly permissions: EffectivePermissionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      user?: { userId?: string };
      params: Record<string, string>;
    }>();
    const userId = request.user?.userId;
    if (!userId) return false;
    const projectId =
      request.params.projectId ?? (await this.jobs.findByIdAnyOrganization(request.params.id))?.projectId;
    // findById without an organization never matches, so it must not be used here.
    const [project, roles] = await Promise.all([
      projectId ? this.projects.findUnscopedById?.(projectId) : Promise.resolve(null),
      this.permissions.getUserRoles(userId),
    ]);
    if (!project) {
      throw new NotFoundException({ code: 'PROJECT_NOT_FOUND', message: 'Project was not found' });
    }

    if (roles.some((role) => STAFF_ROLES.has(role.toUpperCase()))) return true;
    if ((await this.permissions.getEffectivePermissions(userId)).includes('partner_project.start_conversion')) {
      return true;
    }
    const organization = await this.organizations.findById(project.organizationId);
    if (!organization?.members.some((member) => member.userId === userId)) {
      throw new ForbiddenException({
        code: 'ORGANIZATION_ACCESS_DENIED',
        message: 'You do not have access to this organization',
      });
    }
    if (isManagedWork(organization, project)) {
      throw new ForbiddenException({
        code: 'MANAGED_SERVICE_STAFF_ONLY',
        message: 'This project is delivered by ALSM staff. You can follow its progress and download released results.',
      });
    }
    return true;
  }
}
