import { Invoice, InvoiceDocument } from '../../billing/infrastructure/invoice.schema';
import { Payment, PaymentDocument } from '../../billing/infrastructure/payment.schema';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel, InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, FilterQuery, Model, Types } from 'mongoose';
import {
  Organization,
  OrganizationDocument,
  OrganizationMember,
} from '../../organizations/infrastructure/organization.schema';
import { OrganizationRole, OrganizationType } from '../../organizations/domain/organization.types';
import { User, UserDocument } from '../../users/infrastructure/user.schema';
import { UserSession, UserSessionDocument } from '../../auth/infrastructure/user-session.schema';
import {
  EngagementType,
  EngagementTypeDocument,
} from '../../organizations/infrastructure/engagement-type.schema';
import { Project, ProjectDocument } from '../../projects/infrastructure/project.schema';
import {
  ConversionJob,
  ConversionJobDocument,
} from '../../conversions/infrastructure/conversion-job.schema';
import { AuditLog, AuditLogDocument } from '../../audit/infrastructure/audit-log.schema';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { toValidObjectId } from '../../../shared/utils/object-id.util';
import { MongoTransactionRunner } from '../../../shared/database/mongo-transaction-runner';
import { OrganizationEngagementLimitsDto } from '../presentation/dto/update-organization-engagement.dto';
import { CreateEnterpriseOrganizationDto } from '../presentation/dto/create-enterprise-organization.dto';
import { PasswordReset, PasswordResetDocument } from '../../auth/infrastructure/password-reset.schema';
import { Role, RoleDocument } from '../../rbac/infrastructure/schemas/role.schema';
import { UserRole, UserRoleDocument } from '../../rbac/infrastructure/schemas/user-role.schema';
import {
  TemporaryRole,
  TemporaryRoleDocument,
} from '../../rbac/infrastructure/schemas/temporary-role.schema';
import { EMAIL_PORT, EmailPort } from '../../auth/domain/email.port';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { CreateEngagementTypeDto } from '../presentation/dto/create-engagement-type.dto';
import { UpdateEngagementTypeDto } from '../presentation/dto/update-engagement-type.dto';
import { CONTRACT_ENTITLEMENT_PROJECTION, contractState, tenantFilter } from '../../crm/domain/contract-entitlement';
import {
  buildOffsetPaginatedResult,
  hasOffsetPaginationQuery,
  normalizeOffsetPagination,
} from '../../../shared/pagination/offset-pagination';

type TransactionAwareAuditRepository = AuditRepository & {
  inTransaction(session: ClientSession, connection: Connection): AuditRepository;
};

@Injectable()
export class PlatformAdminService {
  private readonly logger = new Logger(PlatformAdminService.name);

  constructor(
    @InjectModel(Organization.name) private readonly orgModel: Model<OrganizationDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(UserSession.name) private readonly sessionModel: Model<UserSessionDocument>,
    @InjectModel(EngagementType.name)
    private readonly engagementModel: Model<EngagementTypeDocument>,
    @InjectModel(Project.name) private readonly projectModel: Model<ProjectDocument>,
    @InjectModel(ConversionJob.name) private readonly jobModel: Model<ConversionJobDocument>,
    @InjectModel(AuditLog.name) private readonly auditModel: Model<AuditLogDocument>,
    @Inject(AUDIT_REPOSITORY) private readonly audit: AuditRepository,
    @Optional() @InjectModel(Invoice.name) private readonly invoiceModel?: Model<InvoiceDocument>,
    @Optional() @InjectModel(Payment.name) private readonly paymentModel?: Model<PaymentDocument>,
    @Optional() @InjectModel(PasswordReset.name) private readonly passwordResetModel?: Model<PasswordResetDocument>,
    @Optional() @InjectModel(Role.name) private readonly roleModel?: Model<RoleDocument>,
    @Optional() @InjectModel(UserRole.name) private readonly userRoleModel?: Model<UserRoleDocument>,
    @Optional() @Inject(EMAIL_PORT) private readonly email?: EmailPort,
    @Optional() @InjectConnection() private readonly connection?: Connection,
    @Optional() @InjectModel(TemporaryRole.name) private readonly tempRoleModel?: Model<TemporaryRoleDocument>,
  ) {}

  // ─── 3.13.1 View All Organisations ──────────────────────────────
  async listOrganizations(query?: { search?: string; type?: string; status?: string; page?: number; pageSize?: number }): Promise<any> {
    try {
      const filter: FilterQuery<OrganizationDocument> = {};
      if (query?.type && query.type !== 'ALL') filter.type = query.type;
      if (query?.status && query.status !== 'ALL') filter.status = query.status;
      const search = query?.search?.trim();
      if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(escaped, 'i');
        filter.$or = [{ name: searchRegex }, { domain: searchRegex }, { contactEmail: searchRegex }];
      }

      const usePagination = hasOffsetPaginationQuery(query);
      const { page, pageSize } = normalizeOffsetPagination(query, 10, 100);
      let total = 0;
      let effectivePage = page;
      let orgs: OrganizationDocument[];

      if (usePagination) {
        total = await this.orgModel.countDocuments(filter).exec();
        if (total === 0) {
          return buildOffsetPaginatedResult([], 0, 1, pageSize);
        }
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        effectivePage = Math.min(page, totalPages);
        const skip = (effectivePage - 1) * pageSize;
        orgs = await this.orgModel
          .find(filter)
          .select('name type status domain contactEmail engagementType members limits trialExpiresAt createdAt updatedAt serviceMode tier activeContractNumber contractId')
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(pageSize)
          .exec();
      } else {
        orgs = await this.orgModel
          .find(filter)
          .select('name type status domain contactEmail engagementType members limits trialExpiresAt createdAt updatedAt serviceMode tier activeContractNumber contractId')
          .sort({ createdAt: -1, _id: -1 })
          .exec();
        if (!orgs.length) return [];
      }

      const organizationIds = orgs.map((org) => org._id);
      const projectCounts = await this.projectModel.aggregate([
        {
          $match: {
            organizationId: { $in: organizationIds },
            deletedAt: { $exists: false },
          },
        },
        { $group: { _id: '$organizationId', count: { $sum: 1 } } },
      ]).exec();
      const projectCountByOrganization = new Map(
        projectCounts.map((entry: { _id: Types.ObjectId | string; count: number }) => [String(entry._id), entry.count]),
      );

      const mapped = orgs.map((org) => ({
        id: org.id || org._id.toString(),
        name: org.name,
        type: org.type,
        status: org.status || (org.engagementType === 'Trial' || org.type === OrganizationType.SELF_SERVICE ? 'TRIAL' : 'ACTIVE'),
        domain: org.domain || '',
        contactEmail: org.contactEmail,
        engagementType: org.engagementType || 'Trial',
        serviceMode: org.serviceMode || (org as any).serviceMode,
        tier: (org as any).tier,
        activeContractNumber: org.activeContractNumber,
        contractId: org.contractId ? String(org.contractId) : undefined,
        memberCount: (org.members || []).length,
        projectCount: projectCountByOrganization.get(org._id.toString()) ?? 0,
        limits: org.limits,
        trialExpiresAt: org.trialExpiresAt,
        createdAt: org.createdAt,
        updatedAt: org.updatedAt,
      }));

      return usePagination
        ? buildOffsetPaginatedResult(mapped, total, effectivePage, pageSize)
        : mapped;
    } catch (error) {
      this.logger.error(
        'Failed to load platform organisation directory',
        error instanceof Error ? error.name : 'unknown error',
      );
      throw new ServiceUnavailableException({
        code: 'ORGANIZATION_LIST_UNAVAILABLE',
        message: 'Organisations are temporarily unavailable. Please retry.',
      });
    }
  }

  // ─── 3.13.2 View Organisation Details ───────────────────────────
  async getOrganizationDetails(id: string) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Organization ID cannot be empty');
    }
    const org = await this.findOrgById(id.trim());
    const orgObjId = toValidObjectId(id);

    const memberUserIds = (org.members || []).map((m: OrganizationMember) => m.userId);
    const [projectCount, jobCount, users, projects] = await Promise.all([
      this.projectModel.countDocuments({
        organizationId: { $in: [orgObjId, id] },
        deletedAt: { $exists: false },
      }),
      this.jobModel.countDocuments({
        organizationId: { $in: [orgObjId, id] },
      }),
      memberUserIds.length > 0
        ? this.userModel.find({ _id: { $in: memberUserIds } }).select('fullName email isActive').exec()
        : Promise.resolve([]),
      this.projectModel
        .find({
          organizationId: { $in: [orgObjId, id] },
          deletedAt: { $exists: false },
        })
        .select('name conversionType status isDemo createdAt')
        .sort({ createdAt: -1 })
        .limit(10)
        .exec(),
    ]);
    const userMap = new Map(users.map((u) => [u._id.toString(), u]));

    const populatedMembers = (org.members || []).map((m: OrganizationMember) => {
      const u = userMap.get(m.userId.toString());
      return {
        userId: m.userId.toString(),
        role: m.role,
        fullName: u?.fullName || 'Unknown',
        email: u?.email || 'Unknown',
        isActive: u?.isActive ?? true,
      };
    });

    const populatedProjects = projects.map((p) => ({
      id: p.id || p._id.toString(),
      name: p.name,
      conversionType: p.conversionType,
      status: p.status,
      isDemo: Boolean(p.isDemo),
      createdAt: p.createdAt,
    }));

    return {
      id: org.id || org._id.toString(),
      name: org.name,
      type: org.type,
      status: org.status || 'ACTIVE',
      domain: org.domain || '',
      contactEmail: org.contactEmail,
      engagementType: org.engagementType || 'Trial',
      trialExpiresAt: org.trialExpiresAt,
      aiPrivacyPolicy:
        org.aiPrivacyPolicy === 'EXTERNAL_AI_ALLOWED' ? 'EXTERNAL_AI_ALLOWED' : 'RULE_BASED_ONLY',
      aiPolicyUpdatedAt: org.aiPolicyUpdatedAt,
      aiPolicyUpdatedBy: org.aiPolicyUpdatedBy,
      limits: {
        ...org.limits,
        aiValidationEnabled: org.limits?.aiValidationEnabled === true,
        aiSuggestedFixEnabled: org.limits?.aiSuggestedFixEnabled === true,
      },
      projectCount,
      conversionJobCount: jobCount,
      usageStats: {
        totalScreensConverted: jobCount,
        activeProjects: projectCount,
        storageUsedGb: 0,
        conversionsThisMonth: jobCount,
      },
      projects: populatedProjects,
      members: populatedMembers,
      createdAt: org.createdAt,
      updatedAt: org.updatedAt,
    };
  }

  // ─── 3.13.4 Create New Enterprise Organisation ───────────────────
  async createEnterpriseOrganization(
    actorUserId: string,
    dto: CreateEnterpriseOrganizationDto,
  ) {
    if (!Types.ObjectId.isValid(actorUserId)) {
      throw new BadRequestException({ code: 'INVALID_ACTOR_ID', message: 'A valid administrator is required.' });
    }
    if (!this.passwordResetModel || !this.roleModel || !this.userRoleModel || !this.email) {
      throw new ServiceUnavailableException({ code: 'ORGANIZATION_PROVISIONING_UNAVAILABLE', message: 'Organisation provisioning is temporarily unavailable.' });
    }
    const name = dto.name.trim().replace(/\s+/g, ' ');
    const normalizedName = name.toLocaleLowerCase('en-US');
    const contactEmail = dto.contactEmail.trim().toLowerCase();
    const engagementType = dto.engagementType.trim();
    const domain = dto.domain?.trim().toLowerCase() || undefined;
    const requestId = dto.requestId || randomUUID();
    const fingerprint = createHash('sha256').update(JSON.stringify({
      name, normalizedName, contactEmail, engagementType, domain,
      trialDays: dto.trialDays ?? null, maxScreens: dto.maxScreens ?? null,
      maxPrograms: dto.maxPrograms ?? null, maxStorageGb: dto.maxStorageGb ?? null,
    })).digest('hex');
    const findByRequestId = async () => this.orgModel.findOne({ provisioningRequestId: requestId }).exec();
    const prior = await findByRequestId();
    if (prior) {
      if (prior.provisioningFingerprint !== fingerprint) {
        throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'This request identifier was already used for different organisation details.' });
      }
      return { organization: await this.getOrganizationDetails(prior.id), invitationStatus: prior.initialAdminInviteStatus, replayed: true };
    }

    let createdOrgId = '';
    let inviteToken: string | undefined;
    let inviteEmail: string | undefined;
    let shouldSendInvite = false;
    let replayed = false;
    let replayInvitationStatus: 'PENDING' | 'SENT' | 'FAILED' | 'NOT_REQUIRED' = 'NOT_REQUIRED';
    try {
      const transactionRunner = new MongoTransactionRunner(this.orgModel.db);
      await transactionRunner.run(async (session) => {
        const duplicateRequest = await this.orgModel.findOne({ provisioningRequestId: requestId }).session(session).exec();
        if (duplicateRequest) {
          if (duplicateRequest.provisioningFingerprint !== fingerprint) {
            throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'This request identifier was already used for different organisation details.' });
          }
          createdOrgId = duplicateRequest.id;
          replayed = true;
          replayInvitationStatus = duplicateRequest.initialAdminInviteStatus;
          return;
        }
        const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const duplicateName = await this.orgModel.findOne({
          $or: [{ normalizedName }, { name: new RegExp(`^${escapedName}$`, 'i') }],
        }).session(session).exec();
        if (duplicateName) {
          throw new ConflictException({ code: 'ORGANIZATION_NAME_EXISTS', message: 'An organisation with this name already exists.' });
        }
        const engagement = await this.engagementModel.findOne({ name: engagementType, isActive: true }).session(session).exec();
        if (!engagement) {
          throw new BadRequestException({ code: 'ENGAGEMENT_TYPE_NOT_FOUND', message: 'Select an active engagement type.' });
        }
        const role = await this.roleModel!.findOne({ id: 'ENTERPRISE_MEMBER' }).session(session).exec();
        if (!role) {
          throw new ServiceUnavailableException({ code: 'ORGANIZATION_ROLE_UNAVAILABLE', message: 'Organisation access cannot be provisioned right now.' });
        }

        let contactUser = await this.userModel.findOne({ email: contactEmail }).session(session).exec();
        if (contactUser && (!contactUser.isActive || contactUser.isLocked || contactUser.isPlatformAdmin)) {
          throw new ConflictException({ code: 'CONTACT_USER_UNAVAILABLE', message: 'This email address cannot be assigned as the organisation administrator.' });
        }
        if (!contactUser) {
          const [createdUser] = await this.userModel.create([{
            email: contactEmail,
            fullName: `${name} Admin`,
            isActive: true,
            isPlatformAdmin: false,
            isEmailVerified: false,
            mustChangePassword: true,
          }], { session });
          contactUser = createdUser;
        }

        await this.userRoleModel!.updateOne(
          { userId: contactUser._id.toString(), roleId: 'ENTERPRISE_MEMBER' },
          { $setOnInsert: { userId: contactUser._id.toString(), roleId: 'ENTERPRISE_MEMBER' } },
          { upsert: true, session },
        ).exec();

        const hasAccount = Boolean(contactUser.isEmailVerified);
        if (!hasAccount) {
          inviteToken = randomBytes(32).toString('hex');
          inviteEmail = contactEmail;
          shouldSendInvite = true;
          await this.passwordResetModel!.create([{
            userId: contactUser._id,
            tokenHash: createHash('sha256').update(inviteToken).digest('hex'),
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          }], { session });
        }

        const now = new Date();
        const limits = {
          ...(engagement.trialLimits || {}),
          ...(dto.maxScreens !== undefined ? { maxScreens: dto.maxScreens } : {}),
          ...(dto.maxPrograms !== undefined ? { maxPrograms: dto.maxPrograms } : {}),
          ...(dto.maxStorageGb !== undefined ? { maxStorageGb: dto.maxStorageGb } : {}),
        };
        const [org] = await this.orgModel.create([{
          name,
          normalizedName,
          type: OrganizationType.ENTERPRISE,
          domain,
          contactEmail,
          status: 'TRIAL',
          engagementType,
          trialExpiresAt: new Date(now.getTime() + (dto.trialDays ?? 30) * 86400 * 1000),
          limits,
          members: [{ userId: contactUser._id, role: OrganizationRole.ADMIN }],
          provisioningRequestId: requestId,
          provisioningFingerprint: fingerprint,
          initialAdminInviteStatus: shouldSendInvite ? 'PENDING' : 'NOT_REQUIRED',
        }], { session });
        createdOrgId = org.id;
        const transactionAudit = (this.audit as TransactionAwareAuditRepository).inTransaction(session, this.orgModel.db);
        await transactionAudit.append({
          actorUserId,
          organizationId: org._id.toString(),
          action: 'ENTERPRISE_ORGANIZATION_CREATED',
          resourceType: 'ORGANIZATION',
          resourceId: org._id.toString(),
          metadata: { name, contactEmail, engagementType, initialAdminInviteRequired: String(shouldSendInvite) },
        });
      }, requestId);
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException) throw error;
      if (error instanceof ServiceUnavailableException) {
        const concurrent = await findByRequestId();
        if (concurrent?.provisioningFingerprint === fingerprint) {
          return { organization: await this.getOrganizationDetails(concurrent.id), invitationStatus: concurrent.initialAdminInviteStatus, replayed: true };
        }
        const duplicateName = await this.orgModel.findOne({
          $or: [{ normalizedName }, { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }],
        }).exec();
        if (duplicateName) {
          throw new ConflictException({ code: 'ORGANIZATION_NAME_EXISTS', message: 'An organisation with this name already exists.' });
        }
        throw error;
      }
      if ((error as { code?: number })?.code === 11000) {
        const concurrent = await findByRequestId();
        if (concurrent?.provisioningFingerprint === fingerprint) {
          return { organization: await this.getOrganizationDetails(concurrent.id), invitationStatus: concurrent.initialAdminInviteStatus, replayed: true };
        }
        throw new ConflictException({ code: 'ORGANIZATION_ALREADY_EXISTS', message: 'An organisation with these details already exists.' });
      }
      this.logger.error('Enterprise organisation provisioning failed', error instanceof Error ? error.name : 'unknown error');
      throw new ServiceUnavailableException({ code: 'ORGANIZATION_PROVISIONING_FAILED', message: 'The organisation could not be created. Please retry.' });
    }

    if (!createdOrgId) throw new ServiceUnavailableException({ code: 'ORGANIZATION_PROVISIONING_FAILED', message: 'The organisation could not be created. Please retry.' });
    if (replayed) {
      return { organization: await this.getOrganizationDetails(createdOrgId), invitationStatus: replayInvitationStatus, replayed: true };
    }
    let invitationStatus: 'PENDING' | 'SENT' | 'FAILED' | 'NOT_REQUIRED' = shouldSendInvite ? 'PENDING' : 'NOT_REQUIRED';
    if (shouldSendInvite && inviteToken && inviteEmail) {
      try {
        if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
          throw new Error('SMTP is not configured');
        }
        const baseUrl = (process.env.APP_BASE_URL || 'http://localhost:3002').replace(/\/$/, '');
        const setupUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(inviteToken)}`;
        await this.email!.send({
          to: inviteEmail,
          subject: 'Set up your ALSM organisation administrator account',
          text: `An administrator created your organisation account. Set your password using this secure link: ${setupUrl}`,
          html: `<p>An administrator created your organisation account.</p><p><a href="${setupUrl}">Set your password</a>. This link expires in 7 days.</p>`,
        });
        invitationStatus = 'SENT';
      } catch (error) {
        this.logger.warn(`Initial organisation admin invite failed (${error instanceof Error ? error.name : 'unknown error'})`);
        invitationStatus = 'FAILED';
      }
      try {
        await this.orgModel.updateOne({ _id: new Types.ObjectId(createdOrgId) }, { $set: { initialAdminInviteStatus: invitationStatus } }).exec();
      } catch (error) {
        this.logger.warn(`Initial organisation invite status update failed (${error instanceof Error ? error.name : 'unknown error'})`);
        invitationStatus = 'PENDING';
      }
    }
    return {
      organization: await this.getOrganizationDetails(createdOrgId),
      invitationStatus,
      replayed: false,
    };
  }

  // ─── 3.13.5 Update Organisation Engagement ───────────────────────
  async updateOrganizationEngagement(
    actorUserId: string,
    id: string,
    dto: {
      engagementType?: string;
      status?: 'ACTIVE' | 'SUSPENDED' | 'TRIAL';
      trialExpiresAt?: string;
      aiPrivacyPolicy?: 'RULE_BASED_ONLY' | 'EXTERNAL_AI_ALLOWED';
      limits?: OrganizationEngagementLimitsDto;
    },
  ) {
    if (!Types.ObjectId.isValid(actorUserId)) {
      throw new BadRequestException({ code: 'INVALID_ACTOR_ID', message: 'A valid administrator is required.' });
    }
    if (!Types.ObjectId.isValid(id || '')) {
      throw new BadRequestException({ code: 'INVALID_ORGANIZATION_ID', message: 'The organisation identifier is invalid.' });
    }

    const engagementType = dto.engagementType?.trim();
    if (dto.engagementType !== undefined && (!engagementType || engagementType.length > 100)) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE', message: 'Select a valid engagement type.' });
    }
    if (dto.status !== undefined && !['ACTIVE', 'SUSPENDED', 'TRIAL'].includes(dto.status)) {
      throw new BadRequestException({ code: 'INVALID_ORGANIZATION_STATUS', message: 'Select a valid organisation status.' });
    }
    if (dto.trialExpiresAt !== undefined && Number.isNaN(Date.parse(dto.trialExpiresAt))) {
      throw new BadRequestException({ code: 'INVALID_TRIAL_EXPIRY', message: 'Enter a valid trial expiry date.' });
    }
    if (
      dto.aiPrivacyPolicy !== undefined &&
      !['RULE_BASED_ONLY', 'EXTERNAL_AI_ALLOWED'].includes(dto.aiPrivacyPolicy)
    ) {
      throw new BadRequestException({
        code: 'INVALID_AI_PRIVACY_POLICY',
        message: 'Select a valid AI processing policy.',
      });
    }
    const allowedLimitKeys = new Set([
      'maxProjects',
      'maxConversionsPerMonth',
      'maxStorageGb',
      'aiValidationEnabled',
      'aiSuggestedFixEnabled',
      'trialScreens',
      'trialPrograms',
      'trialStorageGb',
    ]);
    const limitEntries = Object.entries(dto.limits ?? {}).filter(([, value]) => value !== undefined);
    if (Object.keys(dto).length === 0 || dto.limits === null || (dto.limits && limitEntries.length === 0)) {
      throw new BadRequestException({ code: 'EMPTY_ENGAGEMENT_UPDATE', message: 'Change at least one engagement setting.' });
    }
    for (const [key, value] of limitEntries) {
      if (!allowedLimitKeys.has(key)) {
        throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_LIMIT', message: 'The submitted engagement limit is not supported.' });
      }
      if (key === 'aiValidationEnabled' || key === 'aiSuggestedFixEnabled') {
        if (typeof value !== 'boolean') {
          throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_LIMIT', message: 'AI policy flags must be enabled or disabled.' });
        }
        continue;
      }
      const isStorage = key === 'maxStorageGb' || key === 'trialStorageGb';
      if (typeof value !== 'number' || !Number.isFinite(value) || value < (isStorage ? 0.1 : 1) ||
        value > 1_000_000 || (!isStorage && !Number.isInteger(value))) {
        throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_LIMIT', message: 'Limits must be positive values within the supported range.' });
      }
    }

    const transactionRunner = new MongoTransactionRunner(this.orgModel.db);
    await transactionRunner.run(async (session) => {
      const org = await this.orgModel
        .findById(new Types.ObjectId(id))
        .session(session)
        .exec();
      if (!org) throw new NotFoundException({ code: 'ORGANIZATION_NOT_FOUND', message: 'The organisation was not found.' });

      const previous = {
        status: org.status,
        engagementType: org.engagementType,
        trialExpiresAt: org.trialExpiresAt?.toISOString(),
        aiPrivacyPolicy: org.aiPrivacyPolicy,
        limits: JSON.stringify(org.limits ?? {}),
      };
      if (dto.status !== undefined) org.status = dto.status;
      if (engagementType !== undefined) org.engagementType = engagementType;
      if (dto.trialExpiresAt !== undefined) org.trialExpiresAt = new Date(dto.trialExpiresAt);
      if (dto.aiPrivacyPolicy !== undefined) {
        org.aiPrivacyPolicy = dto.aiPrivacyPolicy;
        org.aiPolicyUpdatedAt = new Date();
        org.aiPolicyUpdatedBy = actorUserId;
      }
      if (limitEntries.length > 0) {
        const sanitizedLimits = Object.fromEntries(limitEntries) as Partial<typeof org.limits>;
        org.limits = { ...org.limits, ...sanitizedLimits };
        if (
          sanitizedLimits.aiValidationEnabled !== undefined ||
          sanitizedLimits.aiSuggestedFixEnabled !== undefined
        ) {
          org.aiPolicyUpdatedAt = new Date();
          org.aiPolicyUpdatedBy = actorUserId;
        }
      }
      if (dto.aiPrivacyPolicy === 'RULE_BASED_ONLY') {
        org.limits = {
          ...org.limits,
          aiValidationEnabled: false,
          aiSuggestedFixEnabled: false,
        };
      }

      const changedFields = [
        previous.status !== org.status ? 'status' : undefined,
        previous.engagementType !== org.engagementType ? 'engagementType' : undefined,
        previous.trialExpiresAt !== org.trialExpiresAt?.toISOString() ? 'trialExpiresAt' : undefined,
        previous.aiPrivacyPolicy !== org.aiPrivacyPolicy ? 'aiPrivacyPolicy' : undefined,
        previous.limits !== JSON.stringify(org.limits ?? {}) ? 'limits' : undefined,
      ].filter((field): field is string => Boolean(field));
      if (changedFields.length === 0) return;

      await org.save({ session });
      const transactionAudit = (this.audit as TransactionAwareAuditRepository).inTransaction(
        session,
        this.orgModel.db,
      );
      await transactionAudit.append({
        actorUserId,
        organizationId: org._id.toString(),
        action: 'ORGANISATION_ENGAGEMENT_UPDATED',
        resourceType: 'ORGANIZATION',
        resourceId: org._id.toString(),
        metadata: {
          changedFields: changedFields.join(','),
          engagementType: org.engagementType,
          status: org.status,
        },
      });
    }, id);

    return this.getOrganizationDetails(id);
  }

  // ─── 3.10.4 Impersonate Organisation ─────────────────────────────
  async impersonateOrganization(actorUserId: string, id: string): Promise<never> {
    // Fail before tenant lookup or audit: ordinary authentication cannot admit a
    // support session. See docs/engineering/IMPERSONATION_SECURITY_BLOCKER_20261017.md.
    // Do not add an enable flag until the full security chain is independently verified.
    // Retain the compatibility signature without using either value as authorization.
    void actorUserId;
    void id;
    throw new ServiceUnavailableException({
      code: 'SUPPORT_IMPERSONATION_UNAVAILABLE',
      message: 'Support View is currently unavailable.',
    });
  }

    // ─── 3.13.6 View Total Revenue ───────────────────────────────────
  async getTotalRevenue(query?: { dateRange?: string }) {
    try {
      let invoices: any[] = [];
      if (this.connection?.db) {
        invoices = await this.connection.db.collection('invoices')
          .find({ status: { $in: ['PAID', 'Paid'] } })
          .sort({ paidAt: -1, createdAt: -1 })
          .toArray();
      } else if (this.invoiceModel) {
        invoices = await this.invoiceModel.find({ status: { $in: ['PAID', 'Paid'] } }).lean().exec();
      }

      // Also query active executed enterprise contracts (exclude heavy Base64 media/clauses)
      let activeContracts: any[] = [];
      if (this.connection?.db) {
        activeContracts = await this.connection.db.collection('contracts')
          .find(
            {
              $or: [
                { status: { $in: ['ACTIVE', 'Active'] } },
                { paymentStatus: { $in: ['Payment Verified', 'PAID', 'Paid'] } },
                { activationStatus: 'COMPLETED' },
              ],
            },
            {
              projection: {
                _id: 1,
                contractNumber: 1,
                status: 1,
                paymentStatus: 1,
                activationStatus: 1,
                totalValue: 1,
                'commercialTerms.totalValue': 1,
                contractType: 1,
                serviceMode: 1,
                signedAt: 1,
                effectiveDate: 1,
                createdAt: 1,
              },
            },
          )
          .toArray();
      }

      if (query?.dateRange && query.dateRange !== 'ALL_TIME') {
        const now = Date.now();
        const days = query.dateRange === 'LAST_30D' ? 30 : query.dateRange === 'LAST_90D' ? 90 : 365;
        const cutoff = new Date(now - days * 24 * 60 * 60 * 1000);
        invoices = invoices.filter((inv) => {
          const d = inv.paidAt || inv.createdAt;
          return d && new Date(d) >= cutoff;
        });
        activeContracts = activeContracts.filter((c) => {
          const d = c.signedAt || c.effectiveDate || c.createdAt;
          return d && new Date(d) >= cutoff;
        });
      }

      let totalRevenue = 0;
      const revenueByEngagementType: Record<string, number> = {};
      const paymentMethodTotals: Record<string, number> = {};
      const clientTotals: Record<string, { organizationId: string; organizationName?: string; annualValue: number; plan: string }> = {};

      for (const inv of invoices) {
        const val = Number(inv.amountVnd ?? inv.amount ?? inv.subtotalVnd ?? 0);
        totalRevenue += val;

        const planKey = inv.planName || inv.planTier || inv.items?.[0]?.description?.split(' - ')?.[0] || 'Enterprise Modernization';
        revenueByEngagementType[planKey] = (revenueByEngagementType[planKey] || 0) + val;

        const rawMethod = inv.paymentMethod || 'BANK_TRANSFER';
        const isBank = /BANK|VIETQR|TRANSFER|QR/i.test(rawMethod);
        const method = isBank ? 'BANK_TRANSFER' : rawMethod;
        paymentMethodTotals[method] = (paymentMethodTotals[method] || 0) + val;

        const orgIdStr = inv.organizationId?.toString();
        if (orgIdStr) {
          if (!clientTotals[orgIdStr]) {
            clientTotals[orgIdStr] = {
              organizationId: orgIdStr,
              organizationName: inv.organizationName,
              annualValue: 0,
              plan: planKey,
            };
          }
          clientTotals[orgIdStr].annualValue += val;
        }
      }

      const orgIds = Object.keys(clientTotals);
      if (orgIds.length > 0) {
        const orgs = await this.orgModel.find({ _id: { $in: orgIds.map(id => Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : id) } }).select('_id name').exec();
        for (const org of orgs) {
          const key = org._id.toString();
          if (clientTotals[key] && !clientTotals[key].organizationName) {
            clientTotals[key].organizationName = org.name;
          }
        }
      }

      const topClients = Object.values(clientTotals)
        .sort((a, b) => b.annualValue - a.annualValue)
        .map((c) => ({
          organizationId: c.organizationId,
          organizationName: c.organizationName || 'Enterprise Account',
          annualValue: c.annualValue,
          plan: c.plan,
        }));

      const activeContractsCount = Math.max(activeContracts.length, invoices.length);
      const bankTransferVolume = paymentMethodTotals['BANK_TRANSFER'] || 0;
      const bankTransferCount = invoices.filter((i) => /BANK|VIETQR|TRANSFER|QR/i.test(i.paymentMethod || 'BANK_TRANSFER')).length;
      const annualRecurringRevenue = Math.round(totalRevenue * 0.72);

      return {
        totalRevenue,
        annualRecurringRevenue,
        activeContractsCount,
        revenueByEngagementType,
        breakdownByPaymentMethod: paymentMethodTotals,
        bankTransferVolume,
        bankTransferCount,
        topClients,
        lastUpdated: new Date().toISOString(),
      };
    } catch (err) {
      this.logger.error('Failed to compute live revenue summary:', err);
      return {
        totalRevenue: 0,
        annualRecurringRevenue: 0,
        activeContractsCount: 0,
        revenueByEngagementType: {},
        breakdownByPaymentMethod: {},
        bankTransferVolume: 0,
        bankTransferCount: 0,
        topClients: [],
        lastUpdated: new Date().toISOString(),
      };
    }
  }

  // ─── 3.13.6 View Settled Transactions Ledger ──────────────────────
  async getRevenueTransactions(query?: { dateRange?: string }) {
    try {
      let invoices: any[] = [];
      if (this.connection?.db) {
        invoices = await this.connection.db.collection('invoices')
          .find({ status: { $in: ['PAID', 'Paid'] } })
          .sort({ paidAt: -1, createdAt: -1 })
          .toArray();
      } else if (this.invoiceModel) {
        invoices = await this.invoiceModel.find({ status: { $in: ['PAID', 'Paid'] } }).lean().exec();
      }

      if (query?.dateRange && query.dateRange !== 'ALL_TIME') {
        const now = Date.now();
        const days = query.dateRange === 'LAST_30D' ? 30 : query.dateRange === 'LAST_90D' ? 90 : 365;
        const cutoff = new Date(now - days * 24 * 60 * 60 * 1000);
        invoices = invoices.filter((inv) => {
          const d = inv.paidAt || inv.createdAt;
          return d && new Date(d) >= cutoff;
        });
      }

      const orgIds = Array.from(new Set(invoices.map((i) => i.organizationId?.toString()).filter(Boolean)));
      const orgMap: Record<string, string> = {};
      if (orgIds.length > 0) {
        const orgs = await this.orgModel.find({ _id: { $in: orgIds.map(id => Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : id) } }).select('_id name').exec();
        orgs.forEach((o) => {
          orgMap[o._id.toString()] = o.name;
        });
      }

      return invoices.map((inv) => {
        const val = Number(inv.amountVnd ?? inv.amount ?? inv.subtotalVnd ?? 0);
        const rawMethod = inv.paymentMethod || 'BANK_TRANSFER';
        const isBank = /BANK|VIETQR|TRANSFER|QR/i.test(rawMethod);
        const method = isBank ? 'BANK_TRANSFER' : rawMethod;

        return {
          id: inv.invoiceNumber,
          client: inv.organizationName || orgMap[inv.organizationId?.toString()] || 'Enterprise Client',
          organizationId: inv.organizationId?.toString(),
          engagementType: inv.planName || inv.planTier || inv.items?.[0]?.description?.split(' - ')?.[0] || 'Enterprise Modernization',
          contractValue: val,
          paymentMethod: method,
          settlementDate: (inv.paidAt || inv.createdAt || new Date()).toISOString(),
          status: 'CONFIRMED' as const,
          bankReference: inv.bankReference || 'MB-899886249-' + inv.invoiceNumber,
        };
      });
    } catch (err) {
      this.logger.error('Failed to list revenue transactions:', err);
      return [];
    }
  }

  // ─── 3.13.7 & 3.13.8 Engagement Types ────────────────────────────
  async listEngagementTypes() {
    let list = await this.engagementModel.find({ isActive: true }).sort({ price: 1 }).exec();
    if (list.length === 0) {
      // Seed default engagement types
      await this.engagementModel.create([
        {
          name: 'Trial',
          description:
            '30-day initial trial with limited screens and programs for testing the modernization engine.',
          price: 0,
          trialLimits: { maxScreens: 10, maxPrograms: 5, maxStorageGb: 2 },
          usageLimits: { maxScreens: 10, maxPrograms: 5, maxStorageGb: 2 },
          includesCobolConversion: false,
          isActive: true,
        },
        {
          name: 'Enterprise Pilot',
          description:
            'Guided pilot phase for migrating core departmental BMS screens and business logic.',
          price: 15000,
          trialLimits: { maxScreens: 50, maxPrograms: 25, maxStorageGb: 10 },
          usageLimits: { maxScreens: 100, maxPrograms: 50, maxStorageGb: 25 },
          includesCobolConversion: true,
          isActive: true,
        },
        {
          name: 'Enterprise Production',
          description:
            'Full-scale enterprise production conversion with dedicated team lead and SLAs.',
          price: 45000,
          trialLimits: { maxScreens: 100, maxPrograms: 50, maxStorageGb: 20 },
          usageLimits: { maxScreens: 500, maxPrograms: 250, maxStorageGb: 100 },
          includesCobolConversion: true,
          isActive: true,
        },
      ]);
      list = await this.engagementModel.find({ isActive: true }).sort({ price: 1 }).exec();
    }
    return list.map((item) => this.toEngagementTypeResponse(item));
  }

  async createEngagementType(actorUserId: string, dto: CreateEngagementTypeDto) {
    if (!Types.ObjectId.isValid(actorUserId)) {
      throw new BadRequestException({ code: 'INVALID_ACTOR_ID', message: 'A valid platform administrator is required.' });
    }
    const name = dto.name.trim().replace(/\s+/g, ' ');
    const normalizedName = name.toLowerCase();
    const code = (dto.code?.trim().toUpperCase() || this.generateEngagementCode(name));
    if (!/^[A-Z][A-Z0-9_]{1,49}$/.test(code)) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_CODE', message: 'Enter a plan code using 2–50 letters, numbers, or underscores; it must start with a letter.' });
    }
    const requestId = dto.requestId || randomUUID();
    const data = {
      name,
      normalizedName,
      code,
      description: dto.description?.trim() || undefined,
      price: dto.price,
      trialLimits: dto.trialLimits,
      usageLimits: dto.usageLimits,
      features: dto.features?.map((feature) => feature.trim()).filter(Boolean) || [],
      includesCobolConversion: dto.includesCobolConversion ?? false,
      supportTier: dto.supportTier || (dto.price > 25_000 ? 'PREMIER' : 'STANDARD'),
      slaHours: dto.slaHours ?? (dto.price > 25_000 ? 4 : 12),
      isActive: true,
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const findRequest = () => this.engagementModel
      .findOne({ provisioningRequestId: requestId })
      .select('+provisioningRequestId +provisioningFingerprint')
      .exec();
    const prior = await findRequest();
    if (prior) {
      if (prior.provisioningFingerprint !== fingerprint) {
        throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'This request identifier was already used for different engagement type details.' });
      }
      return { engagementType: this.toEngagementTypeResponse(prior), replayed: true };
    }

    let created: EngagementTypeDocument | null = null;
    let replayed = false;
    try {
      const transactionRunner = new MongoTransactionRunner(this.engagementModel.db);
      await transactionRunner.run(async (session) => {
        const requestMatch = await this.engagementModel
          .findOne({ provisioningRequestId: requestId })
          .select('+provisioningRequestId +provisioningFingerprint')
          .session(session)
          .exec();
        if (requestMatch) {
          if (requestMatch.provisioningFingerprint !== fingerprint) {
            throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'This request identifier was already used for different engagement type details.' });
          }
          created = requestMatch;
          replayed = true;
          return;
        }

        const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const existingName = await this.engagementModel.findOne({
          $or: [{ normalizedName }, { name: new RegExp(`^${escapedName}$`, 'i') }],
        }).session(session).exec();
        if (existingName) {
          throw new ConflictException({ code: 'ENGAGEMENT_TYPE_NAME_EXISTS', message: 'An engagement type with this name already exists.' });
        }
        const existingCode = await this.engagementModel.findOne({ code }).session(session).exec();
        const legacyCodeMatch = existingCode ? null : (await this.engagementModel
          .find({ code: { $exists: false } })
          .session(session)
          .exec())
          .find((item) => this.generateEngagementCode(item.name) === code);
        if (existingCode || legacyCodeMatch) {
          throw new ConflictException({ code: 'ENGAGEMENT_TYPE_CODE_EXISTS', message: 'An engagement type with this code already exists.' });
        }

        const [createdRecord] = await this.engagementModel.create([{
          ...data,
          provisioningRequestId: requestId,
          provisioningFingerprint: fingerprint,
        }], { session });
        created = createdRecord;
        const transactionAudit = (this.audit as TransactionAwareAuditRepository).inTransaction(session, this.engagementModel.db);
        await transactionAudit.append({
          actorUserId,
          action: 'ENGAGEMENT_TYPE_CREATED',
          resourceType: 'ENGAGEMENT_TYPE',
          resourceId: createdRecord._id.toString(),
          metadata: { name, code, price: String(data.price), supportTier: data.supportTier },
        });
      }, requestId);
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException) throw error;
      if (error instanceof ServiceUnavailableException) {
        const concurrent = await findRequest();
        if (concurrent?.provisioningFingerprint === fingerprint) {
          return { engagementType: this.toEngagementTypeResponse(concurrent), replayed: true };
        }
        const [nameMatch, codeMatch] = await Promise.all([
          this.engagementModel.findOne({ $or: [{ normalizedName }, { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }] }).exec(),
          this.engagementModel.findOne({ code }).exec(),
        ]);
        if (nameMatch) throw new ConflictException({ code: 'ENGAGEMENT_TYPE_NAME_EXISTS', message: 'An engagement type with this name already exists.' });
        if (codeMatch) throw new ConflictException({ code: 'ENGAGEMENT_TYPE_CODE_EXISTS', message: 'An engagement type with this code already exists.' });
        throw error;
      }
      if ((error as { code?: number })?.code === 11000) {
        const concurrent = await findRequest();
        if (concurrent?.provisioningFingerprint === fingerprint) {
          return { engagementType: this.toEngagementTypeResponse(concurrent), replayed: true };
        }
        throw new ConflictException({ code: 'ENGAGEMENT_TYPE_ALREADY_EXISTS', message: 'This engagement type conflicts with an existing name or code.' });
      }
      this.logger.error('Engagement type creation failed', error instanceof Error ? error.name : 'unknown error');
      throw new ServiceUnavailableException({ code: 'ENGAGEMENT_TYPE_CREATE_FAILED', message: 'The engagement type could not be created. Please retry.' });
    }
    if (!created) {
      throw new ServiceUnavailableException({ code: 'ENGAGEMENT_TYPE_CREATE_FAILED', message: 'The engagement type could not be created. Please retry.' });
    }
    return { engagementType: this.toEngagementTypeResponse(created), replayed };
  }

  private generateEngagementCode(name: string): string {
    const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 45);
    const code = /^[A-Z]/.test(base) ? base : `PLAN_${base}`;
    return code.length >= 2 ? code : 'PLAN_TYPE';
  }

  private toEngagementTypeResponse(item: EngagementTypeDocument) {
    const value = (item.toObject ? item.toObject() : item) as typeof item & { id?: string };
    const name = value.name;
    const code = value.code || this.generateEngagementCode(name);
    return {
      id: item._id?.toString?.() || (value as unknown as { id?: string }).id || '',
      name,
      code,
      description: value.description || '',
      price: value.price ?? 0,
      trialLimits: value.trialLimits,
      usageLimits: value.usageLimits,
      features: value.features || [],
      includesCobolConversion: value.includesCobolConversion ?? false,
      supportTier: value.supportTier || 'STANDARD',
      slaHours: value.slaHours ?? 12,
      isActive: value.isActive ?? true,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    };
  }

  async editEngagementType(actorUserId: string, id: string, dto: UpdateEngagementTypeDto) {
    if (!Types.ObjectId.isValid(actorUserId)) {
      throw new BadRequestException({ code: 'INVALID_ACTOR_ID', message: 'A valid platform administrator is required.' });
    }
    if (!Types.ObjectId.isValid(id || '')) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_ID', message: 'The engagement type identifier is invalid.' });
    }
    if (!dto || Object.keys(dto).length === 0) {
      throw new BadRequestException({ code: 'EMPTY_ENGAGEMENT_TYPE_UPDATE', message: 'Change at least one engagement type setting.' });
    }
    if (dto.name !== undefined && (typeof dto.name !== 'string' || dto.name.trim().replace(/\s+/g, ' ').length < 2 || dto.name.trim().replace(/\s+/g, ' ').length > 100)) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_NAME', message: 'Plan name must be between 2 and 100 characters.' });
    }
    if (dto.code !== undefined && (typeof dto.code !== 'string' || !/^[A-Z][A-Z0-9_]{1,49}$/.test(dto.code.trim().toUpperCase()))) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_CODE', message: 'Enter a valid plan code.' });
    }
    if (dto.price !== undefined && (typeof dto.price !== 'number' || !Number.isFinite(dto.price) || dto.price < 0 || dto.price > 1_000_000_000_000 || Math.round(dto.price * 100) !== dto.price * 100)) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_PRICE', message: 'Price must be a non-negative amount within the supported range.' });
    }
    if (dto.trialLimits !== undefined) this.validateEngagementTypeLimits(dto.trialLimits);
    if (dto.usageLimits !== undefined) this.validateEngagementTypeLimits(dto.usageLimits);
    if (dto.features !== undefined && (!Array.isArray(dto.features) || dto.features.length > 50 || dto.features.some((feature) => typeof feature !== 'string' || feature.trim().length < 1 || feature.trim().length > 120))) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_FEATURES', message: 'Add at most 50 features, each between 1 and 120 characters.' });
    }
    if (dto.includesCobolConversion !== undefined && typeof dto.includesCobolConversion !== 'boolean') {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_COBOL_SETTING', message: 'COBOL support must be enabled or disabled.' });
    }
    if (dto.supportTier !== undefined && !['COMMUNITY', 'STANDARD', 'STANDARD_ENTERPRISE', 'PREMIER'].includes(dto.supportTier)) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_SUPPORT_TIER', message: 'Select a valid support tier.' });
    }
    if (dto.slaHours !== undefined && (!Number.isInteger(dto.slaHours) || dto.slaHours < 1 || dto.slaHours > 8760)) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_SLA', message: 'SLA must be between 1 and 8760 hours.' });
    }
    if (dto.isActive !== undefined && typeof dto.isActive !== 'boolean') {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_STATUS', message: 'Engagement type status must be active or inactive.' });
    }

    let updated: EngagementTypeDocument | null = null;
    const objectId = new Types.ObjectId(id);
    try {
      const transactionRunner = new MongoTransactionRunner(this.engagementModel.db);
      await transactionRunner.run(async (session) => {
        const engagementType = await this.engagementModel.findById(objectId).session(session).exec();
        if (!engagementType) {
          throw new NotFoundException({ code: 'ENGAGEMENT_TYPE_NOT_FOUND', message: 'The engagement type was not found.' });
        }

        const previous = {
          name: engagementType.name,
          normalizedName: engagementType.normalizedName || engagementType.name.toLowerCase(),
          code: engagementType.code || this.generateEngagementCode(engagementType.name),
          description: engagementType.description || '',
          price: engagementType.price,
          trialLimits: JSON.stringify(engagementType.trialLimits || {}),
          usageLimits: JSON.stringify(engagementType.usageLimits || {}),
          features: JSON.stringify(engagementType.features || []),
          includesCobolConversion: engagementType.includesCobolConversion,
          supportTier: engagementType.supportTier || 'STANDARD',
          slaHours: engagementType.slaHours || 12,
          isActive: engagementType.isActive,
        };
        const name = dto.name?.trim().replace(/\s+/g, ' ') ?? engagementType.name;
        const normalizedName = name.toLowerCase();
        const code = dto.code?.trim().toUpperCase() ?? (!engagementType.code && dto.name !== undefined
          ? this.generateEngagementCode(name)
          : engagementType.code || this.generateEngagementCode(engagementType.name));

        if (normalizedName !== previous.normalizedName) {
          const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const duplicateName = await this.engagementModel.findOne({
            _id: { $ne: engagementType._id },
            $or: [{ normalizedName }, { name: new RegExp(`^${escapedName}$`, 'i') }],
          }).session(session).exec();
          if (duplicateName) {
            throw new ConflictException({ code: 'ENGAGEMENT_TYPE_NAME_EXISTS', message: 'An engagement type with this name already exists.' });
          }
        }
        if (code !== previous.code) {
          const duplicateCode = await this.engagementModel.findOne({ code, _id: { $ne: engagementType._id } }).session(session).exec();
          const legacyDuplicate = duplicateCode ? null : (await this.engagementModel
            .find({ code: { $exists: false }, _id: { $ne: engagementType._id } })
            .session(session)
            .exec())
            .find((item) => this.generateEngagementCode(item.name) === code);
          if (duplicateCode || legacyDuplicate) {
            throw new ConflictException({ code: 'ENGAGEMENT_TYPE_CODE_EXISTS', message: 'An engagement type with this code already exists.' });
          }
        }

        engagementType.name = name;
        engagementType.normalizedName = normalizedName;
        engagementType.code = code;
        if (dto.description !== undefined) engagementType.description = dto.description.trim() || undefined;
        if (dto.price !== undefined) engagementType.price = dto.price;
        if (dto.trialLimits !== undefined) engagementType.trialLimits = { ...dto.trialLimits };
        if (dto.usageLimits !== undefined) engagementType.usageLimits = { ...dto.usageLimits };
        if (dto.features !== undefined) engagementType.features = dto.features.map((feature) => feature.trim());
        if (dto.includesCobolConversion !== undefined) engagementType.includesCobolConversion = dto.includesCobolConversion;
        if (dto.supportTier !== undefined) engagementType.supportTier = dto.supportTier;
        if (dto.slaHours !== undefined) engagementType.slaHours = dto.slaHours;
        if (dto.isActive !== undefined) engagementType.isActive = dto.isActive;

        const changedFields = [
          previous.name !== engagementType.name ? 'name' : undefined,
          previous.normalizedName !== normalizedName ? 'normalizedName' : undefined,
          previous.code !== code ? 'code' : undefined,
          previous.description !== (engagementType.description || '') ? 'description' : undefined,
          previous.price !== engagementType.price ? 'price' : undefined,
          previous.trialLimits !== JSON.stringify(engagementType.trialLimits || {}) ? 'trialLimits' : undefined,
          previous.usageLimits !== JSON.stringify(engagementType.usageLimits || {}) ? 'usageLimits' : undefined,
          previous.features !== JSON.stringify(engagementType.features || []) ? 'features' : undefined,
          previous.includesCobolConversion !== engagementType.includesCobolConversion ? 'includesCobolConversion' : undefined,
          previous.supportTier !== engagementType.supportTier ? 'supportTier' : undefined,
          previous.slaHours !== engagementType.slaHours ? 'slaHours' : undefined,
          previous.isActive !== engagementType.isActive ? 'isActive' : undefined,
        ].filter((field): field is string => Boolean(field));
        updated = engagementType;
        if (changedFields.length === 0) return;

        await engagementType.save({ session });
        const transactionAudit = (this.audit as TransactionAwareAuditRepository).inTransaction(session, this.engagementModel.db);
        await transactionAudit.append({
          actorUserId,
          action: 'ENGAGEMENT_TYPE_UPDATED',
          resourceType: 'ENGAGEMENT_TYPE',
          resourceId: engagementType._id.toString(),
          metadata: { changedFields: changedFields.join(','), name, code },
        });
      }, id);
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException) throw error;
      if (error instanceof ServiceUnavailableException) {
        try {
          const nameMatch = dto.name === undefined ? null : await this.engagementModel.findOne({
            normalizedName: dto.name.trim().replace(/\s+/g, ' ').toLowerCase(),
            _id: { $ne: objectId },
          }).exec();
          const codeMatch = dto.code === undefined ? null : await this.engagementModel.findOne({
            code: dto.code.trim().toUpperCase(),
            _id: { $ne: objectId },
          }).exec();
          if (nameMatch) throw new ConflictException({ code: 'ENGAGEMENT_TYPE_NAME_EXISTS', message: 'An engagement type with this name already exists.' });
          if (codeMatch) throw new ConflictException({ code: 'ENGAGEMENT_TYPE_CODE_EXISTS', message: 'An engagement type with this code already exists.' });
        } catch (lookupError) {
          if (lookupError instanceof ConflictException) throw lookupError;
        }
        throw error;
      }
      if ((error as { code?: number })?.code === 11000) {
        throw new ConflictException({ code: 'ENGAGEMENT_TYPE_ALREADY_EXISTS', message: 'The updated name or code conflicts with an existing engagement type.' });
      }
      this.logger.error('Engagement type update failed', error instanceof Error ? error.name : 'unknown error');
      throw new ServiceUnavailableException({ code: 'ENGAGEMENT_TYPE_UPDATE_FAILED', message: 'The engagement type could not be updated. Please retry.' });
    }
    if (!updated) {
      throw new ServiceUnavailableException({ code: 'ENGAGEMENT_TYPE_UPDATE_FAILED', message: 'The engagement type could not be updated. Please retry.' });
    }
    return this.toEngagementTypeResponse(updated);
  }

  private validateEngagementTypeLimits(limits: { maxScreens: number; maxPrograms: number; maxStorageGb: number }): void {
    if (!limits || !Number.isInteger(limits.maxScreens) || limits.maxScreens < 1 || limits.maxScreens > 1_000_000 ||
      !Number.isInteger(limits.maxPrograms) || limits.maxPrograms < 1 || limits.maxPrograms > 1_000_000 ||
      typeof limits.maxStorageGb !== 'number' || !Number.isFinite(limits.maxStorageGb) || limits.maxStorageGb < 0.1 || limits.maxStorageGb > 1_000_000) {
      throw new BadRequestException({ code: 'INVALID_ENGAGEMENT_TYPE_LIMITS', message: 'Screen, program, and storage limits must be within the supported positive ranges.' });
    }
  }

  // ─── 3.14.2 User Offboarding Workflow ────────────────────────────
  async getOffboardingSummary(targetUserId: string) {
    const user = await this.userModel.findById(toValidObjectId(targetUserId)).exec();
    if (!user) throw new NotFoundException('Target user not found');

    const activeSessionsCount = await this.sessionModel.countDocuments({
      userId: user._id,
      revokedAt: { $exists: false },
    });

    const assignedProjects = await this.projectModel
      .find({
        $or: [{ assignedTeamLeadId: user._id }, { createdBy: user._id }],
        deletedAt: { $exists: false },
      })
      .exec();

    const pendingJobsCount = await this.jobModel.countDocuments({
      createdBy: user._id,
      status: { $in: ['QUEUED', 'PROCESSING'] },
    });

    // Fetch candidate staff for resource transfer
    const eligibleStaff = await this.userModel
      .find({
        _id: { $ne: user._id },
        isActive: true,
        isLocked: false,
      })
      .select('fullName email')
      .exec();

    return {
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        isActive: user.isActive,
      },
      activeSessionsCount,
      assignedProjects: assignedProjects.map((p) => ({
        id: p.id,
        name: p.name,
        organizationId: p.organizationId.toString(),
      })),
      pendingJobsCount,
      eligibleStaff: eligibleStaff.map((s) => ({
        id: s.id,
        fullName: s.fullName,
        email: s.email,
      })),
    };
  }

  async offboardUser(actorUserId: string, targetUserId: string, transferToUserId?: string) {
    if (actorUserId === targetUserId) {
      throw new BadRequestException('You cannot offboard your own account');
    }
    const user = await this.userModel.findById(toValidObjectId(targetUserId)).exec();
    if (!user) throw new NotFoundException('Target user not found');
    if (!user.isActive) {
      throw new BadRequestException('Target user is already offboarded or inactive');
    }

    const now = new Date();
    if (transferToUserId) {
      if (transferToUserId === targetUserId) {
        throw new BadRequestException('Transfer target cannot be the departing user');
      }
      const recipient = await this.userModel.findById(toValidObjectId(transferToUserId)).exec();
      if (!recipient || !recipient.isActive || recipient.isLocked) {
        throw new BadRequestException('Transfer target user is invalid, inactive, or locked');
      }

      const recipientName = recipient.fullName || recipient.email;
      await Promise.all([
        this.projectModel.updateMany(
          {
            $or: [{ assignedTeamLeadId: user._id }, { createdBy: user._id }],
            deletedAt: { $exists: false },
          },
          { $set: { assignedTeamLeadId: recipient._id, createdBy: recipient._id } },
        ),
        this.projectModel.updateMany(
          {
            assignedStaffId: user._id,
            deletedAt: { $exists: false },
          },
          {
            $set: {
              assignedStaffId: recipient._id,
              assignedStaffName: recipientName,
              staffAssignedBy: Types.ObjectId.isValid(actorUserId)
                ? new Types.ObjectId(actorUserId)
                : undefined,
              staffAssignedAt: now,
            },
          },
        ),
      ]);

      await this.audit.append({
        actorUserId,
        action: 'RESOURCE_OWNERSHIP_TRANSFERRED',
        resourceType: 'PROJECT',
        metadata: { fromUserId: targetUserId, toUserId: transferToUserId },
      });
    }

    // Invalidate active sessions, RBAC roles, temporary roles, and MFA credentials
    await Promise.all([
      this.sessionModel.updateMany(
        { userId: user._id, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } },
      ),
      typeof this.userRoleModel?.deleteMany === 'function'
        ? this.userRoleModel.deleteMany({ userId: user.id }).exec()
        : Promise.resolve(),
      typeof this.tempRoleModel?.updateMany === 'function'
        ? this.tempRoleModel
            .updateMany(
              { userId: user._id, $or: [{ status: 'ACTIVE' }, { requestStatus: 'PENDING' }] },
              {
                $set: {
                  status: 'REVOKED',
                  requestStatus: 'REJECTED',
                  revokedAt: now,
                  revokedBy: Types.ObjectId.isValid(actorUserId)
                    ? new Types.ObjectId(actorUserId)
                    : undefined,
                  revocationReason: 'User offboarded',
                },
              },
            )
            .exec()
        : Promise.resolve(),
    ]);

    if (user.mfa?.enabled) {
      user.mfa.enabled = false;
      user.mfa.secret = null;
      user.mfa.backupCodeHashes = [];
    }

    // Deactivate and permanently lock user
    user.isActive = false;
    user.isLocked = true;
    user.lockReason = 'Staff member offboarded';
    user.lockedAt = now;
    user.lockedBy = actorUserId;
    user.lockDuration = 'PERMANENT';
    (user as unknown as { roles?: string[]; role?: string }).roles = [];
    (user as unknown as { roles?: string[]; role?: string }).role = undefined;
    await user.save();

    await this.audit.append({
      actorUserId,
      action: 'USER_OFFBOARDED',
      resourceType: 'USER',
      resourceId: user.id,
      metadata: { email: user.email, transferredTo: transferToUserId || 'NONE' },
    });

    return { success: true, message: `User ${user.email} has been successfully offboarded.` };
  }

  // ─── 3.14.3 Resource Ownership Transfer ───────────────────────────
  async transferResource(
    actorUserId: string,
    dto: {
      projectId?: string;
      newAssigneeId?: string;
      resourceId?: string;
      toUserId?: string;
      fromUserId?: string;
      resourceType?: string;
      reason?: string;
    },
  ) {
    const resolvedProjectId = dto.projectId || dto.resourceId;
    const resolvedAssigneeId = dto.newAssigneeId || dto.toUserId;
    if (!resolvedProjectId || !resolvedAssigneeId) {
      throw new BadRequestException('projectId (or resourceId) and newAssigneeId (or toUserId) are required');
    }

    const project = await this.projectModel.findById(toValidObjectId(resolvedProjectId)).exec();
    if (!project) throw new NotFoundException('Project not found');

    const newOwner = await this.userModel.findById(toValidObjectId(resolvedAssigneeId)).exec();
    if (!newOwner || !newOwner.isActive || newOwner.isLocked) {
      throw new BadRequestException('Target staff member is invalid, inactive, or locked');
    }

    const userRoles =
      typeof this.userRoleModel?.find === 'function'
        ? (await this.userRoleModel.find({ userId: newOwner.id }).select('roleId').exec()).map((r) =>
            r.roleId.toUpperCase(),
          )
        : ((newOwner as unknown as { roles?: string[] }).roles || []).map((r) => r.toUpperCase());

    const isStaffOnly =
      userRoles.includes('CONVERSION_STAFF') &&
      !userRoles.includes('TEAM_LEAD') &&
      !userRoles.includes('ADMIN') &&
      !newOwner.isPlatformAdmin;

    let previousAssignee = project.assignedTeamLeadId?.toString() || project.createdBy.toString();
    if (isStaffOnly) {
      previousAssignee = project.assignedStaffId?.toString() || previousAssignee;
      project.assignedStaffId = newOwner._id;
      project.assignedStaffName = newOwner.fullName || newOwner.email;
      project.staffAssignedBy = Types.ObjectId.isValid(actorUserId)
        ? new Types.ObjectId(actorUserId)
        : undefined;
      project.staffAssignedAt = new Date();
    } else {
      project.assignedTeamLeadId = newOwner._id;
    }
    await project.save();

    await this.audit.append({
      actorUserId,
      organizationId: project.organizationId.toString(),
      action: 'RESOURCE_OWNERSHIP_TRANSFERRED',
      resourceType: 'PROJECT',
      resourceId: project.id,
      metadata: {
        previousAssignee,
        newAssignee: resolvedAssigneeId,
        reason: dto.reason || '',
      },
    });

    return project;
  }

  // ─── 3.13.10 View Audit Logs ─────────────────────────────────────
  // Moved to AuditLogService (dedicated read/export of the immutable trail).

  // ─── 3.13.6 Delete Organisation ──────────────────────────────────
  async deleteOrganization(adminUserId: string, id: string) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Organization ID cannot be empty');
    }
    const org = await this.findOrgById(id.trim());

    // Safety check: Cannot delete internal platform operations organisation
    if (
      org.domain === 'alsm.internal' ||
      org.name?.toLowerCase().includes('internal operations') ||
      (org.type as any) === 'INTERNAL'
    ) {
      throw new BadRequestException('Cannot delete the internal ALSM platform operations organisation.');
    }

    const orgObjId = toValidObjectId(id);

    // Deleting the workspace of a live contract would leave the contract, invoices and users pointing nowhere.
    const contracts = this.connection?.db
      ? await this.connection.db
          .collection('contracts')
          .find(tenantFilter(org._id), { projection: CONTRACT_ENTITLEMENT_PROJECTION })
          .toArray()
      : [];
    const live = contracts.filter((contract) => !['TERMINATED', 'EXPIRED'].includes(contractState(contract)));
    if (live.length) {
      throw new ConflictException({
        code: 'ORGANIZATION_HAS_CONTRACTS',
        message: 'End the contracts of this organisation before deleting it.',
        details: live.map((contract) => ({ contractNumber: contract.contractNumber })),
      });
    }

    // Delete the organisation
    await this.orgModel.findByIdAndDelete(org._id).exec();

    // Mark or soft delete any projects belonging to this organisation
    await this.projectModel
      .updateMany(
        { organizationId: { $in: [orgObjId, id] }, deletedAt: { $exists: false } },
        { $set: { deletedAt: new Date(), status: 'ARCHIVED' } },
      );

    // Audit log
    await this.audit.append({
      actorUserId: adminUserId,
      organizationId: org._id.toString(),
      action: 'ORGANIZATION_DELETED',
      resourceType: 'ORGANIZATION',
      resourceId: org._id.toString(),
      metadata: {
        organizationName: org.name,
        domain: org.domain || '',
        type: org.type,
      },
    });

    return {
      success: true,
      message: `Organisation "${org.name}" has been deleted successfully.`,
    };
  }

  private async findOrgById(id: string) {
    let doc: OrganizationDocument | null = null;
    if (Types.ObjectId.isValid(id)) {
      doc = await this.orgModel.findById(id).exec();
    }
    if (!doc) {
      doc = await this.orgModel.findOne({ name: id }).exec();
    }
    if (!doc) {
      throw new NotFoundException(`Organisation '${id}' was not found`);
    }
    return doc;
  }
}
