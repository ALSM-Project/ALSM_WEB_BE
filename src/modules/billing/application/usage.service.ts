import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import {
  BILLING_USAGE_REPOSITORY,
  IBillingUsageRepository,
} from '../domain/billing.repository.interface';
import { PLAN_CATALOGUE } from '../domain/billing.types';

@Injectable()
export class UsageService {
  private readonly logger = new Logger(UsageService.name);

  constructor(
    @Inject(BILLING_USAGE_REPOSITORY)
    private readonly usageRepo: IBillingUsageRepository,
  ) {}

  /** Usage for the signed-in user; a workspace they do not belong to is never reported. */
  async getMemberUsageStats(userId: string, requestedId?: string, defaultId?: string) {
    if (!this.usageRepo.findMemberOrganizationId) {
      return this.getUsageStats(userId, requestedId || defaultId || userId);
    }
    const organizationId = await this.usageRepo.findMemberOrganizationId(userId, requestedId || defaultId);
    if (requestedId && organizationId !== requestedId) {
      throw new ForbiddenException({
        code: 'ORGANIZATION_ACCESS_DENIED',
        message: 'You do not have access to this organization',
      });
    }
    return this.getUsageStats(userId, organizationId ?? userId);
  }

  async getUsageStats(userId: string, organizationId: string) {
    let targetOrgId = organizationId;

    // Check organization quota & contract first for enterprise organizations
    const orgQuota = this.usageRepo.findOrganizationQuota
      ? await this.usageRepo.findOrganizationQuota(organizationId, userId)
      : null;

    let planTier: string = 'STARTER';
    let planName: string = 'Starter';
    let maxScreens: number = 10;
    let maxPrograms: number = 5;
    let maxProjects: number = 1;
    let maxStorageGb: number = 5;
    let contractNumber: string | undefined = undefined;
    let isContractPlan: boolean = false;
    let subscription: any = null;

    if (orgQuota && !orgQuota.isTrial) {
      if (orgQuota.organizationId) {
        targetOrgId = orgQuota.organizationId;
      }
      planTier = orgQuota.planTier;
      planName = orgQuota.planName;
      maxScreens = orgQuota.maxScreens;
      maxPrograms = orgQuota.maxPrograms ?? 50;
      maxProjects = orgQuota.maxProjects;
      maxStorageGb = orgQuota.maxStorageGb;
      contractNumber = orgQuota.contractNumber;
      isContractPlan = true;
    } else {
      subscription = await this.usageRepo.findActiveSubscription(userId);

      const isPaidSub =
        subscription &&
        (subscription.status as string) === 'ACTIVE' &&
        subscription.planTier !== 'STARTER' &&
        (subscription.planTier as string) !== 'TRIAL';

      if (isPaidSub) {
        const planDef = PLAN_CATALOGUE.find((p) => p.tier === subscription.planTier);
        planTier = planDef?.tier || subscription.planTier;
        planName = planDef?.name || subscription.planName;
        maxScreens = planDef?.maxScreensPerMonth ?? 10;
        maxPrograms = 50;
        maxProjects = planDef?.maxProjects ?? 1;
        maxStorageGb = planDef?.storageGb ?? 5;
      } else if (orgQuota) {
        if (orgQuota.organizationId) {
          targetOrgId = orgQuota.organizationId;
        }
        planTier = orgQuota.planTier;
        planName = orgQuota.planName;
        maxScreens = orgQuota.maxScreens;
        maxPrograms = orgQuota.maxPrograms ?? 5;
        maxProjects = orgQuota.maxProjects;
        maxStorageGb = orgQuota.maxStorageGb;
        contractNumber = orgQuota.contractNumber;
        isContractPlan = !orgQuota.isTrial;
      } else {
        const planDef = subscription
          ? PLAN_CATALOGUE.find((p) => p.tier === subscription.planTier)
          : PLAN_CATALOGUE[0];
        planTier = planDef?.tier || 'STARTER';
        planName = planDef?.name || 'Starter';
        maxScreens = planDef?.maxScreensPerMonth ?? 10;
        maxPrograms = 5;
        maxProjects = planDef?.maxProjects ?? 1;
        maxStorageGb = planDef?.storageGb ?? 5;
      }
    }

    const projectCount = await this.usageRepo.countProjectsByOrganization(targetOrgId);
    const storageUsedGb = this.usageRepo.calculateStorageUsageGb
      ? await this.usageRepo.calculateStorageUsageGb(targetOrgId)
      : 0;

    const now = new Date();
    const contractStart = isContractPlan ? orgQuota?.quotaPeriodStart : undefined;
    const periodStart =
      contractStart || subscription?.currentPeriodStart || new Date(now.getFullYear(), now.getMonth(), 1);
    const converted = this.usageRepo.countConvertedUnits
      ? await this.usageRepo.countConvertedUnits(targetOrgId, periodStart)
      : {
          screens: await this.usageRepo.countConversionsByOrganizationSince(targetOrgId, periodStart),
          programs: this.usageRepo.countProgramsByOrganization
            ? await this.usageRepo.countProgramsByOrganization(targetOrgId)
            : 0,
        };

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const formattedMonthly = await this.usageRepo.getMonthlyConversions(
      targetOrgId,
      sixMonthsAgo,
    );

    return {
      plan: {
        tier: planTier,
        name: planName,
        contractNumber,
        isContractPlan,
        contractStatus: orgQuota?.contractStatus,
      },
      period: { start: periodStart, basis: contractStart ? ('CONTRACT' as const) : ('MONTH' as const) },
      screens: {
        used: converted.screens,
        max: maxScreens,
      },
      programs: {
        used: converted.programs,
        max: maxPrograms,
      },
      projects: {
        used: projectCount,
        max: maxProjects,
      },
      storage: {
        usedGb: storageUsedGb,
        maxGb: maxStorageGb,
      },
      monthlyConversions: formattedMonthly,
    };
  }
}
