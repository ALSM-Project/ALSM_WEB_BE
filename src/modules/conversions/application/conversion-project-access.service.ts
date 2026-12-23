import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import {
  ORGANIZATION_REPOSITORY,
  OrganizationRecord,
  OrganizationRepository,
} from '../../organizations/domain/organization.repository';
import {
  PROJECT_REPOSITORY,
  ProjectRecord,
  ProjectRepository,
} from '../../projects/domain/project.types';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { TEAM_REPOSITORY, TeamKind, TeamRepository } from '../../teams/domain/team.types';

export type MonitoringScopeKind = 'PLATFORM' | 'ASSIGNED' | 'ORGANIZATION';

export interface OperationalMonitoringScope {
  scope: MonitoringScopeKind;
  permissions: string[];
  organizations: OrganizationRecord[];
  projects: ProjectRecord[];
}

const OPERATIONS_MONITOR_ROLES = new Set([
  'ADMIN',
  'PLATFORM_ADMIN',
  'SYSTEM_ADMIN',
  'INTERNAL_SUPPORT',
  'TEAM_LEAD',
]);

/** Roles that see work beyond their own assignments; a Team Lead who also holds one is not scoped. */
const BROAD_VISIBILITY_ROLES = new Set([
  'ADMIN',
  'PLATFORM_ADMIN',
  'SYSTEM_ADMIN',
  'INTERNAL_SUPPORT',
  'SUPPORT',
  'SALES_MANAGER',
  'INTERNAL_SALES',
  'VP_OF_SALES',
  'SALES_VP',
]);

/** Conversion Staff access is the intersection of current organization membership,
 * current Conversion Team membership, and an explicit member/project assignment.
 * Re-read persisted relationships on every request; no permission/assignment cache. */
@Injectable()
export class ConversionProjectAccessService {
  constructor(
    private readonly permissions: EffectivePermissionsService,
    @Inject(TEAM_REPOSITORY) private readonly teams: TeamRepository,
    @Inject(ORGANIZATION_REPOSITORY) private readonly organizations: OrganizationRepository,
    @Inject(PROJECT_REPOSITORY) private readonly projects: ProjectRepository,
    private readonly context: OrganizationContextService,
  ) {}

  async requireAssignment(
    userId: string,
    organizationId: string,
    projectId: string,
  ): Promise<void> {
    const project = await this.projects.findById(projectId, organizationId);
    if (!project) {
      throw new ForbiddenException({
        code: 'CONVERSION_PROJECT_ASSIGNMENT_REQUIRED',
        message: 'Project does not belong to the authorized organization',
      });
    }
    const roles = (await this.permissions.getUserRoles(userId)).map((role) => role.toUpperCase());
    const requiresProjectAssignment = roles.some(
      (role) =>
        role === 'CONVERSION_STAFF' ||
        role === 'STAFF' ||
        role === 'INTERNAL_SUPPORT' ||
        role === 'TEAM_LEAD',
    );
    if (!requiresProjectAssignment) return; // Existing customer / platform-admin contract.
    // A Team Lead's explicit allocation (UC-86) decides who works on the project: the staff
    // member it names has access, and anyone else loses it, whatever their team says.
    const allocated = project.assignedStaffId;
    if (allocated) {
      if (allocated === userId) return;
      throw new ForbiddenException({
        code: 'CONVERSION_PROJECT_ASSIGNMENT_REQUIRED',
        message: 'You are not assigned to this conversion project',
      });
    }
    if (
      (project as { assignedTeamLeadId?: string }).assignedTeamLeadId === userId ||
      (Array.isArray((project as { assignedStaff?: string[] }).assignedStaff) &&
        ((project as { assignedStaff?: string[] }).assignedStaff ?? []).includes(userId))
    ) {
      return;
    }
    const teams = await this.teams.listForMember(userId, organizationId);
    if (
      !teams.some(
        (team) =>
          team.kind === TeamKind.CONVERSION &&
          team.organizationId === organizationId &&
          team.memberIds.includes(userId) &&
          team.projectAssignments.some(
            (assignment) =>
              assignment.projectId === projectId && assignment.memberIds.includes(userId),
          ),
      )
    ) {
      throw new ForbiddenException({
        code: 'CONVERSION_PROJECT_ASSIGNMENT_REQUIRED',
        message: 'You are not assigned to this conversion project',
      });
    }
  }

  async listQueueProjects(userId: string, organizationHeader?: string): Promise<ProjectRecord[]> {
    const [permissions, roles] = await Promise.all([
      this.permissions.getEffectivePermissions(userId),
      this.permissions.getUserRoles(userId),
    ]);
    if (
      !permissions.some((permission) =>
        ['conversions.queue.view', 'quality-review.manage'].includes(permission),
      )
    ) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to view this queue',
      });
    }
    const conversionStaff = roles.some((role) => role.toUpperCase() === 'CONVERSION_STAFF');
    const operationsMonitor = roles.some((role) => OPERATIONS_MONITOR_ROLES.has(role.toUpperCase()));
    if (!conversionStaff) {
      if (this.isTeamLeadOnlyRoles(roles)) return this.collectTeamLeadProjects(userId, organizationHeader);
      if (operationsMonitor) {
        const cleanOrgHeader = organizationHeader?.trim();
        const allProjects = cleanOrgHeader
          ? await this.projects.findAll(cleanOrgHeader)
          : await this.projects.findAll();
        return allProjects
          .filter((p) => !p.deletedAt)
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      }
      const organization = await this.context.resolve(userId, organizationHeader);
      return this.projects.findAll(organization.id);
    }
    return this.collectAssignedProjects(userId, organizationHeader);
  }

  /**
   * Pure Conversion Staff are scoped to the projects they are assigned to; returns those
   * projects, or null when the user is not scoped that way (admins, team leads, customers…).
   * Reuses the same assignment rules as the conversion queue so every list agrees.
   */
  async listAssignedProjectsIfStaffScoped(userId: string): Promise<ProjectRecord[] | null> {
    const roles = await this.permissions.getUserRoles(userId);
    if (roles.some((role) => role.toUpperCase() === 'CONVERSION_STAFF')) {
      return this.collectAssignedProjects(userId);
    }
    // A Team Lead only sees the projects an admin assigned to them (and so those projects' companies).
    if (this.isTeamLeadOnlyRoles(roles)) return this.collectTeamLeadProjects(userId);
    return null;
  }

  private isTeamLeadOnlyRoles(roles: string[]): boolean {
    const upper = roles.map((role) => role.toUpperCase());
    return upper.includes('TEAM_LEAD') && !upper.some((role) => BROAD_VISIBILITY_ROLES.has(role));
  }

  private async collectTeamLeadProjects(
    userId: string,
    organizationHeader?: string,
  ): Promise<ProjectRecord[]> {
    const organizationId = organizationHeader?.trim() || undefined;
    const assigned = this.projects.findByAssignedTeamLead
      ? await this.projects.findByAssignedTeamLead(userId, organizationId)
      : [];
    return assigned
      .filter((project) => !project.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  private async collectAssignedProjects(
    userId: string,
    organizationHeader?: string,
  ): Promise<ProjectRecord[]> {
    // An explicit header still has to pass tenant membership checks.
    const organization = organizationHeader
      ? await this.context.resolve(userId, organizationHeader)
      : undefined;
    const teams = await this.teams.listForMember(userId, organization?.id);
    const projects = new Map<string, ProjectRecord>();
    for (const team of teams) {
      if (
        team.kind !== TeamKind.CONVERSION ||
        !team.memberIds.includes(userId) ||
        (organization && team.organizationId !== organization.id) ||
        !(await this.organizations.findForMember(team.organizationId, userId))
      )
        continue;
      for (const assignment of team.projectAssignments) {
        if (!assignment.memberIds.includes(userId)) continue;
        const project = await this.projects.findById(assignment.projectId, team.organizationId);
        if (
          project &&
          project.id === assignment.projectId &&
          project.organizationId === team.organizationId &&
          !project.deletedAt &&
          // Allocated to someone else by a Team Lead: it left this person's queue.
          (!project.assignedStaffId || project.assignedStaffId === userId)
        ) {
          projects.set(project.id, project);
        }
      }
    }
    // Projects a Team Lead allocated to this person directly (UC-86).
    for (const project of await this.projects.findByAssignedStaff(userId, organization?.id)) {
      if (!project.deletedAt) projects.set(project.id, project);
    }
    return [...projects.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }

  async resolveMonitoringScope(
    userId: string,
    organizationHeader?: string,
  ): Promise<OperationalMonitoringScope> {
    const [permissions, roles] = await Promise.all([
      this.permissions.getEffectivePermissions(userId),
      this.permissions.getUserRoles(userId),
    ]);
    if (
      !permissions.some((permission) =>
        ['conversions.queue.view', 'quality-review.manage'].includes(permission),
      )
    ) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to view this queue',
      });
    }

    const conversionStaff = roles.some((role) => role.toUpperCase() === 'CONVERSION_STAFF');
    const operationsMonitor = roles.some((role) => OPERATIONS_MONITOR_ROLES.has(role.toUpperCase()));
    if (!conversionStaff && this.isTeamLeadOnlyRoles(roles)) {
      const assignedProjects = await this.collectTeamLeadProjects(userId, organizationHeader);
      const orgIds = [...new Set(assignedProjects.map((p) => p.organizationId))];
      const orgs = (
        await Promise.all(orgIds.map((orgId) => this.organizations.findById(orgId)))
      ).filter((org): org is OrganizationRecord => Boolean(org));
      return { scope: 'ASSIGNED', permissions, organizations: orgs, projects: assignedProjects };
    }
    if (!conversionStaff && operationsMonitor) {
      const cleanOrgHeader = organizationHeader?.trim();
      const [allOrgs, allProjects] = await Promise.all([
        this.organizations.findAll ? this.organizations.findAll() : Promise.resolve([]),
        cleanOrgHeader ? this.projects.findAll(cleanOrgHeader) : this.projects.findAll(),
      ]);
      const activeProjects = allProjects.filter((p) => !p.deletedAt);
      const scopedOrgs = cleanOrgHeader
        ? allOrgs.filter((org) => org.id === cleanOrgHeader)
        : allOrgs;
      return {
        scope: 'PLATFORM',
        permissions,
        organizations: scopedOrgs,
        projects: activeProjects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      };
    }

    if (conversionStaff) {
      const assignedProjects = await this.listQueueProjects(userId, organizationHeader);
      const orgIds = [...new Set(assignedProjects.map((p) => p.organizationId))];
      const orgs = (
        await Promise.all(orgIds.map((orgId) => this.organizations.findById(orgId)))
      ).filter((org): org is OrganizationRecord => Boolean(org));
      return {
        scope: 'ASSIGNED',
        permissions,
        organizations: orgs,
        projects: assignedProjects,
      };
    }

    const organization = await this.context.resolve(userId, organizationHeader);
    const orgProjects = (await this.projects.findAll(organization.id)).filter((p) => !p.deletedAt);
    return {
      scope: 'ORGANIZATION',
      permissions,
      organizations: [organization],
      projects: orgProjects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    };
  }

  private async isConversionStaff(userId: string): Promise<boolean> {
    return (await this.permissions.getUserRoles(userId)).some(
      (role) => role.toUpperCase() === 'CONVERSION_STAFF',
    );
  }

  private async isOperationsMonitor(userId: string): Promise<boolean> {
    const roles = await this.permissions.getUserRoles(userId);
    return roles.some((role) => OPERATIONS_MONITOR_ROLES.has(role.toUpperCase()));
  }
}
