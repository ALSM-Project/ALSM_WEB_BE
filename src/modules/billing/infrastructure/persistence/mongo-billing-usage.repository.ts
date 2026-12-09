import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import * as fs from 'fs';
import * as path from 'path';
import { Connection, Model, Types } from 'mongoose';
import { STORAGE_PORT, StoragePort } from '../../../../shared/storage/storage.port';
import { Subscription, SubscriptionDocument } from '../subscription.schema';
import { Project, ProjectDocument } from '../../../projects/infrastructure/project.schema';
import {
  ConversionJob,
  ConversionJobDocument,
} from '../../../conversions/infrastructure/conversion-job.schema';
import { ConversionJobStatus } from '../../../conversions/domain/conversion-job.types';
import {
  Organization,
  OrganizationDocument,
} from '../../../organizations/infrastructure/organization.schema';
import {
  EngagementType,
  EngagementTypeDocument,
} from '../../../organizations/infrastructure/engagement-type.schema';
import { ScreenDocument } from '../../../conversions/infrastructure/screen.schema';
import {
  IBillingUsageRepository,
  OrganizationQuotaProps,
  SubscriptionProps,
} from '../../domain/billing.repository.interface';
import { SubscriptionStatus } from '../../domain/billing.types';

@Injectable()
export class MongoBillingUsageRepository implements IBillingUsageRepository {
  constructor(
    @InjectModel(Subscription.name) private readonly subscriptionModel: Model<SubscriptionDocument>,
    @InjectModel(Project.name) private readonly projectModel: Model<ProjectDocument>,
    @InjectModel(ConversionJob.name) private readonly conversionModel: Model<ConversionJobDocument>,
    @Optional() @InjectModel(Organization.name) private readonly orgModel?: Model<OrganizationDocument>,
    @Optional() @InjectModel(EngagementType.name) private readonly engagementModel?: Model<EngagementTypeDocument>,
    @Optional() @InjectModel(ScreenDocument.name) private readonly screenModel?: Model<ScreenDocument>,
    @Optional() @InjectConnection() private readonly connection?: Connection,
    @Optional() @Inject(STORAGE_PORT) private readonly storage?: StoragePort,
  ) {}

  async findActiveSubscription(userId: string): Promise<SubscriptionProps | null> {
    const doc = await this.subscriptionModel.findOne({
      userId: new Types.ObjectId(userId),
      status: { $in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL] },
    });
    if (!doc) return null;
    return {
      id: doc._id.toString(),
      userId: doc.userId.toString(),
      organizationId: doc.organizationId.toString(),
      planTier: doc.planTier,
      planName: doc.planName,
      billingCycle: doc.billingCycle,
      status: doc.status,
      amountVnd: doc.amountVnd,
      trialEndsAt: doc.trialEndsAt,
      currentPeriodStart: doc.currentPeriodStart,
      currentPeriodEnd: doc.currentPeriodEnd,
      cancelledAt: doc.cancelledAt,
      cancelReason: doc.cancelReason,
      cancelFeedback: doc.cancelFeedback,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async countProjectsByOrganization(organizationId: string): Promise<number> {
    return this.projectModel.countDocuments({
      organizationId: new Types.ObjectId(organizationId),
      deletedAt: null,
    });
  }

  async countProgramsByOrganization(organizationId: string): Promise<number> {
    if (!this.screenModel) return 0;
    try {
      const projects = await this.projectModel
        .find({
          organizationId: new Types.ObjectId(organizationId),
          deletedAt: null,
        })
        .select('_id');
      const projectIds = projects.map((p) => p._id.toString());
      if (projectIds.length === 0) return 0;
      return await this.screenModel.countDocuments({
        projectId: { $in: projectIds },
        sourceType: { $in: ['COBOL', 'RPG'] },
      });
    } catch {
      return 0;
    }
  }

  private async sumDirectoryBytes(dirPath: string): Promise<number> {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const sizes = await Promise.all(
        entries.map(async (entry) => {
          const fullPath = path.join(dirPath, entry.name);
          if (entry.isDirectory()) return this.sumDirectoryBytes(fullPath);
          if (entry.isFile()) {
            const stat = await fs.promises.stat(fullPath).catch(() => null);
            return stat?.size ?? 0;
          }
          return 0;
        }),
      );
      return sizes.reduce((sum, n) => sum + n, 0);
    } catch {
      return 0;
    }
  }

  async calculateStorageUsageGb(organizationId: string): Promise<number> {
    try {
      const projects = await this.projectModel
        .find({
          organizationId: new Types.ObjectId(organizationId),
          deletedAt: null,
        })
        .select('_id');

      const scopes = new Set<string>([`org/${organizationId}`]);
      for (const p of projects) {
        const pid = p._id.toString();
        scopes.add(`sources/${pid}`);
        scopes.add(`results/${pid}`);
        scopes.add(`data-migration/${pid}`);
      }

      const resolveScope = (scope: string) =>
        this.storage
          ? this.storage.resolvePath(scope)
          : path.resolve(process.env.STORAGE_ROOT || './storage', scope);

      const scopeSizes = await Promise.all(
        Array.from(scopes).map((scope) => this.sumDirectoryBytes(resolveScope(scope))),
      );
      const totalBytes = scopeSizes.reduce((sum, n) => sum + n, 0);
      return Number((totalBytes / (1024 * 1024 * 1024)).toFixed(6));
    } catch {
      return 0;
    }
  }

  async countConversionsByOrganizationSince(
    organizationId: string,
    sinceDate: Date,
  ): Promise<number> {
    return this.conversionModel.countDocuments({
      organizationId: new Types.ObjectId(organizationId),
      status: ConversionJobStatus.COMPLETED,
      completedAt: { $gte: sinceDate },
    });
  }

  async getMonthlyConversions(
    organizationId: string,
    sinceDate: Date,
  ): Promise<Array<{ month: string; count: number }>> {
    const monthlyConversions = await this.conversionModel.aggregate([
      {
        $match: {
          organizationId: new Types.ObjectId(organizationId),
          status: ConversionJobStatus.COMPLETED,
          completedAt: { $gte: sinceDate },
        },
      },
      {
        $group: {
          _id: {
            year: { $year: '$completedAt' },
            month: { $month: '$completedAt' },
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } },
    ]);

    const monthNames = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    return monthlyConversions.map((m) => ({
      month: monthNames[(m._id.month as number) - 1],
      count: m.count as number,
    }));
  }

  async findOrganizationQuota(organizationId: string, userId?: string): Promise<OrganizationQuotaProps | null> {
    if (!organizationId && !userId) {
      return null;
    }

    let org: OrganizationDocument | null = null;
    if (this.orgModel && organizationId) {
      if (Types.ObjectId.isValid(organizationId)) {
        const objId = new Types.ObjectId(organizationId);
        org = await this.orgModel.findOne({
          $or: [
            { _id: objId },
            { 'members.userId': objId },
          ],
        }).exec();
      } else {
        org = await this.orgModel.findOne({
          'members.userId': organizationId,
        }).exec();
      }
    }

    // 1. Authoritative check: Check contracts collection for any contract (active, signed, completed)
    // matching organizationId, user's primary organizationId, customer contact email, or userId.
    if (this.connection?.db) {
      try {
        const contractOrgCandidates = new Set<string>();
        if (organizationId) contractOrgCandidates.add(organizationId);
        if (org?._id) contractOrgCandidates.add(org._id.toString());

        const emailCandidates = new Set<string>();
        if (org?.contactEmail) {
          emailCandidates.add(org.contactEmail.toLowerCase().trim());
        }

        const userIdCandidates = new Set<string>();
        if (userId) userIdCandidates.add(userId);
        if (org?.members) {
          for (const member of org.members) {
            if (member.userId) userIdCandidates.add(member.userId.toString());
          }
        }

        if (userIdCandidates.size > 0) {
          const usersCol = this.connection.db.collection('users');
          const userQueries: any[] = [];
          for (const uid of userIdCandidates) {
            if (Types.ObjectId.isValid(uid)) {
              userQueries.push({ _id: new Types.ObjectId(uid) });
            }
            userQueries.push({ _id: uid });
          }
          const userDocs = await usersCol
            .find({ $or: userQueries }, { projection: { email: 1, organizationId: 1 } })
            .toArray();
          for (const u of userDocs) {
            if (typeof u.email === 'string' && u.email.trim()) {
              emailCandidates.add(u.email.toLowerCase().trim());
            }
            if (u.organizationId) {
              contractOrgCandidates.add(u.organizationId.toString());
            }
          }
        }

        const contractsCol = this.connection.db.collection('contracts');
        const orConditions: any[] = [];
        for (const oid of contractOrgCandidates) {
          if (Types.ObjectId.isValid(oid)) {
            orConditions.push({ organizationId: new Types.ObjectId(oid) });
          }
          orConditions.push({ organizationId: oid });
        }
        if (org?.name) {
          orConditions.push({ 'customer.companyName': org.name }, { organizationName: org.name });
        }
        for (const email of emailCandidates) {
          orConditions.push(
            { 'customer.contactEmail': email },
            { 'signingProcess.customerSigner.email': email },
          );
        }
        for (const uid of userIdCandidates) {
          if (Types.ObjectId.isValid(uid)) {
            const uObj = new Types.ObjectId(uid);
            orConditions.push({ customerUserId: uObj }, { createdByUserId: uObj });
          }
          orConditions.push({ customerUserId: uid }, { createdByUserId: uid });
        }

        const contracts =
          orConditions.length > 0
            ? await contractsCol
                .find(
                  { $or: orConditions },
                  {
                    projection: {
                      contractNumber: 1,
                      plan: 1,
                      packageTitle: 1,
                      title: 1,
                      status: 1,
                      lifecycleStatus: 1,
                      activationStatus: 1,
                      scope: 1,
                      screensQuota: 1,
                      maxScreens: 1,
                      quotas: 1,
                      contractCapacity: 1,
                      programsQuota: 1,
                      storageGb: 1,
                    },
                  },
                )
                .toArray()
            : [];

        const activeContract =
          contracts.find(
            (c) =>
              c.status === 'ACTIVE' ||
              c.status === 'Active' ||
              c.status === 'SIGNED' ||
              c.lifecycleStatus === 'COMPLETED' ||
              c.activationStatus === 'COMPLETED',
          );

        if (activeContract) {
          const screensQuota =
            activeContract.scope?.screensQuota ??
            activeContract.screensQuota ??
            activeContract.maxScreens ??
            activeContract.quotas?.screens ??
            activeContract.contractCapacity?.screenCapacity ??
            100;

          const programsQuota =
            activeContract.scope?.programsQuota ??
            activeContract.programsQuota ??
            activeContract.quotas?.programs ??
            activeContract.contractCapacity?.programCapacity ??
            50;

          const storageGb =
            activeContract.scope?.storageGb ??
            activeContract.storageGb ??
            activeContract.quotas?.storageGb ??
            activeContract.contractCapacity?.storageGb ??
            50;

          const projectCapacity =
            activeContract.scope?.projectsQuota ??
            activeContract.contractCapacity?.projectCapacity ??
            20;

          const planName =
            activeContract.plan ||
            activeContract.packageTitle ||
            activeContract.title ||
            'Enterprise Core Modernization';

          return {
            organizationId: org?._id?.toString() ?? organizationId,
            planTier: 'ENTERPRISE',
            planName: planName,
            contractNumber: activeContract.contractNumber,
            maxScreens: screensQuota,
            maxPrograms: programsQuota,
            maxProjects: projectCapacity,
            maxStorageGb: storageGb,
            isTrial: false,
          };
        }
      } catch {
        // Fallback gracefully on query error
      }
    }

    if (!org) {
      return null;
    }

    const engagementTypeName = org.engagementType || 'Trial';
    let engagementType: EngagementTypeDocument | null = null;
    if (this.engagementModel) {
      engagementType = await this.engagementModel.findOne({
        $or: [
          { name: engagementTypeName },
          { normalizedName: engagementTypeName.toLowerCase().trim() },
          { code: engagementTypeName.toUpperCase().trim() },
          { code: 'TRIAL' },
          { name: 'Trial' },
        ],
      }).exec();
    }

    const isTrial = org.status === 'TRIAL' || engagementTypeName.toLowerCase() === 'trial';

    if (isTrial) {
      // Prioritize admin-configured trial limits from Organization or EngagementType
      const trialScreens =
        org.limits?.maxScreens ??
        engagementType?.trialLimits?.maxScreens ??
        org.contractCapacity?.screenCapacity ??
        org.limits?.trialScreens ??
        20;
      const trialPrograms =
        org.limits?.maxPrograms ??
        engagementType?.trialLimits?.maxPrograms ??
        org.contractCapacity?.programCapacity ??
        org.limits?.trialPrograms ??
        10;
      const trialStorage =
        org.limits?.maxStorageGb ??
        engagementType?.trialLimits?.maxStorageGb ??
        org.contractCapacity?.storageGb ??
        org.limits?.trialStorageGb ??
        5;
      const maxProjects =
        org.limits?.maxProjects ??
        org.contractCapacity?.projectCapacity ??
        10;

      return {
        organizationId: org._id.toString(),
        planTier: 'TRIAL',
        planName: 'Trial',
        maxScreens: trialScreens,
        maxPrograms: trialPrograms,
        maxProjects: maxProjects,
        maxStorageGb: trialStorage,
        isTrial: true,
      };
    }

    // 2. Check if organization has direct contract capacity configured (non-trial enterprise)
    if (org.contractCapacity && org.contractCapacity.screenCapacity > 0) {
      return {
        organizationId: org._id.toString(),
        planTier: 'ENTERPRISE',
        planName: org.engagementType || 'Enterprise Contract',
        maxScreens: org.contractCapacity.screenCapacity,
        maxPrograms: org.contractCapacity.programCapacity || 50,
        maxProjects: org.contractCapacity.projectCapacity || 20,
        maxStorageGb: org.contractCapacity.storageGb || 50,
        isTrial: false,
      };
    }

    const usageScreens = engagementType?.usageLimits?.maxScreens ?? 100;
    const usagePrograms = engagementType?.usageLimits?.maxPrograms ?? 50;
    const usageStorage = engagementType?.usageLimits?.maxStorageGb ?? 20;

    return {
      organizationId: org._id.toString(),
      planTier: engagementType?.code || 'ENTERPRISE',
      planName: engagementType?.name || engagementTypeName,
      maxScreens: usageScreens,
      maxPrograms: usagePrograms,
      maxProjects: org.limits?.maxProjects ?? 10,
      maxStorageGb: usageStorage,
      isTrial: false,
    };
  }
}
