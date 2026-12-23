import { ContractBillingService } from '../../crm/application/contract-billing.service';
import { BadRequestException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { ORGANIZATION_REPOSITORY, OrganizationRepository } from '../../organizations/domain/organization.repository';
import { OrganizationRole, OrganizationType } from '../../organizations/domain/organization.types';
import { RbacService } from '../../rbac/application/rbac.service';
import { WorkforceService } from '../../workforce/application/workforce.service';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  ConversionType,
  MANAGED_PROJECT_STAGE_ORDER,
  ManagedProjectStage,
  PROJECT_REPOSITORY,
  ProjectRecord,
  ProjectRepository,
  ProjectStatus,
} from '../domain/project.types';
import { workspaceServiceMode } from '../../crm/domain/contract-entitlement';

interface ResolvedUser {
  id: string;
  email?: string;
  fullName?: string;
  isActive?: boolean;
  isLocked?: boolean;
}

export type TeamLeadResolution = 'ACTIVE' | 'INACTIVE' | 'UNAVAILABLE';

export type EnrichedProject = ProjectRecord & {
  organizationName?: string;
  partnerContactEmail?: string;
  /** Resolved from the live user record: ACTIVE, INACTIVE (deactivated/locked) or UNAVAILABLE (record missing). */
  assignedTeamLeadStatus?: TeamLeadResolution;
};

@Injectable()
export class ProjectService {
  constructor(
    @Inject(PROJECT_REPOSITORY) private readonly projects: ProjectRepository,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    @Inject(AUDIT_REPOSITORY) private readonly audit: AuditRepository,
    @Optional() private readonly workforce?: WorkforceService,
    @Optional() private readonly rbac?: RbacService,
    @Optional() @Inject(ORGANIZATION_REPOSITORY) private readonly organizations?: OrganizationRepository,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly contractBilling?: ContractBillingService,
    @Optional() private readonly staffScope?: ConversionProjectAccessService,
  ) {}

  async create(
    userId: string,
    organizationHeader: string | undefined,
    input: {
      name: string;
      description?: string;
      conversionType: ConversionType;
      serviceType?: 'SELF_SERVICE' | 'MANAGED';
      contractNumber?: string;
      contractId?: string;
      businessRequirements?: string;
    },
  ): Promise<ProjectRecord> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);

    // A workspace running on a contract follows that contract's service mode; only a workspace without
    // one falls back to its organization type.
    const isPartnerOrManagedOrg =
      workspaceServiceMode(organization.serviceMode) === 'ALSM_MANAGED' ||
      (!organization.activeContractNumber &&
        (organization.type === OrganizationType.PARTNER || organization.type === OrganizationType.ENTERPRISE));
    const effectiveServiceType = input.serviceType || (isPartnerOrManagedOrg ? 'MANAGED' : 'SELF_SERVICE');
    const isManaged = effectiveServiceType === 'MANAGED';
    const scopedContractId = await this.contractBilling?.assertProjectCreation(organization.id, input.contractId, input.contractNumber, isManaged);
    const project = await this.projects.create({
      organizationId: organization.id,
      createdBy: userId,
      name: input.name,
      description: input.description,
      conversionType: input.conversionType,
      serviceType: effectiveServiceType,
      status: isManaged ? ProjectStatus.SUBMITTED : ProjectStatus.DRAFT,
      contractNumber: input.contractNumber,
      contractId: scopedContractId ?? input.contractId,
      currentStage: isManaged ? ManagedProjectStage.REQUIREMENTS_GATHERING : undefined,
      stageIndex: isManaged ? 1 : undefined,
      progressPct: isManaged ? 11 : undefined,
      submittedAt: isManaged ? new Date() : undefined,
      submittedBy: isManaged ? userId : undefined,
      businessRequirements: input.businessRequirements,
    });

    void this.audit
      .append({
        actorUserId: userId,
        organizationId: organization.id,
        action: isManaged ? 'MANAGED_PROJECT_SUBMITTED' : 'PROJECT_CREATED',
        resourceType: 'PROJECT',
        resourceId: project.id,
        metadata: {
          projectName: project.name,
          conversionType: project.conversionType,
          serviceType: project.serviceType || 'SELF_SERVICE',
          status: project.status,
        },
      })
      .catch(() => {});

    if (this.notifications) {
      void this.notifications
        .createForOrganizationMembers({
          organizationId: organization.id,
          roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
          excludeUserIds: [userId],
          type: isManaged ? 'MANAGED_PROJECT_SUBMITTED' : 'PROJECT_CREATED',
          category: 'PROJECT',
          actorId: userId,
          title: isManaged ? 'Managed Project Submitted' : 'New Organization Project Created',
          message: `Project "${project.name}" (${project.conversionType}) has been ${isManaged ? 'submitted for managed modernization' : 'created'}.`,
          resourceType: 'PROJECT',
          resourceId: project.id,
          actionUrl: isManaged ? `/managed-projects/${project.id}` : '/organisation/projects',
          eventKey: `project-created-${project.id}`,
          metadata: { projectName: project.name, conversionType: project.conversionType, status: project.status },
        })
        .catch(() => {});
    }

    return project;
  }

  async createDemo(
    userId: string,
    organizationHeader: string | undefined,
    input?: { name?: string; description?: string },
  ): Promise<ProjectRecord> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader);
    const projectName = input?.name || `ALSM Demo Banking Modernization ${new Date().toISOString().slice(0, 10)}`;
    const project = await this.projects.create({
      organizationId: organization.id,
      createdBy: userId,
      name: projectName,
      description:
        input?.description ||
        'Interactive demonstration project with pre-configured BMS screens and COBOL batch logic for customer presentations.',
      conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
      status: ProjectStatus.ACTIVE,
      isDemo: true,
    });
    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DEMO_PROJECT_CREATED',
      resourceType: 'PROJECT',
      resourceId: project.id,
    });
    return project;
  }

  async listAssignableTeamLeads(): Promise<
    Array<{ id: string; fullName: string; email: string; role: string; activeWorkload: number }>
  > {
    const [internalStaff, projects] = await Promise.all([
      (this.workforce ? this.workforce.getInternalEmployees() : Promise.resolve([])),
      this.projects.findAll(),
    ]);

    const workload = new Map<string, number>();
    for (const project of projects) {
      if (project.status === ProjectStatus.COMPLETED || !project.assignedTeamLeadId) continue;
      workload.set(project.assignedTeamLeadId, (workload.get(project.assignedTeamLeadId) ?? 0) + 1);
    }

    const isTeamLead = (emp: { role?: string; roles?: string[] }): boolean => {
      const candidates = [emp.role, ...(Array.isArray(emp.roles) ? emp.roles : [])]
        .filter((r): r is string => Boolean(r))
        .map((r) => r.trim().toUpperCase().replace(/[\s-]+/g, '_'));
      return candidates.some((r) => r === 'TEAM_LEAD');
    };

    return internalStaff
      .filter((emp) => emp.status === 'ACTIVE' && isTeamLead(emp))
      .map((emp) => ({
        id: emp.userId,
        fullName: emp.fullName || emp.email,
        email: emp.email,
        role: emp.role || 'Team Lead',
        activeWorkload: workload.get(emp.userId) ?? 0,
      }))
      .sort((a, b) => a.activeWorkload - b.activeWorkload || a.fullName.localeCompare(b.fullName));
  }

  async assignTeamLead(
    userId: string,
    projectId: string,
    teamLeadId: string,
    note?: string,
  ): Promise<ProjectRecord> {
    // 1. Strict constraint: team lead must be an active ALSM internal Web2 employee
    if (this.workforce) await this.workforce.validateInternalEmployee(teamLeadId);

    // 2. Lookup team lead & assigning admin details
    const allUsers = this.rbac ? await this.rbac.getAllUsers() : [];
    const teamLeadUser = allUsers.find((u) => u.id === teamLeadId);
    const adminUser = allUsers.find((u) => u.id === userId);

    const project = await this.projects.assignTeamLead(projectId, {
      teamLeadId,
      teamLeadName: teamLeadUser?.fullName || teamLeadUser?.email || 'Team Lead',
      assignedBy: userId,
      assignedByName: adminUser?.fullName || adminUser?.email || 'Platform Admin',
      note: note || '',
    });
    if (!project) throw this.notFound();

    await this.audit.append({
      actorUserId: userId,
      organizationId: project.organizationId,
      action: 'PROJECT_ASSIGNED_TO_TEAM_LEAD',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        assignedTeamLeadId: teamLeadId,
        assignedTeamLeadName: teamLeadUser?.fullName || teamLeadUser?.email || '',
        note: note || '',
        status: project.status,
        currentStage: project.currentStage || '',
      },
    });

    if (this.notifications) {
      await this.notifications
        .createForUsers({
          recipientUserIds: [teamLeadId],
          type: 'PROJECT_TEAM_LEAD_ASSIGNED',
          category: 'PROJECT',
          organizationId: project.organizationId,
          actorId: userId,
          title: 'Assigned as Project Team Lead',
          message: `You were assigned as Team Lead for project "${project.name}".`,
          resourceType: 'PROJECT',
          resourceId: project.id,
          actionUrl: `/team-lead/projects`,
          eventKey: `project-lead-${project.id}-${teamLeadId}`,
          metadata: { projectName: project.name, status: project.status },
        })
        .catch(() => {});
    }

    return project;
  }

  async updateStage(
    userId: string,
    projectId: string,
    targetStage: ManagedProjectStage,
    note?: string,
  ): Promise<ProjectRecord> {
    const existing = this.projects.findUnscopedById
      ? await this.projects.findUnscopedById(projectId)
      : await this.projects.findById(projectId);
    if (!existing) throw this.notFound();

    const stageIdx = MANAGED_PROJECT_STAGE_ORDER.indexOf(targetStage);
    if (stageIdx === -1) {
      throw new BadRequestException(`Invalid managed project stage: ${targetStage}`);
    }
    const stageNumber = stageIdx + 1;
    const progressPct = Math.round((stageNumber / 9) * 100);

    let statusUpdate: ProjectStatus | undefined = undefined;
    if (targetStage === ManagedProjectStage.CUSTOMER_REVIEW) {
      statusUpdate = ProjectStatus.AWAITING_CUSTOMER_REVIEW;
    } else if (targetStage === ManagedProjectStage.ACCEPTANCE) {
      statusUpdate = ProjectStatus.AWAITING_ACCEPTANCE;
    } else if (targetStage === ManagedProjectStage.DELIVERY) {
      statusUpdate = ProjectStatus.COMPLETED;
    } else if (
      existing.status === ProjectStatus.APPROVED ||
      existing.status === ProjectStatus.READY_FOR_ASSIGNMENT
    ) {
      statusUpdate = ProjectStatus.IN_PROGRESS;
    }

    const updated = await this.projects.updateStage(
      projectId,
      targetStage,
      stageNumber,
      progressPct,
      statusUpdate,
    );
    if (!updated) throw this.notFound();

    await this.audit.append({
      actorUserId: userId,
      organizationId: existing.organizationId,
      action: 'PROJECT_STAGE_UPDATED',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        previousStage: existing.currentStage || '',
        newStage: targetStage,
        stageNumber: String(stageNumber),
        progressPct: String(progressPct),
        status: updated.status,
        note: note || '',
      },
    });

    if (this.notifications) {
      const targetOwners = existing.createdBy ? [existing.createdBy] : [];
      await Promise.all([
        this.notifications.createForOrganizationMembers({
          organizationId: existing.organizationId,
          roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
          excludeUserIds: [userId],
          type: 'PROJECT_STAGE_UPDATED',
          category: 'PROJECT',
          actorId: userId,
          title: 'Project Stage Updated',
          message: `Project "${existing.name}" advanced to ${targetStage.replace(/_/g, ' ')} (${progressPct}%).`,
          resourceType: 'PROJECT',
          resourceId: projectId,
          actionUrl: `/managed-projects/${projectId}`,
          eventKey: `project-stage-${projectId}-${targetStage}-${updated.status}`,
          metadata: { projectName: existing.name, stage: targetStage, progressPct, status: updated.status },
        }),
        targetOwners.length && !targetOwners.includes(userId)
          ? this.notifications.createForUsers({
              recipientUserIds: targetOwners,
              type: 'PROJECT_STAGE_UPDATED',
              category: 'PROJECT',
              organizationId: existing.organizationId,
              actorId: userId,
              title: 'Project Stage Updated',
              message: `Project "${existing.name}" advanced to ${targetStage.replace(/_/g, ' ')} (${progressPct}%).`,
              resourceType: 'PROJECT',
              resourceId: projectId,
              actionUrl: `/managed-projects/${projectId}`,
              eventKey: `project-stage-${projectId}-${targetStage}-${updated.status}`,
              metadata: { projectName: existing.name, stage: targetStage, progressPct, status: updated.status },
            })
          : Promise.resolve(0),
      ]).catch(() => {});
    }

    return updated;
  }

  async adminReview(
    userId: string,
    projectId: string,
    action: 'APPROVE' | 'REQUEST_INFO' | 'REJECT',
    notes?: string,
  ): Promise<ProjectRecord> {
    const existing = this.projects.findUnscopedById
      ? await this.projects.findUnscopedById(projectId)
      : await this.projects.findById(projectId);
    if (!existing) throw this.notFound();

    let newStatus: ProjectStatus;
    if (action === 'APPROVE') {
      newStatus = ProjectStatus.READY_FOR_ASSIGNMENT;
    } else if (action === 'REQUEST_INFO') {
      newStatus = ProjectStatus.NEEDS_INFO;
    } else {
      newStatus = ProjectStatus.REJECTED;
    }

    const updated = await this.projects.update(projectId, existing.organizationId, {
      status: newStatus,
      adminReviewNotes: notes || '',
    });
    if (!updated) throw this.notFound();

    await this.audit.append({
      actorUserId: userId,
      organizationId: existing.organizationId,
      action: `PROJECT_REVIEW_${action}`,
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        action,
        status: newStatus,
        notes: notes || '',
      },
    });

    if (this.notifications) {
      const reviewLabel =
        action === 'APPROVE'
          ? 'Approved for Assignment'
          : action === 'REQUEST_INFO'
          ? 'Additional Info Requested'
          : 'Review Rejected';
      await this.notifications
        .createForOrganizationMembers({
          organizationId: existing.organizationId,
          roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
          excludeUserIds: [userId],
          type: `PROJECT_REVIEW_${action}`,
          category: 'PROJECT',
          actorId: userId,
          title: `Project Review: ${reviewLabel}`,
          message: `Project "${existing.name}" status changed to ${newStatus}.${notes ? ` Notes: ${notes}` : ''}`,
          resourceType: 'PROJECT',
          resourceId: projectId,
          actionUrl: `/managed-projects/${projectId}`,
          eventKey: `project-review-${projectId}-${action}-${Date.now()}`,
          metadata: { projectName: existing.name, action, status: newStatus },
        })
        .catch(() => {});
    }

    return updated;
  }

  async acceptProject(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    notes?: string,
  ): Promise<ProjectRecord> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    const existing = await this.requireProject(projectId, organization.id);

    const allUsers = this.rbac ? await this.rbac.getAllUsers() : [];
    const user = allUsers.find((u) => u.id === userId);

    const updated = await this.projects.recordAcceptance(projectId, {
      accepted: true,
      acceptedBy: userId,
      acceptedByName: user?.fullName || user?.email || 'Customer Representative',
      acceptedAt: new Date(),
      notes: notes || 'Modernization deliverables approved and accepted by customer.',
    });
    if (!updated) throw this.notFound();

    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'PROJECT_ACCEPTED_BY_CUSTOMER',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        acceptedBy: userId,
        acceptedByName: user?.fullName || user?.email || '',
        notes: notes || '',
        status: updated.status,
        currentStage: updated.currentStage || '',
      },
    });

    if (this.notifications) {
      const staffRecipients = [existing.assignedTeamLeadId, existing.assignedStaffId].filter(
        (id): id is string => Boolean(id && id !== userId),
      );
      if (staffRecipients.length) {
        await this.notifications
          .createForUsers({
            recipientUserIds: staffRecipients,
            type: 'PROJECT_ACCEPTED_BY_CUSTOMER',
            category: 'PROJECT',
            organizationId: organization.id,
            actorId: userId,
            title: 'Project Accepted by Customer',
            message: `Customer accepted deliverables for project "${existing.name}".`,
            resourceType: 'PROJECT',
            resourceId: projectId,
            actionUrl: `/partners/projects/${projectId}/workspace`,
            eventKey: `project-accepted-${projectId}`,
            metadata: { projectName: existing.name, status: updated.status },
          })
          .catch(() => {});
      }
    }

    return updated;
  }

  private async enrichPartnerMetadata(
    items: ProjectRecord[],
    preloadedOrg?: { id: string; name?: string; members?: Array<{ userId: string; role: OrganizationRole }> } | null,
  ): Promise<EnrichedProject[]> {
    if ((!this.organizations && !this.rbac) || items.length === 0) {
      return items;
    }

    const orgIds = Array.from(new Set(items.map((p) => p.organizationId).filter(Boolean)));
    const initialOrgs: Array<{ id: string; name?: string; members?: Array<{ userId: string; role: OrganizationRole }> }> =
      preloadedOrg ? [preloadedOrg] : [];
    const missingOrgIds = orgIds.filter((id) => !initialOrgs.some((o) => o.id === id));

    let fetchedOrgs: Array<{ id: string; name?: string; members?: Array<{ userId: string; role: OrganizationRole }> }> = [];
    if (missingOrgIds.length > 0 && this.organizations) {
      if (missingOrgIds.length <= 15) {
        const res = await Promise.all(
          missingOrgIds.map((id) => this.organizations!.findById(id).catch(() => null)),
        );
        fetchedOrgs = res.filter((o): o is NonNullable<typeof o> => Boolean(o));
      } else if (this.organizations.findAll) {
        fetchedOrgs = await this.organizations.findAll().catch(() => []);
      }
    }
    const orgsList = [...initialOrgs, ...fetchedOrgs];
    const orgById = new Map(orgsList.map((o) => [o.id, o]));

    const userIds = new Set<string>();
    for (const p of items) {
      if (p.createdBy) userIds.add(p.createdBy);
      if (p.assignedTeamLeadId) userIds.add(p.assignedTeamLeadId);
      const org = orgById.get(p.organizationId);
      const ownerMember = org?.members?.find((m) => m.role === OrganizationRole.OWNER) ?? org?.members?.[0];
      if (ownerMember?.userId) userIds.add(ownerMember.userId);
    }

    let allUsers: ResolvedUser[] = [];
    if (userIds.size > 0 && this.rbac) {
      if (userIds.size <= 15 && typeof this.rbac.getUserById === 'function') {
        const users = await Promise.all(
          Array.from(userIds).map((id) => this.rbac!.getUserById(id).catch(() => null)),
        );
        allUsers = users
          .filter((u): u is NonNullable<typeof u> => Boolean(u))
          .map((u) => ({
            id: String((u as any).id ?? (u as any)._id),
            email: (u as any).email,
            fullName: (u as any).fullName,
            isActive: (u as any).isActive,
            isLocked: (u as any).isLocked,
          }));
      } else {
        allUsers = await this.rbac.getAllUsers().catch(() => []);
      }
    }

    return this.attachPartnerMetadata(items, allUsers, orgsList);
  }

  private async attachPartnerMetadata(
    items: ProjectRecord[],
    allUsers: ResolvedUser[],
    orgsList: Array<{ id: string; name?: string; members?: Array<{ userId: string; role: OrganizationRole }> }>,
  ): Promise<EnrichedProject[]> {

    const userEmailById = new Map<string, string>();
    const userById = new Map<string, ResolvedUser>();
    for (const u of allUsers) {
      if (u.id && u.email) userEmailById.set(u.id, u.email);
      if (u.id) userById.set(u.id, u);
    }

    const orgById = new Map(orgsList.map((o) => [o.id, o]));
    const missingOrgIds = Array.from(
      new Set(items.map((p) => p.organizationId).filter((id) => id && !orgById.has(id))),
    );
    if (missingOrgIds.length > 0 && this.organizations) {
      const fetched = await Promise.all(
        missingOrgIds.map((id) => this.organizations!.findById(id).catch(() => null)),
      );
      fetched.forEach((org) => {
        if (org?.id) orgById.set(org.id, org);
      });
    }

    return items.map((project) => {
      const org = orgById.get(project.organizationId);
      const ownerMember = org?.members?.find((m) => m.role === OrganizationRole.OWNER) ?? org?.members?.[0];
      const email =
        (project.createdBy ? userEmailById.get(project.createdBy) : undefined) ||
        (ownerMember ? userEmailById.get(ownerMember.userId) : undefined);

      // The Team Lead's name comes from the live user record, not the copy stored on the project,
      // so legacy projects and ownership transfers never show a missing or stale name.
      const lead = project.assignedTeamLeadId ? userById.get(project.assignedTeamLeadId) : undefined;
      const leadName = lead ? lead.fullName?.trim() || lead.email : undefined;
      const leadFields = project.assignedTeamLeadId
        ? {
            ...(leadName ? { assignedTeamLeadName: leadName } : {}),
            assignedTeamLeadStatus: (!lead
              ? 'UNAVAILABLE'
              : lead.isActive === false || lead.isLocked
                ? 'INACTIVE'
                : 'ACTIVE') as TeamLeadResolution,
          }
        : {};

      return {
        ...project,
        ...(org?.name ? { organizationName: org.name } : {}),
        ...(email ? { partnerContactEmail: email } : {}),
        ...leadFields,
      };
    });
  }

  async list(
    userId: string,
    organizationHeader?: string,
    isPlatformAdmin = false,
  ): Promise<ProjectRecord[]> {
    if (isPlatformAdmin && !organizationHeader?.trim()) {
      const [items, allUsers, orgsList] = await Promise.all([
        this.projects.findAll(),
        this.rbac ? this.rbac.getAllUsers().catch(() => []) : Promise.resolve([]),
        this.organizations?.findAll ? this.organizations.findAll().catch(() => []) : Promise.resolve([]),
      ]);
      return this.attachPartnerMetadata(items, allUsers, orgsList);
    }
    const isInternal =
      typeof this.organizationContext?.isInternalOrAdmin === 'function'
        ? await this.organizationContext.isInternalOrAdmin(userId).catch(() => false)
        : false;
    if (isInternal && !organizationHeader?.trim()) {
      // Conversion Staff only see the projects they are assigned to, not every project on the platform.
      const assigned = await this.staffScope?.listAssignedProjectsIfStaffScoped(userId).catch(() => null);
      if (assigned) return this.enrichPartnerMetadata(assigned);
      return this.enrichPartnerMetadata(await this.projects.findAll());
    }
    const [organization, createdByMe, staffAllocated, leadAllocated] = await Promise.all([
      this.organizationContext.resolve(userId, organizationHeader).catch(() => null),
      this.projects.findByCreatedBy ? this.projects.findByCreatedBy(userId) : Promise.resolve([]),
      this.projects.findByAssignedStaff(userId),
      this.projects.findByAssignedTeamLead ? this.projects.findByAssignedTeamLead(userId) : Promise.resolve([]),
    ]);
    const own = organization ? await this.projects.findAll(organization.id) : [];
    const known = new Set(own.map((p) => p.id));
    const result = [...own];
    for (const p of [...(createdByMe ?? []), ...(staffAllocated ?? []), ...(leadAllocated ?? [])]) {
      if (!known.has(p.id)) {
        known.add(p.id);
        result.push(p);
      }
    }
    return this.enrichPartnerMetadata(result, organization);
  }

  async get(
    userId: string,
    organizationHeader: string | undefined,
    id: string,
    isPlatformAdmin = false,
  ): Promise<ProjectRecord> {
    if (isPlatformAdmin && !organizationHeader?.trim()) {
      let project = this.projects.findUnscopedById
        ? await this.projects.findUnscopedById(id)
        : null;
      if (!project) {
        const all = await this.projects.findAll();
        project = all.find((p) => p.id === id || p.name === id) ?? null;
      }
      if (!project) throw this.notFound();
      const [enriched] = await this.enrichPartnerMetadata([project]);
      return enriched;
    }
    const organization = await this.organizationContext.resolve(userId, organizationHeader, id);
    const project = await this.requireProject(id, organization.id);
    const [enriched] = await this.enrichPartnerMetadata([project], organization);
    return enriched;
  }

  async update(
    userId: string,
    organizationHeader: string | undefined,
    id: string,
    input: {
      name?: string;
      description?: string;
      status?: ProjectStatus;
      currentStage?: ManagedProjectStage;
      adminReviewNotes?: string;
    },
  ): Promise<ProjectRecord> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const project = await this.projects.update(id, organization.id, input);
    if (!project) throw this.notFound();
    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'PROJECT_UPDATED',
      resourceType: 'PROJECT',
      resourceId: id,
    });
    return project;
  }

  async remove(userId: string, organizationHeader: string | undefined, id: string): Promise<void> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
    ]);
    if (!(await this.projects.softDelete(id, organization.id))) throw this.notFound();
    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'PROJECT_DELETED',
      resourceType: 'PROJECT',
      resourceId: id,
    });
  }

  async getForOrganization(id: string, organizationId: string): Promise<ProjectRecord> {
    return this.requireProject(id, organizationId);
  }

  private async requireProject(id: string, organizationId: string): Promise<ProjectRecord> {
    const project = await this.projects.findById(id, organizationId);
    if (!project) throw this.notFound();
    return project;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({ code: 'PROJECT_NOT_FOUND', message: 'Project was not found' });
  }
}
