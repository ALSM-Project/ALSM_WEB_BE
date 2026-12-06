import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import {
  EmploymentStatus,
  MembershipStatus,
  OrganizationType,
  WorkforceMemberType,
} from '../../organizations/domain/organization.types';
import {
  Organization,
  OrganizationDocument,
} from '../../organizations/infrastructure/organization.schema';
import {
  OrganizationMembership,
  OrganizationMembershipDocument,
} from '../../organizations/infrastructure/organization-membership.schema';
import { Partner, PartnerDocument } from '../../partners/infrastructure/partner.schema';
import { Project, ProjectDocument } from '../../projects/infrastructure/project.schema';
import { RbacService } from '../../rbac/application/rbac.service';
import { Team } from '../../teams/infrastructure/team.schema';
import { User, UserDocument } from '../../users/infrastructure/user.schema';
import {
  SearchWorkforceQueryDto,
  WorkforceEmployeeDto,
  WorkforceSearchResponseDto,
} from '../presentation/workforce.dto';
import { computeQueryFingerprint } from '../../../shared/pagination/keyset-pagination';
import { executeMongooseKeyset } from '../../../shared/database/mongo-keyset-pagination';

const INTERNAL_ORG_NAME = 'ALSM Corporation (Internal Operations)';
const INTERNAL_ORG_DOMAIN = 'alsm.internal';

const INTERNAL_ROLES = new Set([
  'ADMIN',
  'PLATFORM_ADMIN',
  'TEAM_LEAD',
  'STAFF',
  'CONVERSION_STAFF',
  'ENGINEER',
  'SUPPORT',
  'INTERNAL_SALES',
  'INTERNAL_SUPPORT',
  'SALES_MANAGER',
  'VP_OF_SALES',
  'SYSTEM_ADMIN',
  'Platform Administrator',
  'Platform Admin',
  'System Admin',
  'Team Lead',
  'conversion staff',
  'Conversion Staff',
  'Internal Sales',
  'Internal Support',
  'Sales Manager',
  'VP of Sales',
]);

@Injectable()
export class WorkforceService implements OnModuleInit {
  private readonly logger = new Logger(WorkforceService.name);
  private internalOrgId: Types.ObjectId | null = null;

  constructor(
    @InjectModel(OrganizationMembership.name)
    private readonly membershipModel: Model<OrganizationMembershipDocument>,
    @InjectModel(Organization.name)
    private readonly orgModel: Model<OrganizationDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Team.name)
    private readonly teamModel: Model<Team>,
    @InjectModel(Partner.name)
    private readonly partnerModel: Model<PartnerDocument>,
    @InjectModel(Project.name)
    private readonly projectModel: Model<ProjectDocument>,
    private readonly rbacService: RbacService,
    @Inject(AUDIT_REPOSITORY)
    private readonly audit: AuditRepository,
  ) {}

  async onModuleInit() {
    try {
      await this.initializeInternalOrganizationAndMigrate();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Workforce initialization failed: ${message}`);
    }
  }

  /**
   * Authoritative lookup for ALSM Internal Organization.
   */
  async getInternalOrganization(): Promise<OrganizationDocument> {
    if (this.internalOrgId) {
      const cached = await this.orgModel.findById(this.internalOrgId).exec();
      if (cached) return cached;
    }

    let internalOrg = await this.orgModel
      .findOne({
        $or: [
          { type: OrganizationType.INTERNAL },
          { domain: INTERNAL_ORG_DOMAIN },
          { name: INTERNAL_ORG_NAME },
        ],
      })
      .exec();

    if (!internalOrg) {
      this.logger.log('Creating ALSM Internal Organization...');
      const bootstrapId = new Types.ObjectId('414c534d494e5445524e414c');
      try {
        internalOrg = await this.orgModel.create({
          _id: bootstrapId,
          name: INTERNAL_ORG_NAME,
          type: OrganizationType.INTERNAL,
          domain: INTERNAL_ORG_DOMAIN,
          contactEmail: 'admin@alsm.internal',
          status: 'ACTIVE',
          engagementType: 'ALSM Enterprise Modernization Operations',
          serviceMode: 'ALSM_MANAGED',
          members: [],
        });
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
        internalOrg = await this.orgModel
          .findOne({ _id: bootstrapId, type: OrganizationType.INTERNAL })
          .exec();
        if (!internalOrg) throw error;
      }
    } else if (internalOrg.type !== OrganizationType.INTERNAL) {
      internalOrg.type = OrganizationType.INTERNAL;
      await internalOrg.save();
    }

    this.internalOrgId = internalOrg._id;
    return internalOrg;
  }

  /**
   * Initializes and backfills organization memberships without data loss.
   */
  async initializeInternalOrganizationAndMigrate() {
    const internalOrg = await this.getInternalOrganization();
    const existingCount = await this.membershipModel.countDocuments();

    this.logger.log(
      `Checking workforce migration: internalOrgId=${internalOrg.id}, existingMemberships=${existingCount}`,
    );

    const [allUsers, allPartners, allOrgs, allRoles] = await Promise.all([
      this.userModel.find().lean().exec(),
      this.partnerModel.find().lean().exec(),
      this.orgModel.find().lean().exec(),
      this.rbacService.getAllUsers().catch(() => []),
    ]);

    const userRolesMap = new Map<string, string[]>();
    for (const r of allRoles) {
      userRolesMap.set(r.id, r.roles || []);
    }

    const partnerEmails = new Set(
      allPartners
        .map((p) => p.contactEmail?.toLowerCase().trim())
        .filter(Boolean),
    );

    let createdCount = 0;

    for (const user of allUsers) {
      const uId = user._id.toString();
      const email = (user.email || '').toLowerCase().trim();
      const roles = userRolesMap.get(uId) || [];

      // Check if membership already exists for this user in any org
      const existing = await this.membershipModel.findOne({ userId: user._id }).exec();

      const hasInternalRole = roles.some((r) => INTERNAL_ROLES.has(r) || INTERNAL_ROLES.has(r.toUpperCase()));
      const hasInternalEmail =
        email.endsWith('@alsm.internal') || email.endsWith('@alsm.dev');

      if (user.isPlatformAdmin || hasInternalRole || hasInternalEmail) {
        // INTERNAL WORKFORCE
        const roleName = roles.includes('ADMIN') || user.isPlatformAdmin
          ? 'Platform Administrator'
          : roles.includes('TEAM_LEAD') || roles.includes('Team Lead')
          ? 'Team Lead'
          : roles.includes('CONVERSION_STAFF') || roles.includes('conversion staff')
          ? 'Conversion Staff'
          : roles[0] || 'Staff';

        const departmentName = roles.includes('ADMIN') || user.isPlatformAdmin
          ? 'Executive & Administration'
          : roles.includes('TEAM_LEAD') || roles.includes('Team Lead')
          ? 'Modernization Engineering'
          : 'Conversion Operations';

        if (existing) {
          if (
            existing.memberType !== WorkforceMemberType.INTERNAL_EMPLOYEE ||
            existing.organizationId.toString() !== internalOrg.id
          ) {
            existing.organizationId = internalOrg._id;
            existing.memberType = WorkforceMemberType.INTERNAL_EMPLOYEE;
            existing.role = roleName;
            existing.status = user.isActive ? MembershipStatus.ACTIVE : MembershipStatus.OFFBOARDED;
            existing.department = departmentName;
            existing.employmentStatus = user.isActive ? EmploymentStatus.ACTIVE : EmploymentStatus.OFFBOARDED;
            await existing.save();
            createdCount++;
          }
          continue;
        }

        const codeNum = (createdCount + 1).toString().padStart(4, '0');
        await this.membershipModel.create({
          userId: user._id,
          organizationId: internalOrg._id,
          memberType: WorkforceMemberType.INTERNAL_EMPLOYEE,
          role: roleName,
          status: user.isActive ? MembershipStatus.ACTIVE : MembershipStatus.OFFBOARDED,
          employeeCode: `ALSM-EMP-${codeNum}`,
          department: departmentName,
          employmentStatus: user.isActive
            ? EmploymentStatus.ACTIVE
            : EmploymentStatus.OFFBOARDED,
          joinedAt: user.createdAt || new Date(),
        });
        createdCount++;
      } else if (existing) {
        continue;
      } else if (partnerEmails.has(email) || roles.includes('Partner User')) {
        // PARTNER WORKFORCE
        const matchedPartner = allPartners.find(
          (p) => p.contactEmail?.toLowerCase().trim() === email,
        );
        const existingPartnerOrg = allOrgs.find(
          (o) =>
            o.contactEmail?.toLowerCase().trim() === email ||
            (matchedPartner && o.name === matchedPartner.name),
        );

        let partnerOrgId: Types.ObjectId;
        if (!existingPartnerOrg) {
          const createdOrg = await this.orgModel.create({
            name: matchedPartner ? matchedPartner.name : `${user.fullName || 'Partner'}'s Organization`,
            type: OrganizationType.PARTNER,
            domain: matchedPartner?.primaryDomain || 'partner.network',
            contactEmail: email,
            status: 'ACTIVE',
            serviceMode: 'ALSM_MANAGED',
            engagementType: matchedPartner?.engagementType || 'Managed Partner',
            members: [{ userId: user._id, role: 'OWNER' as unknown as any }],
          });
          partnerOrgId = createdOrg._id;
        } else {
          partnerOrgId = existingPartnerOrg._id as Types.ObjectId;
        }

        const codeNum = (createdCount + 1).toString().padStart(4, '0');
        await this.membershipModel.create({
          userId: user._id,
          organizationId: partnerOrgId,
          memberType: WorkforceMemberType.PARTNER_EMPLOYEE,
          role: 'Partner Representative',
          status: user.isActive ? MembershipStatus.ACTIVE : MembershipStatus.OFFBOARDED,
          employeeCode: `PTR-${codeNum}`,
          department: 'Partner Network Operations',
          employmentStatus: user.isActive
            ? EmploymentStatus.ACTIVE
            : EmploymentStatus.OFFBOARDED,
          joinedAt: user.createdAt || new Date(),
        });
        createdCount++;
      } else {
        // CUSTOMER MEMBER OR NEEDS REVIEW
        const customerOrg = allOrgs.find((o) =>
          o.members?.some((m) => m.userId?.toString() === uId),
        );

        if (customerOrg) {
          const codeNum = (createdCount + 1).toString().padStart(4, '0');
          await this.membershipModel.create({
            userId: user._id,
            organizationId: customerOrg._id,
            memberType: WorkforceMemberType.CUSTOMER_MEMBER,
            role: 'Client Member',
            status: user.isActive ? MembershipStatus.ACTIVE : MembershipStatus.OFFBOARDED,
            employeeCode: `CUST-${codeNum}`,
            department: 'Client Workspace',
            employmentStatus: user.isActive
              ? EmploymentStatus.ACTIVE
              : EmploymentStatus.OFFBOARDED,
            joinedAt: user.createdAt || new Date(),
          });
          createdCount++;
        } else {
          // Unclear affiliation -> Mark for review without guessing
          await this.membershipModel.create({
            userId: user._id,
            organizationId: internalOrg._id,
            memberType: WorkforceMemberType.CUSTOMER_MEMBER,
            role: 'Unassigned',
            status: MembershipStatus.NEEDS_REVIEW,
            employeeCode: `REV-${uId.slice(-4).toUpperCase()}`,
            department: 'Unassigned Review',
            employmentStatus: EmploymentStatus.ACTIVE,
            joinedAt: user.createdAt || new Date(),
            metadata: { note: 'Requires manual organization scoping confirmation' },
          });
          createdCount++;
        }
      }
    }

    this.logger.log(`Workforce migration complete. Seeded/verified ${createdCount} memberships.`);
  }

  /**
   * Search employees with strict portal and multi-tenant isolation.
   */
  async searchEmployees(
    actorUser: { userId: string; isPlatformAdmin?: boolean; organizationId?: string },
    query: SearchWorkforceQueryDto,
  ): Promise<WorkforceSearchResponseDto> {
    const internalOrg = await this.getInternalOrganization();
    const portal = query.portal || 'WEB2';


    const membershipFilter: Record<string, unknown> = {};

    // 1. Strict Tenant Boundary Enforcement
    if (portal === 'WEB2') {
      // WEB2 ADMIN: Strictly ALSM Internal Workforce
      membershipFilter.organizationId = internalOrg._id;
      membershipFilter.memberType = WorkforceMemberType.INTERNAL_EMPLOYEE;
    } else {
      // WEB3 PARTNER: Strictly the authenticated partner organization
      let targetOrgId = query.organizationId || actorUser.organizationId;
      if (!targetOrgId) {
        const actorMembership = await this.membershipModel
          .findOne({ userId: new Types.ObjectId(actorUser.userId) })
          .exec();
        targetOrgId = actorMembership?.organizationId?.toString();
      }

      if (!targetOrgId || targetOrgId === internalOrg.id) {
        throw new ForbiddenException({
          code: 'ACCESS_DENIED_PARTNER_SCOPE',
          message: 'Partner portal cannot access internal ALSM workforce',
        });
      }

      membershipFilter.organizationId = new Types.ObjectId(targetOrgId);
      membershipFilter.memberType = WorkforceMemberType.PARTNER_EMPLOYEE;
    }

    // 2. Status filter
    if (query.status && query.status !== 'ALL') {
      membershipFilter.status = query.status;
    } else if (!query.status) {
      membershipFilter.status = MembershipStatus.ACTIVE;
    }

    // 3. Member type filter override (only if compatible with portal scope)
    if (query.memberType && portal === 'WEB2' && query.memberType === WorkforceMemberType.INTERNAL_EMPLOYEE) {
      membershipFilter.memberType = WorkforceMemberType.INTERNAL_EMPLOYEE;
    }

    // 4. Autocomplete text search (name, email, code, department)
    const q = (query.q || '').trim();
    if (q) {
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, (m) => '\\' + m);
      const regex = new RegExp(escaped, 'i');

      // Search matching users first
      const matchedUsers = await this.userModel
        .find({
          $or: [{ fullName: regex }, { email: regex }],
        })
        .select('_id')
        .lean()
        .exec();

      const matchedUserIds = matchedUsers.map((u) => u._id);

      membershipFilter.$or = [
        { userId: { $in: matchedUserIds } },
        { employeeCode: regex },
        { department: regex },
        { role: regex },
      ];
    }

    const filterHash = computeQueryFingerprint({
      portal,
      organizationId: String(membershipFilter.organizationId),
      memberType: membershipFilter.memberType,
      status: membershipFilter.status,
      q,
    });

    const { docs: memberships, limit, pagination } = await executeMongooseKeyset({
      model: this.membershipModel,
      baseFilter: membershipFilter,
      sortSpecs: [
        { field: 'status', direction: 1, nullable: false },
        { field: 'createdAt', direction: -1, nullable: false },
        { field: '_id', direction: -1 },
      ],
      sortBy: 'status_createdAt',
      sortOrder: 'desc',
      cursor: query.cursor,
      limit: query.limit,
      defaultLimit: 10,
      maxLimit: 20,
      filterHash,
      populate: ['userId', 'organizationId'],
      lean: true,
    });

    // Active project workloads
    const targetUserIds = memberships.map((m) => m.userId?._id || m.userId);
    const activeProjects = await this.projectModel
      .find({
        assignedStaffId: { $in: targetUserIds },
        isExported: false,
      })
      .select('assignedStaffId')
      .lean()
      .exec();

    const workloadMap = new Map<string, number>();
    for (const p of activeProjects) {
      if (p.assignedStaffId) {
        const idStr = p.assignedStaffId.toString();
        workloadMap.set(idStr, (workloadMap.get(idStr) || 0) + 1);
      }
    }

    // Fetch roles
    const allUserRoles = await this.rbacService.getAllUsers().catch(() => []);
    const roleMap = new Map<string, string[]>();
    for (const r of allUserRoles) {
      roleMap.set(r.id, r.roles || []);
    }

    const items: WorkforceEmployeeDto[] = memberships.map((m: any) => {
      const u = m.userId || {};
      const org = m.organizationId || {};
      const uId = (u._id || m.userId).toString();
      const workload = workloadMap.get(uId) || 0;
      const roles = roleMap.get(uId) || (m.role ? [m.role] : ['Staff']);

      return {
        id: m._id.toString(),
        membershipId: m._id.toString(),
        userId: uId,
        fullName: u.fullName || u.email || 'Employee',
        email: u.email || '',
        employeeCode: m.employeeCode || `EMP-${uId.slice(-6).toUpperCase()}`,
        department: m.department || 'Operations',
        teamId: m.teamId?.toString(),
        teamName: m.teamName || 'Conversion Operations',
        role: m.role || roles[0] || 'Staff',
        memberType: m.memberType,
        status: m.status,
        employmentStatus: m.employmentStatus,
        organizationId: (org._id || m.organizationId).toString(),
        organizationName: org.name || 'ALSM Internal',
        activeWorkload: workload,
        maxCapacity: 5,
        roles,
      };
    });

    return {
      items,
      limit,
      pagination,
    };
  }

  /**
   * Helper to retrieve all active ALSM internal employees for internal services.
   */
  async getInternalEmployees(): Promise<WorkforceEmployeeDto[]> {
    const res = await this.searchEmployees(
      { userId: '000000000000000000000000', isPlatformAdmin: true },
      { portal: 'WEB2', status: MembershipStatus.ACTIVE, limit: 100 },
    );
    return res.items;
  }

  /**
   * Validates that a user is an active ALSM internal employee.
   */
  async validateInternalEmployee(userId: string): Promise<OrganizationMembershipDocument> {
    const internalOrg = await this.getInternalOrganization();
    const membership = await this.membershipModel
      .findOne({
        userId: new Types.ObjectId(userId),
        organizationId: internalOrg._id,
        memberType: WorkforceMemberType.INTERNAL_EMPLOYEE,
        status: MembershipStatus.ACTIVE,
      })
      .exec();

    if (!membership) {
      throw new BadRequestException({
        code: 'NOT_INTERNAL_EMPLOYEE',
        message: 'Selected user is not an active ALSM internal employee',
      });
    }

    return membership;
  }

  /**
   * Offboards an internal employee from ALSM without destroying partner or other valid memberships.
   */
  async offboardInternalEmployee(
    actorUserId: string,
    targetUserId: string,
    reason?: string,
  ): Promise<{ internalMembershipOffboarded: boolean; globalUserDeactivated: boolean }> {
    const internalOrg = await this.getInternalOrganization();
    const membership = await this.membershipModel
      .findOne({
        userId: new Types.ObjectId(targetUserId),
        organizationId: internalOrg._id,
        memberType: WorkforceMemberType.INTERNAL_EMPLOYEE,
      })
      .exec();

    if (membership) {
      membership.status = MembershipStatus.OFFBOARDED;
      membership.employmentStatus = EmploymentStatus.OFFBOARDED;
      membership.endedAt = new Date();
      membership.metadata = {
        ...(membership.metadata || {}),
        offboardedBy: actorUserId,
        offboardReason: reason || 'Staff offboarding executed',
        offboardedAt: new Date().toISOString(),
      };
      await membership.save();
    }

    // Check if the user has other active memberships in any other organization (e.g. Partner, Client)
    const otherActiveMemberships = await this.membershipModel
      .countDocuments({
        userId: new Types.ObjectId(targetUserId),
        organizationId: { $ne: internalOrg._id },
        status: MembershipStatus.ACTIVE,
      })
      .exec();

    let globalUserDeactivated = false;
    const targetUser = await this.userModel.findById(new Types.ObjectId(targetUserId)).exec();

    if (targetUser) {
      if (otherActiveMemberships > 0) {
        // User still possesses active memberships in another portal -> DO NOT LOCK globally
        this.logger.log(
          `User ${targetUser.email} has ${otherActiveMemberships} other active memberships. Preserving global user account.`,
        );
      } else {
        // No other memberships -> Deactivate global account
        targetUser.isActive = false;
        targetUser.isLocked = true;
        targetUser.lockReason = reason || 'Internal employee offboarded';
        targetUser.lockedAt = new Date();
        targetUser.lockedBy = actorUserId;
        await targetUser.save();
        globalUserDeactivated = true;
      }
    }

    await this.audit.append({
      actorUserId,
      action: 'INTERNAL_WORKFORCE_OFFBOARDED',
      resourceType: 'WORKFORCE_MEMBERSHIP',
      resourceId: membership?.id || targetUserId,
      metadata: {
        targetUserId,
        reason: reason || 'Offboarding completed',
        otherActiveMembershipsCount: otherActiveMemberships.toString(),
        globalUserDeactivated: globalUserDeactivated ? 'true' : 'false',
      },
    });

    return {
      internalMembershipOffboarded: true,
      globalUserDeactivated,
    };
  }
}
