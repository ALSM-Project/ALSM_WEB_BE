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
  ConvertedUnits,
  IBillingUsageRepository,
  OrganizationQuotaProps,
  SubscriptionProps,
} from '../../domain/billing.repository.interface';
import { SubscriptionStatus } from '../../domain/billing.types';
import { resolveWorkspaceContract } from '../../../crm/domain/contract-entitlement';
import { ConversionType } from '../../../projects/domain/project.types';
import { countConvertedUnits } from './converted-units';

function firstDate(...values: unknown[]): Date | undefined {
  for (const value of values) {
    const date = value ? new Date(value as string) : undefined;
    if (date && Number.isFinite(date.valueOf())) return date;
  }
  return undefined;
}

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

  async countConvertedUnits(organizationId: string, sinceDate: Date): Promise<ConvertedUnits> {
    return countConvertedUnits(this.conversionModel, organizationId, sinceDate);
  }

  async findMemberOrganizationId(userId: string, requestedId?: string): Promise<string | null> {
    if (!this.orgModel) return requestedId ?? null;
    const member = {
      'members.userId': { $in: [userId, ...(Types.ObjectId.isValid(userId) ? [new Types.ObjectId(userId)] : [])] },
    };
    const requested =
      requestedId && Types.ObjectId.isValid(requestedId)
        ? await this.orgModel.findOne({ ...member, _id: new Types.ObjectId(requestedId) }).select('_id').exec()
        : null;
    const organization = requested ?? (await this.orgModel.findOne(member).select('_id').exec());
    return organization ? organization._id.toString() : null;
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

    // Contracts are matched to this workspace only. A lookup failure must surface: reporting a paying
    // customer as Trial (or the reverse) because a query failed is worse than an error.
    let contractStatus: OrganizationQuotaProps['contractStatus'];
    if (this.connection?.db && org) {
      const resolved = await resolveWorkspaceContract(this.connection.db, org._id, org.toObject?.() ?? org);
      const contract = resolved.contract;
      if (contract && resolved.state !== 'NONE') {
        contractStatus =
          resolved.state !== 'EFFECTIVE'
            ? resolved.state
            : org.status === 'ACTIVE'
              ? 'EFFECTIVE'
              : (org.status as string) === 'SUSPENDED'
                ? 'WORKSPACE_SUSPENDED'
                : 'WORKSPACE_NOT_ACTIVATED';
        // A contract that has not reached the workspace leaves it on its trial limits.
        if (contractStatus !== 'PENDING_ACTIVATION' && contractStatus !== 'WORKSPACE_NOT_ACTIVATED') {
          return {
            organizationId: org._id.toString(),
            planTier: 'ENTERPRISE',
            planName: contract.plan || contract.packageTitle || contract.title || 'Enterprise Core Modernization',
            contractNumber: contract.contractNumber,
            maxScreens:
              contract.scope?.screensQuota ??
              contract.screensQuota ??
              contract.maxScreens ??
              contract.quotas?.screens ??
              contract.contractCapacity?.screenCapacity ??
              100,
            maxPrograms:
              contract.scope?.programsQuota ??
              contract.programsQuota ??
              contract.quotas?.programs ??
              contract.contractCapacity?.programCapacity ??
              50,
            maxProjects: contract.scope?.projectsQuota ?? contract.contractCapacity?.projectCapacity ?? 20,
            maxStorageGb:
              contract.scope?.storageGb ??
              contract.storageGb ??
              contract.quotas?.storageGb ??
              contract.contractCapacity?.storageGb ??
              50,
            isTrial: false,
            contractStatus,
            quotaPeriodStart: firstDate(contract.activatedAt, contract.effectiveDate, contract.createdAt),
          };
        }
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
        contractStatus,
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
