import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectConnection } from '@nestjs/mongoose';
import { buildContractDocumentData, FormattedDocumentData } from './enterprise-contract-document.helper';
import { Connection, Types } from 'mongoose';
import { ModuleRef } from '@nestjs/core';
import { PaymentService } from '../../billing/application/payment.service';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { ConfigService } from '@nestjs/config';
import { MailService } from '../../../shared/mail/mail.service';
import { PhoneVerificationService } from '../../auth/application/phone-verification.service';
import { InvoicePaymentService } from '../../billing/application/invoice-payment.service';
import {
  invoiceFinancials,
  contractInvoiceFinancials,
} from '../../billing/domain/invoice-financials';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  CreateEnterpriseContractDto,
  ReviewContractDto,
  CustomerDecisionDto,
  SignContractDto,
  AmendContractDto,
  TerminateContractDto,
  SubmitContractPaymentDto,
  ConfirmContractPaymentDto,
  GenerateContractFromPackageDto,
} from '../domain/enterprise-contract.dto';
import {
  STANDARD_LEGAL_ARTICLES,
  CONTRACT_TITLES,
  SERVICE_MODE_EXPLANATIONS,
  CONTRACT_APPENDICES,
} from '../domain/enterprise-contract-legal.constants';
import { EnterpriseContractValidator } from '../domain/enterprise-contract-validation';
import { numberToVietnameseWords } from './enterprise-contract-pdf.service';
import { computeQueryFingerprint } from '../../../shared/pagination/keyset-pagination';
import { executeNativeCollectionKeyset } from '../../../shared/database/mongo-keyset-pagination';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { syncSignedContractToCrmLead } from './contract-lead-sync.helper';
import { ContractPaymentReminderJob } from './contract-payment-reminder.job';
import { ContractBillingService } from './contract-billing.service';
import { buildPaymentSchedule, isVnd, paymentScheduleDocument, roundPercentVnd } from '../domain/contract-payment-schedule';
import { contractState } from '../domain/contract-entitlement';
import {
  findContractWorkspace,
  missingWorkspace,
  provisionContractWorkspace,
  ProvisionResult,
  releaseContractWorkspace,
} from './contract-provisioning';

export const DEFAULT_LEGAL_CLAUSES = STANDARD_LEGAL_ARTICLES.map((a) => ({
  articleNumber: a.articleNumber,
  category: a.category,
  title: a.titleEn || a.titleVi,
  titleVi: a.titleVi,
  titleEn: a.titleEn,
  description: a.contentEn || a.contentVi,
  descriptionVi: a.contentVi,
  descriptionEn: a.contentEn,
  legalReference: a.legalReference,
  isMandatory: a.isMandatory,
}));

/** Lifecycle states that are internal only: the contract has not been sent to the customer. */
const CUSTOMER_HIDDEN_LIFECYCLES = [
  'DRAFT',
  'INTERNAL_REVIEW',
  'CHANGES_REQUESTED',
  'REJECTED',
  'READY_FOR_SIGNATURE',
];

@Injectable()
export class EnterpriseContractService {
  private readonly logger = new Logger(EnterpriseContractService.name);
  private recovering = false;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @Optional() private readonly mailService?: MailService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly paymentPermissions?: EffectivePermissionsService,
    @Optional() private readonly invoicePayments?: InvoicePaymentService,
    @Optional() private readonly paymentReminderJob?: ContractPaymentReminderJob,
    @Optional() private readonly phoneVerification?: PhoneVerificationService,
    @Optional() private readonly contractBilling?: ContractBillingService,
  ) { }

  private getNotificationsService(): NotificationsService | undefined {
    try {
      return this.moduleRef?.get(NotificationsService, { strict: false });
    } catch {
      return undefined;
    }
  }

  private get contractsCol() {
    return this.connection.db!.collection('contracts');
  }

  private get orgsCol() {
    return this.connection.db!.collection('organizations');
  }

  private get leadsCol() {
    return this.connection.db!.collection('leads');
  }

  private get projectsCol() {
    return this.connection.db!.collection('projects');
  }

  private get invoicesCol() {
    return this.connection.db!.collection('invoices');
  }

  private async syncLeadPayment(
    contract: any,
    status: 'SUBMITTED' | 'CONFIRMED',
    amountVnd: number,
    at: Date,
    transactionRef?: string,
  ) {
    const leadId = contract.leadId ? String(contract.leadId) : '';
    if (!leadId) return;
    const selector = Types.ObjectId.isValid(leadId)
      ? { $or: [{ _id: new Types.ObjectId(leadId) }, { id: leadId }] }
      : { id: leadId };
    await this.leadsCol.updateOne(selector, {
      $set: {
        'payment.required': true,
        'payment.amount': amountVnd,
        'payment.status': status,
        ...(status === 'SUBMITTED' ? { 'payment.submittedAt': at } : { 'payment.confirmedAt': at }),
        ...(transactionRef ? { 'payment.transactionRef': transactionRef } : {}),
      },
    });
  }

  private get subscriptionsCol() {
    return this.connection.db!.collection('subscriptions');
  }

  private get paymentsCol() {
    return this.connection.db!.collection('payments');
  }

  private get usersCol() {
    return this.connection.db!.collection('users');
  }

  private get signingOtpsCol() {
    return this.connection.db!.collection('contract_signing_otps');
  }

  private normalizeVietnamesePhone(raw?: string): string | null {
    if (!raw || typeof raw !== 'string') return null;
    const compact = raw.trim().replace(/[\s.-]+/g, '');
    const normalized = compact.startsWith('0')
      ? `+84${compact.slice(1)}`
      : compact.startsWith('84') && !compact.startsWith('+')
        ? `+${compact}`
        : compact;
    return /^\+84\d{9,10}$/.test(normalized) ? normalized : null;
  }

  private maskPhone(phone: string): string {
    if (phone.length <= 5) return '***';
    return `${phone.slice(0, 3)}******${phone.slice(-3)}`;
  }

  private maskEmail(email: string): string {
    const [local, domain] = email.split('@');
    if (!domain) return '***';
    const prefix = local.slice(0, Math.min(3, local.length));
    return `${prefix}***@${domain}`;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. DASHBOARD STATS
  // ─────────────────────────────────────────────────────────────────────────────
  async getDashboardStats(params?: {
    organizationId?: string;
    userId?: string;
    userEmail?: string;
    isPlatformAdmin?: boolean;
  }) {
    const filter = await this.buildTenancyFilter(params || {});
    const all = await this.contractsCol
      .find(filter, {
        projection: {
          lifecycleStatus: 1,
          reviewStatus: 1,
          status: 1,
          activationStatus: 1,
          endDate: 1,
          totalValue: 1,
        },
      })
      .toArray();
    const now = new Date();
    const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const stats = {
      total: all.length,
      draft: all.filter((c) => c.lifecycleStatus === 'DRAFT').length,
      underReview: all.filter(
        (c) => c.lifecycleStatus === 'INTERNAL_REVIEW' || c.reviewStatus === 'PENDING',
      ).length,
      pendingSignature: all.filter((c) =>
        ['READY_FOR_SIGNATURE', 'SENT_TO_CUSTOMER', 'ALSM_SIGNED', 'CUSTOMER_VIEWED'].includes(
          c.lifecycleStatus,
        ),
      ).length,
      active: all.filter(
        (c) =>
          c.lifecycleStatus === 'COMPLETED' ||
          c.activationStatus === 'COMPLETED' ||
          c.status === 'ACTIVE',
      ).length,
      expiringSoon: all.filter((c) => {
        if (!c.endDate) return false;
        const end = new Date(c.endDate);
        return end >= now && end <= in30Days && c.status === 'ACTIVE';
      }).length,
      terminated: all.filter((c) =>
        ['TERMINATED', 'CANCELLED', 'REJECTED'].includes(c.lifecycleStatus || c.status),
      ).length,
      totalValueVnd: all
        .filter((c) => c.status === 'ACTIVE' || c.lifecycleStatus === 'COMPLETED')
        .reduce((sum, c) => sum + (c.totalValue || 0), 0),
    };

    return stats;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. LIST CONTRACTS WITH TABS & FILTERS
  // ─────────────────────────────────────────────────────────────────────────────
  async listContracts(params: {
    tab?: string;
    serviceMode?: string;
    search?: string;
    organizationId?: string;
    userId?: string;
    userEmail?: string;
    isPlatformAdmin?: boolean;
    cursor?: string;
    limit?: number;
  }) {
    const tenancyFilter = await this.buildTenancyFilter({
      organizationId: params.organizationId,
      userId: params.userId,
      userEmail: params.userEmail,
      isPlatformAdmin: params.isPlatformAdmin,
    });

    const andConditions: any[] = [];
    if (Object.keys(tenancyFilter).length > 0) {
      andConditions.push(tenancyFilter);
    }

    // Service Mode filter
    if (params.serviceMode && params.serviceMode !== 'ALL') {
      andConditions.push({ serviceMode: params.serviceMode });
    }

    // Status Tab filter
    const now = new Date();
    const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const tabUpper = (params.tab || 'ALL').toUpperCase();

    if (tabUpper === 'DRAFT') {
      andConditions.push({ lifecycleStatus: 'DRAFT' });
    } else if (tabUpper === 'UNDER_REVIEW') {
      andConditions.push({
        $or: [{ lifecycleStatus: 'INTERNAL_REVIEW' }, { reviewStatus: 'PENDING' }],
      });
    } else if (tabUpper === 'PENDING_SIGNATURE') {
      andConditions.push({
        $or: [
          { 'signingProcess.customerSigningStatus': { $ne: 'SIGNED' } },
          { lifecycleStatus: { $in: ['READY_FOR_SIGNATURE', 'SENT_TO_CUSTOMER', 'ALSM_SIGNED', 'CUSTOMER_VIEWED', 'DRAFT'] } },
        ],
        status: { $ne: 'ACTIVE' },
      });
    } else if (tabUpper === 'SIGNED') {
      andConditions.push({
        $or: [
          { 'signingProcess.customerSigningStatus': 'SIGNED' },
          { status: 'SIGNED' },
        ],
      });
    } else if (tabUpper === 'PENDING_PAYMENT') {
      andConditions.push({
        $or: [
          { 'signingProcess.customerSigningStatus': 'SIGNED' },
          { status: 'SIGNED' },
          { lifecycleStatus: 'COMPLETED' },
        ],
        activationStatus: { $ne: 'COMPLETED' },
        status: { $ne: 'ACTIVE' },
      });
    } else if (tabUpper === 'COMPLETED' || tabUpper === 'ACTIVE') {
      andConditions.push({
        $or: [
          { lifecycleStatus: 'COMPLETED' },
          { activationStatus: 'COMPLETED' },
          { status: 'ACTIVE' },
        ],
      });
    } else if (tabUpper === 'EXPIRING_SOON') {
      andConditions.push({
        status: 'ACTIVE',
        endDate: { $gte: now.toISOString().slice(0, 10), $lte: in30Days.toISOString().slice(0, 10) },
      });
    } else if (tabUpper === 'TERMINATED') {
      andConditions.push({
        $or: [
          { lifecycleStatus: { $in: ['TERMINATED', 'CANCELLED', 'REJECTED'] } },
          { status: 'TERMINATED' },
        ],
      });
    }

    // Search query
    if (params.search && params.search.trim()) {
      const regex = new RegExp(params.search.trim(), 'i');
      andConditions.push({
        $or: [
          { contractNumber: regex },
          { title: regex },
          { organizationName: regex },
          { 'customer.companyName': regex },
          { 'customer.contactEmail': regex },
        ],
      });
    }

    const query = andConditions.length > 1 ? { $and: andConditions } : andConditions[0] || {};

    const filterHash = computeQueryFingerprint({
      tab: tabUpper,
      serviceMode: params.serviceMode && params.serviceMode !== 'ALL' ? params.serviceMode : undefined,
      search: params.search?.trim(),
      organizationId: params.organizationId,
      userId: params.userId,
      isPlatformAdmin: Boolean(params.isPlatformAdmin),
    });

    const { docs: items, limit, pagination } = await executeNativeCollectionKeyset({
      collection: this.contractsCol,
      baseFilter: query,
      sortSpecs: [{ field: 'createdAt', direction: -1, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'desc',
      cursor: params.cursor,
      limit: params.limit,
      defaultLimit: 15,
      maxLimit: 100,
      filterHash,
      projection: {
        _id: 1,
        contractNumber: 1,
        title: 1,
        organizationId: 1,
        organizationName: 1,
        serviceMode: 1,
        contractType: 1,
        status: 1,
        lifecycleStatus: 1,
        reviewStatus: 1,
        activationStatus: 1,
        paymentStatus: 1,
        plan: 1,
        effectiveDate: 1,
        endDate: 1,
        signedDate: 1,
        totalValue: 1,
        currency: 1,
        'commercialTerms.totalValue': 1,
        'commercialTerms.currency': 1,
        'scope.screensQuota': 1,
        maxScreens: 1,
        remainingScreens: 1,
        customer: 1,
        'signingProcess.customerSigningStatus': 1,
        'signingProcess.providerSigningStatus': 1,
        // Text fields only: customerSigner also embeds the base64 signature image (~40 KB per signed
        // contract), which made the 100-row list read several MB from MongoDB.
        'signingProcess.customerSigner.name': 1,
        'signingProcess.customerSigner.title': 1,
        'signingProcess.customerSigner.email': 1,
        'signingProcess.customerSigner.authenticatedUserId': 1,
        'signingProcess.customerSigner.authenticatedEmail': 1,
        'signingProcess.customerSigner.signedAt': 1,
        'signingProcess.customerSigner.signatureHash': 1,
        'signingProcess.customerSigner.ipAddress': 1,
        'signingProcess.customerSigner.certificateReference': 1,
        'signingProcess.customerSigner.authMethod': 1,
        createdAt: 1,
        updatedAt: 1,
      },
    });

    // Attach invoices & payment statuses
    const contractIds = items.map((doc) => doc._id.toString());
    const contractNumbers = items.map((doc) => doc.contractNumber);
    const invoices = contractIds.length > 0 || contractNumbers.length > 0
      ? await this.invoicesCol
          .find(
            {
              $or: [
                { contractId: { $in: contractIds } },
                { contractNumber: { $in: contractNumbers } },
              ],
            },
            { projection: { _id: 1, contractId: 1, contractNumber: 1, status: 1 } },
          )
          .toArray()
      : [];

    const invoiceMap = new Map<string, any>();
    invoices.forEach((inv) => {
      if (inv.contractId) invoiceMap.set(inv.contractId, inv);
      if (inv.contractNumber) invoiceMap.set(inv.contractNumber, inv);
    });

    const mappedItems = items.map((doc) => {
      const summary = this.mapContractSummary(doc);
      const isSigned =
        doc.signingProcess?.customerSigningStatus === 'SIGNED' ||
        doc.status === 'SIGNED' ||
        doc.status === 'ACTIVE' ||
        doc.lifecycleStatus === 'COMPLETED';

      const inv = invoiceMap.get(doc._id.toString()) || invoiceMap.get(doc.contractNumber);
      const isPaid = inv?.status === 'PAID' || doc.status === 'ACTIVE' || doc.activationStatus === 'COMPLETED';
      return {
        ...summary,
        signingProcess: doc.signingProcess,
        signingStatus: {
          alsm: doc.signingProcess?.providerSigningStatus === 'SIGNED' || doc.status === 'ACTIVE',
          customer: isSigned,
        },
        invoiceId: isSigned && inv ? inv._id.toString() : null,
        invoiceNumber: isSigned && inv ? inv.invoiceNumber || inv.invoice_number : null,
        paymentStatus: isPaid ? 'PAID' : isSigned ? inv?.status || 'PENDING' : 'NOT_ISSUED',
        contractStatus:
          doc.status === 'ACTIVE' || doc.activationStatus === 'COMPLETED'
            ? 'Active'
            : summary.contractStatus,
        customerSigningStatus:
          doc.signingProcess?.customerSigningStatus ||
          (summary.signingStatus?.customer ? 'SIGNED' : 'NOT_SIGNED'),
      };
    });

    return {
      items: mappedItems,
      pagination: {
        limit,
        ...pagination,
      },
    };
  }

  private isInternalProviderActor(user?: {
    userId?: string;
    email?: string;
    isPlatformAdmin?: boolean;
    roles?: string[];
  }): boolean {
    if (!user) return false;
    if (user.isPlatformAdmin) return true;
    const staffRoles = new Set([
      'ADMIN',
      'PLATFORM_ADMIN',
      'SUPER_ADMIN',
      'STAFF',
      'INTERNAL_SALES',
      'SALES',
      'SALES_MANAGER',
      'TEAM_LEAD',
      'INTERNAL_SUPPORT',
      'CONTRACT_MANAGER',
      'LEGAL_REVIEWER',
    ]);
    return (user.roles || []).some((r) => staffRoles.has(String(r).toUpperCase().trim()));
  }

  private async isAuthorizedInternalActor(actor?: {
    userId?: string;
    email?: string;
    isPlatformAdmin?: boolean;
    roles?: string[];
  }): Promise<boolean> {
    if (!actor) return false;
    if (this.isInternalProviderActor(actor)) return true;
    if (actor.userId && this.paymentPermissions) {
      try {
        const liveRoles = await this.paymentPermissions.getUserRoles(actor.userId);
        if (this.isInternalProviderActor({ ...actor, roles: liveRoles })) return true;
      } catch {
        // ignore if userId is not an ObjectId in mocked unit tests
      }
    }
    return false;
  }

  private async resolveUserOrganizationId(user?: {
    userId?: string;
    organizationId?: string;
  }): Promise<string> {
    const directOrgId = (user?.organizationId || '').toString().trim();
    if (directOrgId) return directOrgId;
    if (!user?.userId || !this.connection?.db) return '';

    const usersCol = this.usersCol;
    if (!usersCol || typeof usersCol.findOne !== 'function') return '';

    const query = Types.ObjectId.isValid(user.userId)
      ? { _id: new Types.ObjectId(user.userId) }
      : { _id: user.userId as any };
    const userDoc = await usersCol.findOne(query, { projection: { organizationId: 1 } });
    return (userDoc?.organizationId || '').toString().trim();
  }

  private async hasCustomerContractOwnership(
    doc: any,
    user?: { userId?: string; email?: string; organizationId?: string },
    invoice?: any,
  ): Promise<boolean> {
    if (!user || (!user.userId && !user.email)) return false;

    const emailLower = (user.email || '').toLowerCase().trim();
    const userObjIdStr = user.userId ? user.userId.toString() : '';
    const docCustomerEmail = (doc?.customer?.contactEmail || '').toLowerCase().trim();
    const docSignerEmail = (doc?.signingProcess?.customerSigner?.email || '').toLowerCase().trim();
    const invoiceCustomerEmail = (invoice?.customerEmail || '').toLowerCase().trim();
    const docCustomerUserId = (doc?.customerUserId || '').toString();
    const docCreatedByUserId = (doc?.createdByUserId || '').toString();
    const invoiceCustomerUserId = (invoice?.customerUserId || '').toString();

    if (
      emailLower &&
      (docCustomerEmail === emailLower ||
        docSignerEmail === emailLower ||
        invoiceCustomerEmail === emailLower)
    ) {
      return true;
    }

    if (
      userObjIdStr &&
      (docCustomerUserId === userObjIdStr ||
        invoiceCustomerUserId === userObjIdStr ||
        (!docCustomerUserId && docCreatedByUserId === userObjIdStr))
    ) {
      return true;
    }

    const docOrgId = (doc?.organizationId || invoice?.organizationId || '').toString().trim();
    if (docOrgId) {
      const userOrgId = await this.resolveUserOrganizationId(user);
      if (userOrgId && userOrgId === docOrgId) {
        return true;
      }
    }

    return false;
  }

  /**
   * Customers only see a contract once it has been dispatched to them. Drafts, contracts in
   * internal review and approved-but-unsent contracts stay internal, except a contract the
   * customer generated themselves (self-service package checkout).
   */
  private isVisibleToCustomer(doc: any, user?: { userId?: string }): boolean {
    if (!CUSTOMER_HIDDEN_LIFECYCLES.includes(doc?.lifecycleStatus)) return true;
    const viewer = (user?.userId || '').toString();
    return Boolean(viewer) && (doc?.createdByUserId || '').toString() === viewer;
  }

  private async hasContractAccess(
    doc: any,
    user?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[]; organizationId?: string },
    invoice?: any,
  ): Promise<boolean> {
    if (!user) return false;
    if (!this.isVisibleToCustomer(doc, user) && !(await this.isAuthorizedInternalActor(user))) {
      return false;
    }
    if (doc?.billingTerms && this.contractBilling) {
      try {
        await this.contractBilling.authorize(doc, user.userId ?? '');
        return true;
      } catch (error) {
        if (error instanceof ForbiddenException) return false;
        throw error;
      }
    }
    if (this.isInternalProviderActor(user)) return true;
    const userObjIdStr = user.userId ? user.userId.toString() : '';
    const docCreatedByUserId = (doc?.createdByUserId || '').toString();
    if (userObjIdStr && docCreatedByUserId === userObjIdStr) {
      return true;
    }
    return this.hasCustomerContractOwnership(doc, user, invoice);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. GET CONTRACT DETAIL (14 SECTIONS)
  // ─────────────────────────────────────────────────────────────────────────────
  async getContractDetail(
    contractIdOrNumber: string,
    user?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
    options?: { includeMedia?: boolean },
  ) {
    const query: any = {};
    if (Types.ObjectId.isValid(contractIdOrNumber)) {
      query.$or = [{ _id: new Types.ObjectId(contractIdOrNumber) }, { contractNumber: contractIdOrNumber }];
    } else {
      query.contractNumber = contractIdOrNumber;
    }

    const projection =
      options?.includeMedia === false
        ? {
            'parties.provider.signatureImageUrl': 0,
            'parties.provider.signatureImage': 0,
            'parties.provider.companySealUrl': 0,
            'parties.provider.officialSealImage': 0,
            'signingProcess.alsmSignatureImage': 0,
            'signingProcess.alsmOfficialSealImage': 0,
            'signingProcess.alsmSigner.signatureImageUrl': 0,
            'signingProcess.alsmSigner.signatureImage': 0,
            'signingProcess.alsmSigner.companySealUrl': 0,
            'signingProcess.alsmSigner.officialSealImage': 0,
            // Customer-side signature images are another ~80 KB per signed contract; they are
            // only needed for the document preview, which requests includeMedia=true.
            'signingProcess.customerSignatureImage': 0,
            'signingProcess.customerSigner.signatureImageUrl': 0,
            'signingProcess.customerSigner.signatureImage': 0,
          }
        : undefined;

    let doc = await this.contractsCol.findOne(query, projection ? { projection } : undefined);
    if (!doc) {
      throw new NotFoundException(`Contract "${contractIdOrNumber}" not found.`);
    }

    // Access control check for non-platform admin
    if (user && !(await this.hasContractAccess(doc, user))) {
      throw new ForbiddenException('You do not have permission to access this contract.');
    }

    let invoice = await this.invoicesCol.findOne({
      $or: [
        { contractId: doc._id.toString() },
        { contractNumber: doc.contractNumber },
      ],
    });

    const isSigned =
      doc.signingProcess?.customerSigningStatus === 'SIGNED' ||
      doc.status === 'SIGNED' ||
      doc.status === 'Signed' ||
      doc.status === 'Pending Payment' ||
      doc.status === 'PENDING_PAYMENT' ||
      doc.status === 'Payment Verification' ||
      doc.status === 'PAYMENT_VERIFICATION' ||
      doc.status === 'Active' ||
      doc.status === 'ACTIVE' ||
      doc.lifecycleStatus === 'CUSTOMER_SIGNED' ||
      doc.lifecycleStatus === 'COMPLETED';

    if (isSigned && !invoice && !doc.billingTerms) {
      invoice = await this.getOrCreateContractInvoice(doc);
    }

    // Trigger Casso sync in the background without blocking the GET response on external bank API latency.
    const shouldSyncLegacy =
      invoice && invoice.status !== 'PAID' && ['Signed', 'Pending Payment', 'Payment Verification', 'PENDING_PAYMENT'].includes(doc.status);
    const shouldSyncScheduled =
      Boolean(doc.billingTerms) &&
      ['SIGNED', 'ACTIVE'].includes(String(doc.status).toUpperCase()) &&
      !doc.billingCompletedAt;

    if (shouldSyncLegacy || shouldSyncScheduled) {
      try {
        const paymentService = this.moduleRef?.get(PaymentService, { strict: false });
        if (paymentService) {
          void paymentService.syncCassoTransactions().catch(() => {});
        }
      } catch {
        // non-fatal
      }
    }

    if (doc.billingTerms && doc.status === 'SIGNED' && doc.activationStatus !== 'COMPLETED') {
      const activated = await this.contractBilling?.activateIfEligible(String(doc._id)).catch(() => false);
      if (activated) {
        const refreshed = await this.contractsCol.findOne({ _id: doc._id }, projection ? { projection } : undefined);
        if (refreshed) doc = refreshed;
      }
    }

    return await this.mapFullContract(doc, invoice);
  }

  private async buildTenancyFilter(params: {
    organizationId?: string;
    userId?: string;
    userEmail?: string;
    isPlatformAdmin?: boolean;
  }): Promise<any> {
    const filter: any = {};

    // 1. Platform Admin has global visibility across all organizations
    if (params.isPlatformAdmin) {
      if (params.organizationId && Types.ObjectId.isValid(params.organizationId)) {
        filter.$or = [
          { organizationId: new Types.ObjectId(params.organizationId) },
          { organizationId: params.organizationId },
        ];
      }
      return filter;
    }

    // 2. Partner / Customer User: Strict Isolation to own contracts
    if (params.userId) {
      const userObjId = Types.ObjectId.isValid(params.userId) ? new Types.ObjectId(params.userId) : null;
      const emailLower = (params.userEmail || '').toLowerCase().trim();

      const accessConditions: any[] = [];
      if (emailLower) {
        accessConditions.push({ 'customer.contactEmail': emailLower });
        accessConditions.push({ 'signingProcess.customerSigner.email': emailLower });
      }
      if (userObjId) {
        accessConditions.push({ customerUserId: userObjId });
        accessConditions.push({ createdByUserId: userObjId });
        accessConditions.push({ customerUserId: params.userId });
        accessConditions.push({ createdByUserId: params.userId });
      }
      const userOrgId = await this.resolveUserOrganizationId({ userId: params.userId });
      if (userOrgId) {
        accessConditions.push({ organizationId: userOrgId });
        if (Types.ObjectId.isValid(userOrgId)) {
          accessConditions.push({ organizationId: new Types.ObjectId(userOrgId) });
        }
      }

      if (accessConditions.length > 0) {
        // Hide contracts that have not been dispatched yet, unless the viewer created them.
        const ownCreated: any[] = [{ createdByUserId: params.userId }];
        if (userObjId) ownCreated.push({ createdByUserId: userObjId });
        filter.$and = [
          { $or: accessConditions },
          { $or: [{ lifecycleStatus: { $nin: CUSTOMER_HIDDEN_LIFECYCLES } }, ...ownCreated] },
        ];
      } else {
        filter._id = new Types.ObjectId('000000000000000000000000');
      }
      return filter;
    }

    if (params.organizationId && Types.ObjectId.isValid(params.organizationId)) {
      filter.$or = [
        { organizationId: new Types.ObjectId(params.organizationId) },
        { organizationId: params.organizationId },
      ];
      return filter;
    }

    // Unauthenticated: never expose any enterprise contracts
    filter._id = new Types.ObjectId('000000000000000000000000');
    return filter;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. MULTI-STEP CONTRACT CREATION (STEPS 1-6)
  // ─────────────────────────────────────────────────────────────────────────────
  async createContract(
    dto: CreateEnterpriseContractDto,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Sales or Admin staff can create enterprise contracts.');
    }
    const now = new Date();
    if (dto.billingTerms && this.config?.get<boolean>('CONTRACT_PAYMENT_NEW_TERMS_ENABLED') === false) {
      throw new ConflictException('Creation of new payment schedules is paused.');
    }

    const incomingRequestId = (dto as any).createRequestId || (dto as any).requestId;
    if (typeof incomingRequestId === 'string' && incomingRequestId.trim()) {
      const existingByReq = await this.contractsCol.findOne(
        { createRequestId: incomingRequestId.trim() },
        {
          projection: {
            'parties.provider.signatureImageUrl': 0,
            'parties.provider.signatureImage': 0,
            'parties.provider.companySealUrl': 0,
            'parties.provider.officialSealImage': 0,
            'signingProcess.alsmSignatureImage': 0,
            'signingProcess.alsmOfficialSealImage': 0,
            'signingProcess.alsmSigner.signatureImageUrl': 0,
            'signingProcess.alsmSigner.signatureImage': 0,
            'signingProcess.alsmSigner.companySealUrl': 0,
            'signingProcess.alsmSigner.officialSealImage': 0,
          },
        },
      );
      if (existingByReq) {
        return await this.mapFullContract(existingByReq);
      }
    }

    const year = now.getUTCFullYear();
    const randomSuffix = randomUUID().replace(/-/g, '').slice(0, 4).toUpperCase();
    const contractNumber = `ALSM-CTR-${year}-${randomSuffix}`;

    const [organization, activeProviderProfile, receivingBank, existingLeadContract] = await Promise.all([
      Types.ObjectId.isValid(dto.organizationId)
        ? this.orgsCol.findOne({ _id: new Types.ObjectId(dto.organizationId) })
        : Promise.resolve(null),
      this.connection.db!.collection('provider_company_profiles').findOne({ isActive: true }),
      this.invoicePayments?.details(0, 'VND', contractNumber) ?? Promise.resolve(undefined),
      dto.leadId && Types.ObjectId.isValid(dto.leadId)
        ? this.contractsCol.findOne(
            {
              leadId: new Types.ObjectId(dto.leadId),
              lifecycleStatus: {
                $in: ['DRAFT', 'INTERNAL_REVIEW', 'CHANGES_REQUESTED', 'READY_FOR_SIGNATURE', 'SENT_TO_CUSTOMER'],
              },
            },
            { projection: { contractNumber: 1, lifecycleStatus: 1 } },
          )
        : Promise.resolve(null),
    ]);
    if (existingLeadContract) {
      throw new ConflictException(
        `A contract (${existingLeadContract.contractNumber}) for this CRM Lead is already in progress (${existingLeadContract.lifecycleStatus}).`,
      );
    }
    if (!organization) {
      throw new BadRequestException({
        code: 'CONTRACT_ORGANIZATION_NOT_FOUND',
        message: 'Select an existing workspace before creating the contract.',
      });
    }
    const orgName = organization.name || dto.customer.companyName;

    // Compute Commercial Figures
    const subtotal = dto.commercialTerms.totalValue || 0;
    const discountRate = (dto.commercialTerms.discountPercent || 0) / 100;
    const discountAmount = Math.round(subtotal * discountRate);
    const afterDiscount = subtotal - discountAmount;
    const vatRate = (dto.commercialTerms.vatRate || 10) / 100;
    const vatAmount = Math.round(afterDiscount * vatRate);
    const finalTotal = dto.billingTerms
      ? this.scheduledCommercialTotals(subtotal, dto.commercialTerms.discountPercent ?? 0, dto.commercialTerms.vatRate ?? 10).totalValue
      : afterDiscount + vatAmount;

    // Default Milestones if not provided
    const milestones =
      dto.milestones && dto.milestones.length > 0
        ? dto.milestones
        : this.generateDefaultMilestones(dto.serviceMode, dto.effectiveDate, dto.endDate);

    const billingTerms = dto.billingTerms && buildPaymentSchedule(dto.billingTerms, finalTotal,
      dto.commercialTerms.currency || 'VND', dto.effectiveDate, dto.endDate, milestones.length);
    const scheduledTotals = billingTerms ? this.scheduledCommercialTotals(
      subtotal, dto.commercialTerms.discountPercent ?? 0, dto.commercialTerms.vatRate ?? 10,
    ) : undefined;

    // Default Clauses: Map all 15 pre-approved legal articles if not explicitly provided
    const clauses =
      dto.clauses && dto.clauses.length > 0 ? dto.clauses : DEFAULT_LEGAL_CLAUSES;

    // Cryptographic Content Fingerprint
    const documentFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          contractNumber,
          customer: dto.customer,
          scope: dto.scope,
          finalTotal,
          effectiveDate: dto.effectiveDate,
          endDate: dto.endDate,
          ...(billingTerms ? { billingTerms } : {}),
        }),
      )
      .digest('hex');

    // Resolve Provider Legal Information from DB Company Profile
    let providerProfile = activeProviderProfile;
    if (!providerProfile) {
      providerProfile = await this.connection.db!.collection('provider_company_profiles').findOne({}, { sort: { version: -1 } });
    }

    const providerLegalName =
      providerProfile?.legalName || 'CÔNG TY CỔ PHẦN CÔNG NGHỆ HIỆN ĐẠI HÓA PHẦN MỀM ALSM';
    const providerTaxId = providerProfile?.taxId || '0110892345';
    const providerAddress =
      providerProfile?.registeredAddress ||
      'Tầng 12, Tòa nhà Keangnam Landmark 72, Đường Phạm Hùng, Phường Mễ Trì, Quận Nam Từ Liêm, TP. Hà Nội, Việt Nam';
    const providerRepName =
      providerProfile?.representativeName || providerProfile?.signatoryConfig?.signerName || 'Nguyễn Hữu Dũng';
    const providerRepTitle =
      providerProfile?.representativeTitle || providerProfile?.signatoryConfig?.signerTitle || 'Tổng Giám Đốc';
    const providerEmail =
      providerProfile?.contactEmail || providerProfile?.signatoryConfig?.signerEmail || 'contracts@alsm.io';
    const providerPhone = providerProfile?.contactPhone || '+84 24 7300 8899';
    const providerBankName = receivingBank?.status === 'READY' ? receivingBank.bankName : '';
    const providerBankAccount =
      receivingBank?.status === 'READY' ? receivingBank.accountNumber : '';
    const providerBankHolder = receivingBank?.status === 'READY' ? receivingBank.accountName : '';
    const providerLogo = providerProfile?.companyLogo || '/assets/logo.png';
    const providerVersion = providerProfile?.version || 1;

    const sigConfig = providerProfile?.signatoryConfig;
    const providerSignerName = sigConfig?.signerName || providerRepName;
    const providerSignerTitle = sigConfig?.signerTitle || providerRepTitle;
    const providerSignerEmail = sigConfig?.signerEmail || providerEmail;
    const providerCertSerial = sigConfig?.certificateSerialNumber || 'VNPT-ECA-ALSM-01';
    const providerCaProvider = sigConfig?.digitalCertificateProvider || 'VNPT-CA';
    const providerSignatureImage = sigConfig?.signatureImageUrl || '';
    const providerCompanySeal = sigConfig?.companySealUrl || '';
    const providerStampPosition = sigConfig?.stampPosition || 'side_by_side';
    // ALSM company provider signature is always pre-signed upfront when creating contracts
    const alsmSignerObj = {
      name: providerSignerName || 'Nguyễn Gia Khánh',
      title: providerSignerTitle || 'Tổng Giám Đốc',
      email: providerSignerEmail || 'contracts@alsm.io',
      signedAt: now.toISOString(),
      signatureHash: createHash('sha256')
        .update(`${contractNumber}-ALSM-${providerSignerEmail || 'contracts@alsm.io'}-${now.toISOString()}`)
        .digest('hex'),
      certificateReference: providerCertSerial || 'VNPT-ECA-ALSM-01',
      certificateProvider: providerCaProvider || 'VNPT-CA',
      signatureImageUrl: providerSignatureImage,
      companySealUrl: providerCompanySeal,
      stampPosition: providerStampPosition || 'side_by_side',
      authMethod: 'VNPT Cloud CA HSM Hardware Token',
    };

    // Resolve Customer Organization Legal Profile from the already-fetched organization document
    const orgDoc: any = organization;
    const orgLegal = orgDoc?.legalProfile;
    const customerLegalName = orgLegal?.legalCompanyName || dto.customer.companyName || orgDoc?.name;
    const customerTaxId = orgLegal?.taxId || dto.customer.taxId;
    const customerAddress = orgLegal?.registeredAddress || dto.customer.businessAddress;
    const customerRepName = orgLegal?.legalRepresentative || dto.customer.representativeName;
    const customerRepTitle = orgLegal?.representativeTitle || dto.customer.representativeTitle;
    const customerEmail = orgLegal?.contactEmail || dto.customer.contactEmail || orgDoc?.contactEmail;
    const customerPhone = orgLegal?.contactPhone || dto.customer.contactPhone || '';
    const customerEmailLower = (customerEmail || '').toLowerCase().trim();
    const matchedCustomerUser = customerEmailLower && this.usersCol
      ? await this.usersCol.findOne(
          { email: customerEmailLower },
          { projection: { _id: 1 } },
        )
      : null;

    const defaultBankInfo =
      receivingBank?.status === 'READY'
        ? providerBankName +
        ' — Số tài khoản: ' +
        providerBankAccount +
        ' (' +
        providerBankHolder +
        ')'
        : 'Chờ xác nhận thông tin ngân hàng bởi quản trị viên';

    // Validate Statutory & Commercial Data Completeness
    const validation = EnterpriseContractValidator.validate({
      customer: {
        ...dto.customer,
        companyName: customerLegalName,
        taxId: customerTaxId,
        businessAddress: customerAddress,
        representativeName: customerRepName,
        representativeTitle: customerRepTitle,
        contactEmail: customerEmail,
      },
      commercialTerms: { totalValue: finalTotal, vatRate: dto.commercialTerms.vatRate },
      effectiveDate: dto.effectiveDate,
      endDate: dto.endDate,
      scope: dto.scope,
    });

    const contractDoc: any = {
      _id: new Types.ObjectId(),
      contractNumber,
      title: dto.title,
      serviceMode: dto.serviceMode,
      contractType: dto.contractType,
      organizationId: organization._id,
      organizationName: orgName,
      ...(matchedCustomerUser?._id ? { customerUserId: matchedCustomerUser._id } : {}),
      leadId:
        dto.leadId && Types.ObjectId.isValid(dto.leadId)
          ? new Types.ObjectId(dto.leadId)
          : undefined,
      plan: dto.planTier,
      effectiveDate: dto.effectiveDate,
      endDate: dto.endDate,
      lifecycleStatus: 'DRAFT',
      reviewStatus: validation.isValid ? 'NOT_SUBMITTED' : 'NEEDS_INFORMATION',
      activationStatus: 'NOT_ELIGIBLE',
      status: 'DRAFT',
      validationResult: {
        isValid: validation.isValid,
        canIssueOfficialContract: validation.canIssueOfficialContract,
        status: validation.status,
        errors: validation.errors,
        warnings: validation.warnings,
        summaryVi: validation.summaryVi,
      },
      customer: {
        companyName: customerLegalName,
        taxId: customerTaxId,
        businessAddress: customerAddress,
        representativeName: customerRepName,
        representativeTitle: customerRepTitle,
        contactEmail: customerEmail,
        contactPhone: customerPhone,
        powerOfAttorneyRef: dto.customer.powerOfAttorneyRef || '',
      },
      parties: {
        provider: {
          legalName: providerLegalName,
          brandName: 'ALSM Enterprise Platform',
          taxId: providerTaxId,
          headquarters: providerAddress,
          registeredAddress: providerAddress,
          signatoryName: providerSignerName,
          representativeName: providerRepName,
          signatoryTitle: providerSignerTitle,
          representativeTitle: providerRepTitle,
          contactEmail: providerEmail,
          contactPhone: providerPhone,
          bankName: providerBankName,
          bankAccountNumber: providerBankAccount,
          bankAccountHolder: providerBankHolder,
          companyLogo: providerLogo,
          profileVersion: providerVersion,
          signatureImageUrl: providerSignatureImage,
          signatureImage: providerSignatureImage,
          companySealUrl: providerCompanySeal,
          officialSealImage: providerCompanySeal,
          stampPosition: providerStampPosition,
          digitalCertificateProvider: providerCaProvider,
          certificateSerialNumber: providerCertSerial,
          snapshotTimestamp: new Date(),
        },
        customer: {
          legalName: customerLegalName,
          taxId: customerTaxId,
          businessAddress: customerAddress,
          registeredAddress: customerAddress,
          signatoryName: customerRepName,
          representativeName: customerRepName,
          signatoryTitle: customerRepTitle,
          representativeTitle: customerRepTitle,
          contactEmail: customerEmail,
          verificationStatus: orgLegal?.verificationStatus || 'UNVERIFIED',
          dataSource: orgLegal?.dataSource || 'MANUAL_ENTRY',
          snapshotTimestamp: new Date(),
        },
      },
      scope: {
        screensQuota: dto.scope.screensQuota || 100,
        programsQuota: dto.scope.programsQuota || 50,
        storageGb: dto.scope.storageGb || 20,
        targetTechnology:
          dto.scope.targetTechnology || 'React 19 + TypeScript + Spring Boot 3 Java 21',
        sourceCodeType: dto.scope.sourceCodeType || 'IBM 3270 BMS / AS400 DSPF & COBOL Logic',
        supportTier: dto.scope.supportTier || 'Enterprise Premium SLA (4h)',
        slaCommitment: dto.scope.slaCommitment || '99.9% Uptime with Deterministic AST Validation',
        deliverables: dto.scope.deliverables || [
          'Synthesized React 19 UI component repository with Tailwind styles',
          'Spring Boot 3 Java DTO contracts and JPA entities',
          'AST semantic equivalence & rule verification dossier',
          'Deployment architecture blueprint and migration runbook',
        ],
      },
      usedScreens: 0,
      maxScreens: dto.scope.screensQuota || 100,
      remainingScreens: dto.scope.screensQuota || 100,
      commercialTerms: {
        subtotal,
        discountPercent: dto.commercialTerms.discountPercent || 0,
        discountAmount: scheduledTotals?.discountAmount ?? discountAmount,
        vatRate: scheduledTotals?.vatRate ?? (dto.commercialTerms.vatRate || 10),
        vatAmount: scheduledTotals?.vatAmount ?? vatAmount,
        totalValue: finalTotal,
        currency: dto.commercialTerms.currency || 'VND',
        paymentStructure: dto.commercialTerms.paymentStructure || 'MILESTONE_BASED',
        bankAccountInfo: defaultBankInfo,
        paymentTermsDays:
          dto.commercialTerms.paymentTermsDays || 'Net 15 days upon milestone invoice',
      },
      ...(billingTerms ? { billingTerms } : {}),
      totalValue: finalTotal,
      currency: dto.commercialTerms.currency || 'VND',
      clauses,
      milestones,
      paymentSchedule: this.generatePaymentSchedule(
        milestones,
        finalTotal,
        dto.commercialTerms.currency || 'VND',
      ),
      signingProcess: {
        providerSigningStatus: 'SIGNED',
        customerSigningStatus: 'NOT_SIGNED',
        providerName: providerCaProvider,
        documentSha256: documentFingerprint,
        alsmSigner: alsmSignerObj,
        alsmSignatureImage: providerSignatureImage,
        alsmOfficialSealImage: providerCompanySeal,
        alsmStampPosition: providerStampPosition,
        customerSigner: null,
      },
      amendments: [],
      renewals: [],
      auditTrail: [
        {
          id: randomUUID(),
          action: 'CONTRACT_DRAFT_CREATED',
          actorUserId,
          actorName: 'Enterprise Sales Architect',
          timestamp: now.toISOString(),
          details: `Contract draft ${contractNumber} initialized for ${dto.customer.companyName}.${validation.isValid ? '' : ' Marked NEEDS_INFORMATION pending statutory validation.'}`,
        },
      ],
      createdByUserId: Types.ObjectId.isValid(actorUserId)
        ? new Types.ObjectId(actorUserId)
        : actorUserId,
      createRequestId: (dto as any).createRequestId || (dto as any).requestId || randomUUID(),
      createRequestFingerprint: documentFingerprint,
      revision: 1,
      currentVersionId: new Types.ObjectId(),
      providerCompletionStatus: 'NOT_STARTED',
      archiveStatus: 'NOT_STARTED',
      customerDecision: 'NONE',
      createdAt: now,
      updatedAt: now,
    };

    await this.contractsCol.insertOne(contractDoc);
    // Strip heavy Base64 signature/seal images from the creation response payload
    const responseDoc = {
      ...contractDoc,
      parties: {
        ...contractDoc.parties,
        provider: {
          ...contractDoc.parties.provider,
          signatureImageUrl: undefined,
          signatureImage: undefined,
          companySealUrl: undefined,
          officialSealImage: undefined,
        },
      },
      signingProcess: {
        ...contractDoc.signingProcess,
        alsmSignatureImage: undefined,
        alsmOfficialSealImage: undefined,
        alsmSigner: contractDoc.signingProcess?.alsmSigner
          ? {
              ...contractDoc.signingProcess.alsmSigner,
              signatureImageUrl: undefined,
              companySealUrl: undefined,
            }
          : undefined,
      },
    };
    return await this.mapFullContract(responseDoc);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 5. UPDATE CONTRACT DRAFT
  // ─────────────────────────────────────────────────────────────────────────────
  private scheduledCommercialTotals(subtotal: number, discountPercent: number, vatRate: number) {
    if (!isVnd(subtotal)) throw new BadRequestException('Contract subtotal must be whole VND.');
    const discountAmount = roundPercentVnd(subtotal, discountPercent);
    const vatAmount = roundPercentVnd(subtotal - discountAmount, vatRate);
    return { subtotal, discountPercent, discountAmount, vatRate, vatAmount, totalValue: subtotal - discountAmount + vatAmount };
  }

  async updateContract(
    contractId: string,
    updates: Partial<CreateEnterpriseContractDto>,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Sales or Admin staff can update enterprise contracts.');
    }
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          'parties.provider.signatureImageUrl': 0,
          'parties.provider.signatureImage': 0,
          'parties.provider.companySealUrl': 0,
          'parties.provider.officialSealImage': 0,
          'signingProcess.alsmSignatureImage': 0,
          'signingProcess.alsmOfficialSealImage': 0,
          'signingProcess.alsmSigner.signatureImageUrl': 0,
          'signingProcess.alsmSigner.signatureImage': 0,
          'signingProcess.alsmSigner.companySealUrl': 0,
          'signingProcess.alsmSigner.officialSealImage': 0,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    if (contract.signedBillingTerms || !['DRAFT', 'CHANGES_REQUESTED'].includes(contract.lifecycleStatus)) {
      throw new BadRequestException('Only drafts or contracts with requested changes can be edited.');
    }

    const now = new Date();
    const setFields: any = { updatedAt: now };

    if (updates.title) setFields.title = updates.title;
    if (updates.effectiveDate) setFields.effectiveDate = updates.effectiveDate;
    if (updates.endDate) setFields.endDate = updates.endDate;
    if (updates.scope) setFields.scope = { ...contract.scope, ...updates.scope };
    if (updates.clauses) setFields.clauses = updates.clauses;
    if (updates.milestones) setFields.milestones = updates.milestones;
    if (updates.billingTerms !== undefined) setFields.billingTerms = updates.billingTerms;
    if (updates.commercialTerms) {
      const subtotal = updates.commercialTerms.totalValue ?? contract.commercialTerms.subtotal;
      const discountRate = (updates.commercialTerms.discountPercent ?? contract.commercialTerms.discountPercent) / 100;
      const discountAmount = Math.round(subtotal * discountRate);
      const afterDiscount = subtotal - discountAmount;
      const vatRate = (updates.commercialTerms.vatRate ?? contract.commercialTerms.vatRate) / 100;
      const vatAmount = Math.round(afterDiscount * vatRate);
      const finalTotal = afterDiscount + vatAmount;

      setFields.commercialTerms = {
        ...contract.commercialTerms,
        ...updates.commercialTerms,
        subtotal,
        discountAmount,
        vatAmount,
        totalValue: finalTotal,
      };
      setFields.totalValue = finalTotal;
    }

    if (updates.billingTerms !== undefined || contract.billingTerms) {
      if (!contract.billingTerms && this.config?.get<boolean>('CONTRACT_PAYMENT_NEW_TERMS_ENABLED') === false) {
        throw new ConflictException('Creation of new payment schedules is paused.');
      }
      const commercial = { ...contract.commercialTerms, ...updates.commercialTerms };
      const totals = this.scheduledCommercialTotals(
        updates.commercialTerms?.totalValue ?? contract.commercialTerms.subtotal,
        commercial.discountPercent ?? 0, commercial.vatRate ?? 10,
      );
      setFields.commercialTerms = { ...commercial, ...totals };
      setFields.totalValue = totals.totalValue;
      setFields.currency = commercial.currency || 'VND';
      setFields.billingTerms = buildPaymentSchedule(updates.billingTerms ?? contract.billingTerms,
        totals.totalValue, setFields.currency, setFields.effectiveDate ?? contract.effectiveDate,
        setFields.endDate ?? contract.endDate, (setFields.milestones ?? contract.milestones ?? []).length);
      setFields['signingProcess.documentSha256'] = createHash('sha256').update(JSON.stringify({
        id: String(contract._id), customer: contract.customer, scope: setFields.scope ?? contract.scope,
        milestones: setFields.milestones ?? contract.milestones, terms: setFields.billingTerms,
        effectiveDate: setFields.effectiveDate ?? contract.effectiveDate, endDate: setFields.endDate ?? contract.endDate,
      })).digest('hex');
    }

    const auditEntry = {
      id: randomUUID(),
      action: 'CONTRACT_DRAFT_UPDATED',
      actorUserId,
      actorName: 'Authorized Editor',
      timestamp: now.toISOString(),
      details: 'Draft details, scope, or commercial terms updated.',
    };

    await this.contractsCol.updateOne(
      { _id: contract._id, lifecycleStatus: contract.lifecycleStatus, ...(contract.billingTerms ? { signedBillingTerms: { $exists: false } } : {}) },
      {
        $set: setFields,
        $push: { auditTrail: auditEntry } as any,
      },
    );

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 6. SUBMIT DRAFT FOR INTERNAL REVIEW (STEP 7)
  // ─────────────────────────────────────────────────────────────────────────────
  async submitForReview(
    contractId: string,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[]; organizationId?: string },
  ) {
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          lifecycleStatus: 1,
          reviewStatus: 1,
          status: 1,
          contractNumber: 1,
          createdBy: 1,
          assignedSalesId: 1,
          organizationId: 1,
          customerUserId: 1,
          createdByUserId: 1,
          customer: 1,
          commercialTerms: 1,
          effectiveDate: 1,
          endDate: 1,
          scope: 1,
          'parties.customer': 1,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');
    if (
      actor &&
      !(await this.isAuthorizedInternalActor(actor)) &&
      !(await this.hasCustomerContractOwnership(contract, actor))
    ) {
      throw new ForbiddenException('You are not authorized to submit this contract for review.');
    }

    if (contract.lifecycleStatus !== 'DRAFT' && contract.lifecycleStatus !== 'CHANGES_REQUESTED') {
      throw new BadRequestException('Contract is not in a submittable draft state.');
    }

    this.assertContractLegalReadiness(contract);

    const now = new Date();
    const auditEntry = {
      id: randomUUID(),
      action: 'CONTRACT_SUBMITTED_FOR_REVIEW',
      actorUserId,
      actorName: 'Account Executive',
      timestamp: now.toISOString(),
      details: 'Draft submitted to Legal & Management review queue.',
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          lifecycleStatus: 'INTERNAL_REVIEW',
          reviewStatus: 'PENDING',
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    // Platform Admins are the final approvers: their contracts skip the review queue and go
    // straight to the customer. Sales-created contracts still wait for Legal/Admin review.
    if (actor?.isPlatformAdmin) {
      await this.reviewContract(
        contractId,
        { action: 'APPROVE', reason: 'Auto-approved: created by Platform Administrator.' } as any,
        actorUserId,
        actor,
      );
      await this.sendToCustomer(contractId, actorUserId, actor);
    }

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 7. INTERNAL & LEGAL REVIEW DECISION (STEP 7)
  // ─────────────────────────────────────────────────────────────────────────────
  async reviewContract(
    contractId: string,
    dto: ReviewContractDto,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Legal or Admin reviewers can review contracts.');
    }
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          lifecycleStatus: 1,
          reviewStatus: 1,
          status: 1,
          contractNumber: 1,
          createdBy: 1,
          assignedSalesId: 1,
          organizationId: 1,
          customer: 1,
          commercialTerms: 1,
          effectiveDate: 1,
          endDate: 1,
          scope: 1,
          'parties.customer': 1,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    const now = new Date();
    let newLifecycle = contract.lifecycleStatus;
    let newReviewStatus = contract.reviewStatus;

    if (dto.action === 'APPROVE') {
      this.assertContractLegalReadiness(contract);
      newLifecycle = 'READY_FOR_SIGNATURE';
      newReviewStatus = 'APPROVED';
    } else if (dto.action === 'REQUEST_CHANGES') {
      newLifecycle = 'CHANGES_REQUESTED';
      newReviewStatus = 'CHANGES_REQUESTED';
    } else if (dto.action === 'REJECT') {
      newLifecycle = 'REJECTED';
      newReviewStatus = 'REJECTED';
    }

    const auditEntry = {
      id: randomUUID(),
      action: `CONTRACT_REVIEW_${dto.action}`,
      actorUserId,
      actorName: 'Legal Counsel / Management Approver',
      timestamp: now.toISOString(),
      details: `Review decision: ${dto.action}. Notes: ${dto.reason || 'None provided'}.`,
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          lifecycleStatus: newLifecycle,
          reviewStatus: newReviewStatus,
          reviewReason: dto.reason || '',
          reviewedAt: now,
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    const notifications = this.getNotificationsService();
    if (notifications) {
      const recipients = [contract.createdBy, contract.assignedSalesId].filter(
        (id): id is string => Boolean(id && id !== actorUserId),
      );
      if (recipients.length) {
        await notifications
          .createForUsers({
            recipientUserIds: recipients,
            type: `CONTRACT_REVIEW_${dto.action}`,
            category: 'CONTRACT_BILLING',
            organizationId: contract.organizationId ? String(contract.organizationId) : undefined,
            actorId: actorUserId,
            title: `Enterprise Contract ${dto.action.replace('_', ' ')}`,
            message: `Contract ${contract.contractNumber || contractId} moved to ${newLifecycle}.${dto.reason ? ` Notes: ${dto.reason}` : ''}`,
            resourceType: 'CONTRACT',
            resourceId: contractId,
            actionUrl: `/billing/contracts/${contractId}`,
            eventKey: `ctr-review-${contractId}-${dto.action}-${now.getTime()}`,
            metadata: { contractNumber: contract.contractNumber, status: newLifecycle },
          })
          .catch(() => {});
      }
    }

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 8. SEND CONTRACT TO CUSTOMER (STEP 8)
  // ─────────────────────────────────────────────────────────────────────────────
  async sendToCustomer(
    contractId: string,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Sales or Admin staff can dispatch contracts to customers.');
    }
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          lifecycleStatus: 1,
          contractNumber: 1,
          organizationId: 1,
          customer: 1,
          commercialTerms: 1,
          totalValue: 1,
          currency: 1,
          effectiveDate: 1,
          endDate: 1,
          scope: 1,
          billingTerms: 1,
          milestones: 1,
          'parties.customer': 1,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    if (contract.lifecycleStatus !== 'READY_FOR_SIGNATURE' && contract.lifecycleStatus !== 'ALSM_SIGNED') {
      throw new BadRequestException('Contract must be Approved before sending to customer.');
    }

    this.assertContractLegalReadiness(contract);
    if (contract.billingTerms) {
      buildPaymentSchedule(contract.billingTerms, contract.totalValue, contract.currency,
        contract.effectiveDate, contract.endDate, (contract.milestones ?? []).length);
    }

    const now = new Date();
    const token = randomUUID();
    const auditEntry = {
      id: randomUUID(),
      action: 'CONTRACT_SENT_TO_CUSTOMER',
      actorUserId,
      actorName: 'Enterprise Operations',
      timestamp: now.toISOString(),
      details: `Contract dispatched to customer (${contract.customer?.contactEmail || 'partner email'}). Signing invitation generated.`,
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          lifecycleStatus: 'SENT_TO_CUSTOMER',
          invitationToken: token,
          sentAt: now,
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    const notifications = this.getNotificationsService();
    if (notifications) {
      const orgIdStr = contract.organizationId ? String(contract.organizationId) : undefined;
      await Promise.all([
        orgIdStr
          ? notifications.createForOrganizationMembers({
              organizationId: orgIdStr,
              roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
              excludeUserIds: [actorUserId],
              type: 'CONTRACT_SENT_TO_CUSTOMER',
              category: 'CONTRACT_BILLING',
              actorId: actorUserId,
              title: 'Enterprise Contract Ready for Review & Signature',
              message: `Contract ${contract.contractNumber || contractId} has been dispatched to your organization for review and e-signing.`,
              resourceType: 'CONTRACT',
              resourceId: contractId,
              actionUrl: `/billing/contracts/${contractId}`,
              eventKey: `ctr-sent-org-${contractId}-${now.getTime()}`,
              metadata: { contractNumber: contract.contractNumber },
            })
          : Promise.resolve(0),
        contract.customer?.contactEmail
          ? notifications.createForEmails({
              recipientEmails: [contract.customer.contactEmail],
              type: 'CONTRACT_SENT_TO_CUSTOMER',
              category: 'CONTRACT_BILLING',
              organizationId: orgIdStr,
              actorId: actorUserId,
              title: 'Enterprise Contract Ready for Review & Signature',
              message: `Contract ${contract.contractNumber || contractId} is ready for your review and signature.`,
              resourceType: 'CONTRACT',
              resourceId: contractId,
              actionUrl: `/billing/contracts/${contractId}`,
              eventKey: `ctr-sent-email-${contractId}-${now.getTime()}`,
              metadata: { contractNumber: contract.contractNumber },
            })
          : Promise.resolve(0),
      ]).catch(() => {});
    }

    return {
      success: true,
      contractId,
      signingLink: `/contracts/${contractId}?invitationToken=${token}`,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 9. CUSTOMER DECISION (STEP 8)
  // ─────────────────────────────────────────────────────────────────────────────
  async customerDecision(
    contractId: string,
    dto: CustomerDecisionDto,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[]; organizationId?: string },
  ) {
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          'parties.provider.signatureImageUrl': 0,
          'parties.provider.signatureImage': 0,
          'parties.provider.companySealUrl': 0,
          'parties.provider.officialSealImage': 0,
          'signingProcess.alsmSignatureImage': 0,
          'signingProcess.alsmOfficialSealImage': 0,
          'signingProcess.alsmSigner.signatureImageUrl': 0,
          'signingProcess.alsmSigner.signatureImage': 0,
          'signingProcess.alsmSigner.companySealUrl': 0,
          'signingProcess.alsmSigner.officialSealImage': 0,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');
    if (
      actor &&
      !(await this.isAuthorizedInternalActor(actor)) &&
      !(await this.hasCustomerContractOwnership(contract, actor))
    ) {
      throw new ForbiddenException('You are not authorized to record a decision on this contract.');
    }

    const now = new Date();
    let newLifecycle = contract.lifecycleStatus;

    if (dto.action === 'ACCEPT') {
      newLifecycle = 'CUSTOMER_VIEWED';
    } else if (dto.action === 'REQUEST_CHANGES') {
      newLifecycle = 'CHANGES_REQUESTED';
    } else if (dto.action === 'DECLINE') {
      newLifecycle = 'REJECTED';
    }

    const auditEntry = {
      id: randomUUID(),
      action: `CUSTOMER_DECISION_${dto.action}`,
      actorUserId,
      actorName: contract.customer?.representativeName || 'Customer Signer',
      timestamp: now.toISOString(),
      details: `Customer decision: ${dto.action}. Comments: ${dto.comments || 'No comment'}`,
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          lifecycleStatus: newLifecycle,
          customerDecision: dto.action,
          customerDecisionReason: dto.comments || '',
          customerDecisionAt: now,
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    const notifications = this.getNotificationsService();
    if (notifications) {
      const salesRecipients = [contract.createdBy, contract.assignedSalesId].filter(
        (id): id is string => Boolean(id && id !== actorUserId),
      );
      if (salesRecipients.length) {
        await notifications
          .createForUsers({
            recipientUserIds: salesRecipients,
            type: `CONTRACT_CUSTOMER_${dto.action}`,
            category: 'CONTRACT_BILLING',
            organizationId: contract.organizationId ? String(contract.organizationId) : undefined,
            actorId: actorUserId,
            title: `Customer Contract Decision: ${dto.action.replace('_', ' ')}`,
            message: `Customer responded "${dto.action}" on contract ${contract.contractNumber || contractId}.`,
            resourceType: 'CONTRACT',
            resourceId: contractId,
            actionUrl: `/sales/contracts/${contractId}`,
            eventKey: `ctr-cust-decision-${contractId}-${dto.action}-${now.getTime()}`,
            metadata: { contractNumber: contract.contractNumber, decision: dto.action },
          })
          .catch(() => {});
      }
    }

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 10. ELECTRONIC SIGNING (STEP 9)
  // ─────────────────────────────────────────────────────────────────────────────
  async requestCustomerSigningOtp(
    contractId: string,
    actor?: {
      userId?: string;
      email?: string;
      isPlatformAdmin?: boolean;
      roles?: string[];
      organizationId?: string;
    },
  ): Promise<{
    sent: boolean;
    channel: 'SMS' | 'EMAIL';
    maskedTarget: string;
    registeredPhone?: string;
    retryAfterSeconds: number;
    expiresInSeconds: number;
  }> {
    if (!actor?.userId) {
      throw new ForbiddenException('Contract signer identity must be authenticated.');
    }
    if (!Types.ObjectId.isValid(contractId)) {
      throw new NotFoundException('Contract not found.');
    }

    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          'parties.provider.signatureImageUrl': 0,
          'parties.provider.signatureImage': 0,
          'parties.provider.companySealUrl': 0,
          'parties.provider.officialSealImage': 0,
          'signingProcess.alsmSignatureImage': 0,
          'signingProcess.alsmOfficialSealImage': 0,
          'signingProcess.alsmSigner.signatureImageUrl': 0,
          'signingProcess.alsmSigner.signatureImage': 0,
          'signingProcess.alsmSigner.companySealUrl': 0,
          'signingProcess.alsmSigner.officialSealImage': 0,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    const ownsContract = await this.hasCustomerContractOwnership(contract, actor);
    if (!ownsContract) {
      throw new ForbiddenException('You do not have permission to sign this contract.');
    }
    if (contract.signingProcess?.customerSigningStatus === 'SIGNED') {
      throw new BadRequestException('This contract has already been signed by the customer.');
    }

    const validation = EnterpriseContractValidator.validate(contract);
    if (!validation.canIssueOfficialContract) {
      throw new BadRequestException({
        code: 'CONTRACT_LEGAL_INFO_INCOMPLETE',
        message: 'The contract does not yet contain valid legal information for the customer or its representative to sign officially.',
        errors: validation.errors,
      });
    }

    let orgDoc: any = null;
    if (contract.organizationId && Types.ObjectId.isValid(String(contract.organizationId))) {
      orgDoc = await this.orgsCol.findOne(
        { _id: new Types.ObjectId(String(contract.organizationId)) },
        { projection: { contactPhone: 1, 'legalProfile.contactPhone': 1 } },
      );
    }

    const rawPhone =
      contract.customer?.contactPhone ||
      contract.parties?.customer?.contactPhone ||
      orgDoc?.legalProfile?.contactPhone ||
      orgDoc?.contactPhone;
    const normalizedPhone = this.normalizeVietnamesePhone(rawPhone);

    const targetEmail = String(
      contract.customer?.contactEmail ||
        contract.parties?.customer?.contactEmail ||
        actor.email ||
        '',
    )
      .trim()
      .toLowerCase();

    const smsProvider = (
      this.config?.get<string>('SMS_PROVIDER') ||
      process.env.SMS_PROVIDER ||
      'DISABLED'
    )
      .trim()
      .toUpperCase();

    const now = new Date();
    const ttlSeconds = 300;
    const cooldownSeconds = 60;

    if (smsProvider !== 'DISABLED' && this.phoneVerification && normalizedPhone) {
      const res = await this.phoneVerification.requestOtp(actor.userId, normalizedPhone);
      if (res.sent) {
        await this.signingOtpsCol.updateMany(
          { contractId: String(contract._id), userId: actor.userId, consumedAt: null },
          { $set: { consumedAt: now } },
        );
        await this.signingOtpsCol.insertOne({
          contractId: String(contract._id),
          userId: actor.userId,
          channel: 'SMS',
          target: normalizedPhone,
          failedAttempts: 0,
          expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
          consumedAt: null,
          createdAt: now,
        });
      }
      return {
        sent: res.sent,
        channel: 'SMS',
        maskedTarget: this.maskPhone(normalizedPhone),
        retryAfterSeconds: res.retryAfterSeconds,
        expiresInSeconds: ttlSeconds,
      };
    }

    if (!targetEmail || !this.mailService) {
      throw new ServiceUnavailableException({
        code: 'CONTRACT_OTP_DELIVERY_UNAVAILABLE',
        message: 'No SMS or email gateway is configured to deliver the signing OTP.',
      });
    }

    const latest = await this.signingOtpsCol.findOne(
      { contractId: String(contract._id), userId: actor.userId, channel: 'EMAIL', consumedAt: null },
      { sort: { createdAt: -1 } },
    );
    if (latest?.createdAt && now.getTime() - new Date(latest.createdAt).getTime() < cooldownSeconds * 1000) {
      const retryAfterSeconds = Math.ceil(
        (cooldownSeconds * 1000 - (now.getTime() - new Date(latest.createdAt).getTime())) / 1000,
      );
      return {
        sent: false,
        channel: 'EMAIL',
        maskedTarget: this.maskEmail(targetEmail),
        ...(normalizedPhone ? { registeredPhone: this.maskPhone(normalizedPhone) } : {}),
        retryAfterSeconds,
        expiresInSeconds: ttlSeconds,
      };
    }

    const code = randomInt(100_000, 1_000_000).toString();
    const [codeHash] = await Promise.all([
      bcrypt.hash(code, 10),
      this.signingOtpsCol.updateMany(
        { contractId: String(contract._id), userId: actor.userId, consumedAt: null },
        { $set: { consumedAt: now } },
      ),
    ]);
    await this.signingOtpsCol.insertOne({
      contractId: String(contract._id),
      userId: actor.userId,
      channel: 'EMAIL',
      target: targetEmail,
      codeHash,
      failedAttempts: 0,
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
      consumedAt: null,
      createdAt: now,
    });

    try {
      await this.mailService.sendContractSigningOtpEmail({
        to: targetEmail,
        customerName:
          contract.customer?.representativeName ||
          contract.customer?.companyName ||
          'Valued Customer',
        contractNumber: contract.contractNumber,
        code,
        expiresMinutes: 5,
      });
    } catch (mailErr: any) {
      this.logger.error(
        `Failed to deliver contract signing OTP email to ${targetEmail} for contract ${contract.contractNumber}: ${mailErr?.message || mailErr}`,
      );
      await this.signingOtpsCol.updateMany(
        { contractId: String(contract._id), userId: actor.userId, consumedAt: null },
        { $set: { consumedAt: new Date() } },
      );
      throw new ServiceUnavailableException({
        code: 'CONTRACT_OTP_DELIVERY_FAILED',
        message: mailErr?.message || 'Unable to send the contract signing OTP.',
      });
    }

    return {
      sent: true,
      channel: 'EMAIL',
      maskedTarget: this.maskEmail(targetEmail),
      ...(normalizedPhone ? { registeredPhone: this.maskPhone(normalizedPhone) } : {}),
      retryAfterSeconds: cooldownSeconds,
      expiresInSeconds: ttlSeconds,
    };
  }

  async signContract(
    contractId: string,
    dto: SignContractDto,
    ipAddress: string = '127.0.0.1',
    actor?: {
      userId?: string;
      email?: string;
      isPlatformAdmin?: boolean;
      roles?: string[];
      organizationId?: string;
    },
  ) {
    if (!actor || (!actor.userId && !actor.email)) {
      throw new ForbiddenException('Contract signer identity must be authenticated.');
    }

    if (!Types.ObjectId.isValid(contractId)) {
      throw new NotFoundException('Contract not found.');
    }

    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          'parties.provider.signatureImageUrl': 0,
          'parties.provider.signatureImage': 0,
          'parties.provider.companySealUrl': 0,
          'parties.provider.officialSealImage': 0,
          'signingProcess.alsmSignatureImage': 0,
          'signingProcess.alsmOfficialSealImage': 0,
          'signingProcess.alsmSigner.signatureImageUrl': 0,
          'signingProcess.alsmSigner.signatureImage': 0,
          'signingProcess.alsmSigner.companySealUrl': 0,
          'signingProcess.alsmSigner.officialSealImage': 0,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    const isAlsm = dto.signerRole === 'ALSM_PROVIDER';

    if (isAlsm) {
      if (!this.isInternalProviderActor(actor)) {
        throw new ForbiddenException('You do not have permission to sign this contract as an ALSM representative.');
      }
    } else {
      const ownsContract = await this.hasCustomerContractOwnership(contract, actor);
      if (!ownsContract) {
        throw new ForbiddenException('You do not have permission to sign this contract.');
      }
      if (!this.isVisibleToCustomer(contract, actor)) {
        throw new BadRequestException('This contract has not been sent to you for signature yet.');
      }
    }

    let billingSignerUserId = contract.billingSignerUserId;
    if (contract.billingTerms) {
      if (!isAlsm) {
        const signer = await this.requirePaymentActor(actor.userId ?? '');
        const email = String(signer.email ?? '').trim().toLowerCase();
        const expected = String(contract.customer?.contactEmail ?? '').trim().toLowerCase();
        if (!email || email !== expected || (dto.signerEmail && dto.signerEmail.trim().toLowerCase() !== email) ||
          (contract.customerUserId && String(contract.customerUserId) !== actor.userId)) {
          throw new ForbiddenException('The verified contract customer must sign the payment schedule.');
        }
        billingSignerUserId = actor.userId;
      }
      if (contract.signedBillingTerms) return this.getContractDetail(contractId, undefined, { includeMedia: false });
      if (!['SENT_TO_CUSTOMER', 'CUSTOMER_SIGNED', 'ALSM_SIGNED', 'CUSTOMER_VIEWED'].includes(contract.lifecycleStatus)) {
        throw new BadRequestException('Send the approved contract to the customer before signing.');
      }
    }

    // Synchronize latest organization legal profile & authorized signatory credentials before validation
    if (!isAlsm) {
      if (!contract.customer) contract.customer = {};
      if (!contract.parties) contract.parties = {};
      if (!contract.parties.customer) contract.parties.customer = {};

      if (contract.organizationId && this.connection?.db) {
        const orgFilterId = Types.ObjectId.isValid(contract.organizationId)
          ? new Types.ObjectId(contract.organizationId)
          : contract.organizationId;
        const orgDoc = await this.connection.db.collection('organizations').findOne(
          { _id: orgFilterId as any },
          { projection: { name: 1, legalProfile: 1 } },
        );
        const orgLegal = orgDoc?.legalProfile;
        if (orgLegal) {
          if (!contract.customer.companyName && (orgLegal.legalCompanyName || orgDoc?.name)) {
            contract.customer.companyName = orgLegal.legalCompanyName || orgDoc.name;
          }
          if (!contract.customer.taxId && orgLegal.taxId) {
            contract.customer.taxId = orgLegal.taxId;
          }
          if (
            (!contract.customer.businessAddress || contract.customer.businessAddress.trim().length < 5) &&
            orgLegal.registeredAddress
          ) {
            contract.customer.businessAddress = orgLegal.registeredAddress;
          }
        }
      }

      if (dto.signerName) {
        contract.customer.representativeName = dto.signerName.trim();
        contract.parties.customer.signatoryName = dto.signerName.trim();
        contract.parties.customer.representativeName = dto.signerName.trim();
      }
      if (dto.signerTitle) {
        contract.customer.representativeTitle = dto.signerTitle.trim();
        contract.parties.customer.signatoryTitle = dto.signerTitle.trim();
        contract.parties.customer.representativeTitle = dto.signerTitle.trim();
      }
      if (dto.signerEmail) {
        contract.customer.contactEmail = dto.signerEmail.trim();
        contract.parties.customer.contactEmail = dto.signerEmail.trim();
      }
    }

    // Statutory Legal Data Validation before allowing electronic signature
    this.assertContractLegalReadiness(
      contract,
      'The contract does not yet contain valid legal information for the customer or its representative to sign officially.',
    );

    const now = new Date();
    let otpVerifiedChannel: 'SMS' | 'EMAIL' | undefined;
    if (!isAlsm && actor.userId) {
      const otpsCol = this.signingOtpsCol;
      const activeChallenge =
        typeof otpsCol?.findOne === 'function'
          ? await otpsCol.findOne(
              { contractId: String(contract._id), userId: actor.userId, consumedAt: null },
              { sort: { createdAt: -1 } },
            )
          : null;
      const otpCode = typeof dto.otpCode === 'string' ? dto.otpCode.trim() : '';
      const requireOtp = Boolean((dto as any).requireOtp || otpCode || activeChallenge);

      if (requireOtp) {
        if (!/^\d{6}$/.test(otpCode)) {
          throw new BadRequestException({
            code: 'CONTRACT_OTP_REQUIRED',
            message: 'Please enter the full 6-digit OTP to confirm contract signing.',
          });
        }
        if (!activeChallenge) {
          throw new BadRequestException({
            code: 'CONTRACT_OTP_NOT_FOUND',
            message: 'The OTP does not exist or has already been used. Please request a new OTP.',
          });
        }
        if (new Date(activeChallenge.expiresAt).getTime() <= now.getTime()) {
          throw new BadRequestException({
            code: 'CONTRACT_OTP_EXPIRED',
            message: 'The OTP has expired (after 5 minutes). Please request a new OTP.',
          });
        }

        if (activeChallenge.channel === 'SMS') {
          if (!this.phoneVerification) {
            throw new ServiceUnavailableException({
              code: 'SMS_PROVIDER_NOT_CONFIGURED',
              message: 'SMS OTP verification is currently unavailable.',
            });
          }
          await this.phoneVerification.verifyOtp(actor.userId, activeChallenge.target, otpCode);
          await otpsCol.updateOne(
            { _id: activeChallenge._id, consumedAt: null },
            { $set: { consumedAt: now } },
          );
          otpVerifiedChannel = 'SMS';
        } else {
          if ((activeChallenge.failedAttempts ?? 0) >= 5) {
            throw new BadRequestException({
              code: 'CONTRACT_OTP_LOCKED',
              message: 'You entered an incorrect OTP more than 5 times. Please request a new OTP.',
            });
          }
          const matched = await bcrypt.compare(otpCode, activeChallenge.codeHash);
          if (!matched) {
            await otpsCol.updateOne(
              { _id: activeChallenge._id },
              { $inc: { failedAttempts: 1 } },
            );
            throw new BadRequestException({
              code: 'CONTRACT_OTP_INVALID',
              message: 'The OTP is incorrect. Please check and try again.',
            });
          }
          const consumed = await otpsCol.updateOne(
            { _id: activeChallenge._id, consumedAt: null },
            { $set: { consumedAt: now } },
          );
          if (!consumed.modifiedCount) {
            throw new BadRequestException({
              code: 'CONTRACT_OTP_ALREADY_USED',
              message: 'The OTP has already been used. Please request a new one.',
            });
          }
          otpVerifiedChannel = 'EMAIL';
        }
      }
    }

    const signatureHash = createHash('sha256')
      .update(`${contract.contractNumber}-${dto.signerRole}-${dto.signerEmail}-${now.toISOString()}`)
      .update(contract.billingTerms ? JSON.stringify(contract.billingTerms) : '')
      .digest('hex');

    const signerRecord: any = {
      name: dto.signerName,
      title: dto.signerTitle,
      email: dto.signerEmail || actor.email,
      authenticatedUserId: actor.userId || null,
      authenticatedEmail: actor.email || null,
      signedAt: now.toISOString(),
      signatureHash,
      ipAddress,
      certificateReference: `VNPT-ECA-${randomUUID().slice(0, 8).toUpperCase()}`,
      authMethod: dto.authMethod || 'Enterprise Multi-Factor + OTP',
      ...(otpVerifiedChannel ? { otpVerified: true, otpChannel: otpVerifiedChannel } : {}),
      signatureImageUrl: (dto as any).signatureImageUrl,
    };

    const updatedSigningProcess = {
      ...contract.signingProcess,
      [isAlsm ? 'providerSigningStatus' : 'customerSigningStatus']: 'SIGNED',
      [isAlsm ? 'alsmSigner' : 'customerSigner']: signerRecord,
      ...((dto as any).signatureImageUrl ? { [isAlsm ? 'alsmSignatureImage' : 'customerSignatureImage']: (dto as any).signatureImageUrl } : {}),
    };

    // If customer signed and ALSM auto counter-signature is enabled, counter-sign automatically
    if (!isAlsm && updatedSigningProcess.providerSigningStatus !== 'SIGNED') {
      const activeProvider = await this.connection.db!.collection('provider_company_profiles').findOne({ isActive: true });
      const sigCfg = activeProvider?.signatoryConfig;
      if (sigCfg?.autoCounterSignEnabled ?? true) {
        const alsmHash = createHash('sha256')
          .update(`${contract.contractNumber}-ALSM-${sigCfg?.signerEmail || 'contracts@alsm.io'}-${now.toISOString()}`)
          .update(contract.billingTerms ? JSON.stringify(contract.billingTerms) : '')
          .digest('hex');
        updatedSigningProcess.providerSigningStatus = 'SIGNED';
        updatedSigningProcess.alsmSigner = {
          name: sigCfg?.signerName || activeProvider?.representativeName || 'Nguyễn Gia Khánh',
          title: sigCfg?.signerTitle || activeProvider?.representativeTitle || 'Tổng Giám Đốc',
          email: sigCfg?.signerEmail || activeProvider?.contactEmail || 'contracts@alsm.io',
          signedAt: now.toISOString(),
          signatureHash: alsmHash,
          ipAddress: '127.0.0.1',
          certificateReference: sigCfg?.certificateSerialNumber || 'VNPT-ECA-ALSM-01',
          certificateProvider: sigCfg?.digitalCertificateProvider || 'VNPT-CA',
          signatureImageUrl: sigCfg?.signatureImageUrl || '',
          companySealUrl: sigCfg?.companySealUrl || '',
          stampPosition: sigCfg?.stampPosition || 'side_by_side',
          authMethod: 'VNPT Cloud CA HSM Hardware Token',
        };
        updatedSigningProcess.alsmSignatureImage = sigCfg?.signatureImageUrl || '';
        updatedSigningProcess.alsmOfficialSealImage = sigCfg?.companySealUrl || '';
        updatedSigningProcess.alsmStampPosition = sigCfg?.stampPosition || 'side_by_side';
      }
    }

    // Determine new lifecycle status
    const bothSigned =
      updatedSigningProcess.providerSigningStatus === 'SIGNED' &&
      updatedSigningProcess.customerSigningStatus === 'SIGNED';

    let nextLifecycle = contract.lifecycleStatus;
    let nextActivation = contract.activationStatus;
    let nextStatus = contract.status;

    if (bothSigned) {
      nextLifecycle = contract.billingTerms ? 'FULLY_SIGNED' : 'COMPLETED';
      nextActivation = 'ELIGIBLE';
      nextStatus = 'SIGNED';
    } else if (isAlsm) {
      nextLifecycle = 'ALSM_SIGNED';
      nextStatus = 'WAITING_FOR_CUSTOMER_SIGN';
    } else {
      nextLifecycle = 'CUSTOMER_SIGNED';
      nextStatus = 'WAITING_FOR_ALSM_SIGN';
    }

    const auditEntry = {
      id: randomUUID(),
      action: `CONTRACT_SIGNED_${dto.signerRole}`,
      actorUserId: actor.userId || actor.email || signerRecord.email,
      actorEmail: actor.email || signerRecord.email,
      actorName: signerRecord.name,
      timestamp: now.toISOString(),
      details: `Digitally signed by ${signerRecord.name} (${signerRecord.title}). Signature Hash: ${signatureHash.slice(0, 16)}... Certificate: ${signerRecord.certificateReference}`,
    };

    const signatureWrite = await this.contractsCol.updateOne(
      { _id: contract._id, ...(contract.billingTerms ? {
        signedBillingTerms: { $exists: false },
        'signingProcess.customerSigningStatus': contract.signingProcess?.customerSigningStatus,
        'signingProcess.providerSigningStatus': contract.signingProcess?.providerSigningStatus,
        lifecycleStatus: contract.lifecycleStatus,
      } : {}) },
      {
        $set: {
          customer: contract.customer,
          parties: contract.parties,
          signingProcess: updatedSigningProcess,
          ...(contract.billingTerms && billingSignerUserId ? { billingSignerUserId } : {}),
          ...(contract.billingTerms && bothSigned ? {
            signedBillingTerms: contract.billingTerms,
            billingSignedAt: now, billingNextCheckAt: now,
            billingMilestones: (contract.milestones ?? []).map((milestone: any, index: number) => ({
              sequence: index + 1, title: milestone.title, description: milestone.description,
              targetDate: milestone.targetDate, acceptanceCriteria: milestone.deliverables ?? [], status: 'PENDING',
            })),
          } : {}),
          lifecycleStatus: nextLifecycle,
          activationStatus: nextActivation,
          status: nextStatus,
          signedDate: now.toISOString().slice(0, 10),
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    if (contract.billingTerms && !signatureWrite.modifiedCount) {
      throw new BadRequestException('Contract changed while signing. Reload and retry.');
    }
    if (contract.billingTerms && bothSigned) {
      await this.contractBilling?.issueDue({ ...contract, signedBillingTerms: contract.billingTerms, billingSignerUserId, billingSignedAt: now })
        .catch(() => { /* billingNextCheckAt is persisted for the scheduled retry */ });
    }

    // Auto-generate invoice ONLY when both parties have signed fully
    let invoiceNumber = `INV-${contract.contractNumber.replace('ALSM-CTR-', '')}`;
    if (bothSigned && !contract.billingTerms) {
      try {
        const existingInvoice = await this.invoicesCol.findOne({
          $or: [
            { contractId: contract._id.toString() },
            { contractNumber: contract.contractNumber },
          ],
        });

        if (!existingInvoice) {
          const approvedMoney = contractInvoiceFinancials(
            contract as Parameters<typeof contractInvoiceFinancials>[0],
          );
          const {
            subtotalVnd: subtotal,
            vatRate,
            taxAmountVnd: taxAmount,
            totalAmountVnd: total,
          } = approvedMoney;

          // Default payment deadline: 72 hours
          const PAYMENT_DUE_HOURS = 72;
          const dueDate = new Date(Date.now() + PAYMENT_DUE_HOURS * 60 * 60 * 1000);

          const newInvoice = {
            _id: new Types.ObjectId(),
            invoiceNumber,
            invoice_number: invoiceNumber,
            contractId: contract._id.toString(),
            contractNumber: contract.contractNumber,
            organizationId: contract.organizationId,
            organizationName: contract.customer?.companyName || contract.organizationName,
            customerName: contract.customer?.representativeName || signerRecord.name,
            customerEmail: contract.customer?.contactEmail || signerRecord.email,
            amount: total,
            amountVnd: total,
            subtotalVnd: subtotal,
            vatRate,
            taxAmountVnd: taxAmount,
            currency: contract.currency || 'VND',
            status: 'ISSUED',
            dueDate,
            dueAt: dueDate,
            paymentDueHours: PAYMENT_DUE_HOURS,
            referenceCode: `ALSM ${invoiceNumber}`,
            items: [
              {
                description: `Enterprise Modernization Program (${contract.serviceMode}) - ${contract.scope?.screensQuota || 100} screens`,
                quantity: 1,
                unitPrice: subtotal,
                amount: subtotal,
              },
            ],
            paymentMethod: 'VIETQR_BANK_TRANSFER',
            createdAt: now,
            updatedAt: now,
          };

          await this.invoicesCol.insertOne(newInvoice);

          const notifications = this.getNotificationsService();
          if (notifications) {
            const orgIdStr = contract.organizationId ? String(contract.organizationId) : undefined;
            await Promise.all([
              orgIdStr
                ? notifications.createForOrganizationMembers({
                    organizationId: orgIdStr,
                    roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
                    type: 'INVOICE_ISSUED',
                    category: 'CONTRACT_BILLING',
                    title: 'New Invoice Issued',
                    message: `Invoice ${invoiceNumber} for contract ${contract.contractNumber} (${total.toLocaleString()} ${contract.currency || 'VND'}) has been issued.`,
                    resourceType: 'INVOICE',
                    resourceId: String(newInvoice._id),
                    actionUrl: '/billing/invoices',
                    eventKey: `inv-issued-${String(newInvoice._id)}`,
                    metadata: { invoiceNumber, contractNumber: contract.contractNumber, amountVnd: total },
                  })
                : Promise.resolve(0),
              signerRecord.email
                ? notifications.createForEmails({
                    recipientEmails: [signerRecord.email],
                    type: 'INVOICE_ISSUED',
                    category: 'CONTRACT_BILLING',
                    organizationId: orgIdStr,
                    title: 'New Invoice Issued',
                    message: `Invoice ${invoiceNumber} for contract ${contract.contractNumber} has been issued and is awaiting payment.`,
                    resourceType: 'INVOICE',
                    resourceId: String(newInvoice._id),
                    actionUrl: '/billing/invoices',
                    eventKey: `inv-issued-email-${String(newInvoice._id)}`,
                    metadata: { invoiceNumber, contractNumber: contract.contractNumber, amountVnd: total },
                  })
                : Promise.resolve(0),
            ]).catch(() => {});
          }

          // Send Email Notification
          if (this.mailService && signerRecord.email) {
            const web1Url = process.env.WEB1_URL || 'http://localhost:5173';
            this.mailService
              .sendContractSignedNotification({
                to: signerRecord.email,
                customerName: signerRecord.name || 'Valued Customer',
                contractNumber: contract.contractNumber,
                totalValueVnd: total,
                invoiceNumber,
                paymentUrl: `${web1Url}/billing/invoices/${newInvoice._id.toString()}/pay`,
              })
              .catch((e) => console.warn('Failed to send contract signed email notification:', e));
          }
        } else {
          invoiceNumber = existingInvoice.invoiceNumber || invoiceNumber;
        }
      } catch (invErr) {
        console.warn('Auto invoice creation non-fatal error:', invErr);
      }
    }

    // Auto-sync CRM Lead to Closed Won in background without blocking the signing response
    if (bothSigned || updatedSigningProcess.customerSigningStatus === 'SIGNED') {
      const signedSnapshot = {
        ...contract,
        signingProcess: updatedSigningProcess,
        lifecycleStatus: nextLifecycle,
        activationStatus: nextActivation,
        status: nextStatus,
        signedDate: now.toISOString().slice(0, 10),
        updatedAt: now,
      };
      void (async () => {
        if (bothSigned) {
          await this.syncLeadToClosedWon(contract, now, signerRecord.name || signerRecord.email).catch((e) =>
            console.warn('Non-fatal syncLeadToClosedWon error:', e),
          );
        }
        await syncSignedContractToCrmLead(this.connection.db, signedSnapshot, {
          updateContractBacklink: false,
        }).catch((syncErr) => console.warn('Non-fatal CRM lead sync after contract sign:', syncErr));
      })();

      if (this.paymentReminderJob) {
        void this.paymentReminderJob.processContractReminders(signedSnapshot, now).catch(() => undefined);
      }
    }

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 11. CONTRACT ACTIVATION & AUTOMATIC WEB 3 PROVISIONING (IDEMPOTENT)
  // ─────────────────────────────────────────────────────────────────────────────
  async activateContract(
    contractId: string,
    actorUserId: string,
    _actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    await this.requirePaymentConfirmationPermission(actorUserId);
    return this.activateContractAndProvisionWeb3(contractId, actorUserId, { force: true });
  }

  async activateContractAndProvisionWeb3(
    contractId: string,
    actorUserId: string,
    options?: { force?: boolean; resync?: boolean; reason?: string },
  ) {
    const query: any = {};
    if (Types.ObjectId.isValid(contractId)) {
      query.$or = [{ _id: new Types.ObjectId(contractId) }, { contractNumber: contractId }];
    } else {
      query.contractNumber = contractId;
    }

    let contract = await this.contractsCol.findOne(query);
    if (!contract) {
      // Activation only accepts an exact reference; guessing from part of one could open the wrong workspace.
      const inv = await this.invoicesCol.findOne({
        $or: [{ invoiceNumber: contractId }, { invoice_number: contractId }],
      });
      if (inv?.contractId && Types.ObjectId.isValid(inv.contractId)) {
        contract = await this.contractsCol.findOne({ _id: new Types.ObjectId(inv.contractId) });
      } else if (inv?.contractNumber) {
        contract = await this.contractsCol.findOne({ contractNumber: inv.contractNumber });
      }
    }
    if (!contract) throw new NotFoundException('Contract not found.');

    if (contract.billingTerms) {
      const activated = await this.contractBilling?.activateIfEligible(String(contract._id));
      if (!activated && contract.activationStatus !== 'COMPLETED') {
        throw new BadRequestException('Signed activation payments must be confirmed in full before provisioning.');
      }
      return { success: true, alreadyActive: !activated, contractId: String(contract._id), organizationId: String(contract.organizationId) };
    }

    // Enforce condition: must be signed or forced by admin
    const isSigned =
      contract.lifecycleStatus === 'COMPLETED' ||
      contract.status === 'SIGNED' ||
      contract.status === 'ACTIVE' ||
      contract.signingProcess?.customerSigningStatus === 'SIGNED';

    if (!isSigned && !options?.force) {
      throw new BadRequestException('Contract must be digitally signed before activation.');
    }

    // Check payment status unless forced
    const invoice = await this.invoicesCol.findOne({
      $or: [
        { contractId: contract._id.toString() },
        { contractNumber: contract.contractNumber },
      ],
    });

    const isPaid = invoice && invoice.status === 'PAID';
    const resyncActive = options?.resync && contractState(contract) === 'EFFECTIVE';
    if (!isPaid && !options?.force && !resyncActive) {
      throw new BadRequestException('Contract invoice must be PAID before Web 3 activation.');
    }

    const state = contractState(contract);
    if (state === 'TERMINATED' || state === 'EXPIRED' || state === 'SUSPENDED') {
      throw new ConflictException({
        code: 'CONTRACT_NOT_ACTIVATABLE',
        message: 'A suspended, expired or terminated contract cannot be activated.',
      });
    }
    const now = new Date();
    const screensQuota = contract.scope?.screensQuota || 1000;
    const programsQuota = contract.scope?.programsQuota || 500;
    const storageGb = contract.scope?.storageGb || 50;
    const customerEmail = contract.customer?.contactEmail || contract.signingProcess?.customerSigner?.email;
    const id = contract._id;

    // Contract, workspace, membership, subscription and managed project change together or not at all.
    let outcome: (ProvisionResult & { alreadyActive: boolean }) | undefined;
    try {
      await this.connection.getClient().withSession((session) =>
        session.withTransaction(async () => {
          const current = await this.contractsCol.findOne({ _id: id }, { session });
          if (!current) throw new NotFoundException('Contract not found.');
          const alreadyActive = contractState(current, now) === 'EFFECTIVE';
          if (alreadyActive && !options?.force && !options?.resync) {
            const workspace = await findContractWorkspace(this.connection.db!, current, session);
            if (!workspace) throw missingWorkspace();
            if (workspace.status === 'ACTIVE') {
              outcome = { organizationId: workspace._id, signer: null, primary: true, managedProjectId: null, alreadyActive };
              return;
            }
          }
          const provisioned = await provisionContractWorkspace(this.connection.db!, session, current, now, {
            createdBy: Types.ObjectId.isValid(actorUserId) ? new Types.ObjectId(actorUserId) : actorUserId,
          });
          await this.contractsCol.updateOne(
            { _id: id },
            {
              $set: {
                organizationId: provisioned.organizationId,
                status: 'ACTIVE',
                lifecycleStatus: 'COMPLETED',
                activationStatus: 'COMPLETED',
                activatedAt: current.activatedAt ?? now,
                updatedAt: now,
              },
              $unset: { activationError: '' },
              $push: {
                auditTrail: {
                  id: randomUUID(),
                  action: alreadyActive ? 'WORKSPACE_ENTITLEMENT_SYNCHRONIZED' : 'AUTOMATIC_WEB3_ACTIVATION_COMPLETED',
                  actorUserId,
                  actorName: 'ALSM Web 3 Activation Engine',
                  timestamp: now.toISOString(),
                  details: `Workspace ${provisioned.organizationId} provisioned. Service Mode: ${contract!.serviceMode}. Screen Quota: ${screensQuota}.${options?.reason ? ` Reason: ${options.reason}.` : ''}`,
                },
              } as any,
            },
            { session },
          );
          outcome = { ...provisioned, alreadyActive };
        }),
      );
    } catch (error) {
      // Payment and signature stay recorded; the contract is shown as awaiting provisioning and retried.
      const response = error instanceof HttpException ? (error.getResponse() as { code?: string }) : undefined;
      if (contract.activationStatus !== 'COMPLETED') {
        await this.contractsCol
          .updateOne(
            { _id: id, activationStatus: { $ne: 'COMPLETED' } },
            { $set: { activationStatus: 'FAILED', activationError: { code: response?.code ?? 'PROVISIONING_FAILED', at: now } } },
          )
          .catch(() => undefined);
      }
      throw error;
    }
    const orgId = outcome!.organizationId;
    const createdProjectId = outcome!.managedProjectId;
    if (outcome!.alreadyActive) {
      return {
        success: true,
        alreadyActive: true,
        contractId: id.toString(),
        contractNumber: contract.contractNumber,
        organizationId: orgId.toString(),
        serviceMode: contract.serviceMode,
        managedProjectId: createdProjectId,
        message: 'Contract and Web 3 workspace are already active and provisioned.',
      };
    }

    try {
      await syncSignedContractToCrmLead(this.connection.db, {
        ...contract,
        organizationId: orgId,
        status: 'ACTIVE',
        lifecycleStatus: 'COMPLETED',
        activationStatus: 'COMPLETED',
        activatedAt: now,
        updatedAt: now,
      });
    } catch (syncErr) {
      console.warn('Non-fatal CRM lead sync after contract activation:', syncErr);
    }

    // 5. Send Web 3 Activation Email
    if (this.mailService && customerEmail) {
      const web3Url = process.env.WEB3_URL || 'http://localhost:3003';
      this.mailService
        .sendWeb3ActivationNotification({
          to: customerEmail,
          companyName: contract.customer?.companyName || contract.organizationName || 'Enterprise',
          contractNumber: contract.contractNumber,
          serviceMode: contract.serviceMode,
          screensQuota,
          portalUrl: web3Url,
        })
        .catch((e) => console.warn('Failed to send Web 3 activation email:', e));
    }

    // Auto-sync CRM Lead to Closed Won & Converted Customer
    await this.syncLeadToClosedWon(contract, now, 'ALSM Web 3 Activation Engine', orgId);

    return {
      success: true,
      contractId: contract._id.toString(),
      contractNumber: contract.contractNumber,
      organizationId: orgId.toString(),
      serviceMode: contract.serviceMode,
      screensQuota,
      programsQuota,
      storageGb,
      roleAssigned: 'ORGANIZATION_OWNER',
      managedProjectId: createdProjectId,
      web3PortalUrl: process.env.WEB3_URL || 'http://localhost:3003',
      message: 'Automatic Web 3 activation completed successfully.',
    };
  }

  /**
   * Automatically synchronize CRM Lead to CLOSED_WON & CONVERTED
   * whenever an electronic contract is executed or activated on Web 3.
   */
  private async syncLeadToClosedWon(
    contract: any,
    now: Date,
    actorNameOrEmail: string,
    orgId?: any,
  ) {
    try {
      const customerEmail =
        contract.customer?.contactEmail ||
        contract.signingProcess?.customerSigner?.email ||
        contract.parties?.customer?.contactEmail;

      const customerCompany =
        contract.customer?.companyName ||
        contract.organizationName ||
        contract.parties?.customer?.legalName;

      const queryCandidates: any[] = [];
      if (contract.leadId && Types.ObjectId.isValid(contract.leadId)) {
        queryCandidates.push({ _id: new Types.ObjectId(contract.leadId) });
      } else if (contract.leadId) {
        queryCandidates.push({ _id: contract.leadId });
      }

      if (customerEmail) {
        const cleanEmail = customerEmail.toLowerCase().trim();
        queryCandidates.push({ contactEmail: cleanEmail });
        queryCandidates.push({ email: cleanEmail });
      }

      if (customerCompany) {
        queryCandidates.push({ company: customerCompany });
        queryCandidates.push({ companyName: customerCompany });
      }

      if (queryCandidates.length === 0) return;

      const matchedLead = await this.leadsCol.findOne({
        $or: queryCandidates,
        stage: { $ne: 'WON' },
      });

      if (!matchedLead) {
        // Lead may already be WON; verify contract is recorded in its contracts list
        const wonLead = await this.leadsCol.findOne({ $or: queryCandidates });
        if (wonLead) {
          const hasContract = (wonLead.contracts || []).some(
            (c: any) =>
              c.id === contract._id.toString() ||
              c.contractNumber === contract.contractNumber,
          );
          if (!hasContract) {
            await this.leadsCol.updateOne(
              { _id: wonLead._id },
              {
                $push: {
                  contracts: {
                    id: contract._id.toString(),
                    contractNumber: contract.contractNumber,
                    title: contract.title,
                    status: 'FULLY_SIGNED',
                    annualValue:
                      contract.totalValue ||
                      contract.commercialTerms?.totalValue ||
                      0,
                    signedAt: now,
                    createdAt: contract.createdAt || now,
                  },
                } as any,
              },
            );
          }
        }
        return;
      }

      const effectiveOrgId =
        orgId ||
        contract.organizationId ||
        matchedLead.convertedOrganizationId ||
        matchedLead.organizationId;

      const companyTitle =
        customerCompany || matchedLead.company || 'Enterprise Customer';

      const updateSet: any = {
        stage: 'WON',
        status: 'CONVERTED',
        convertedAt: now,
        updatedAt: now,
      };

      if (effectiveOrgId) {
        updateSet.convertedOrganizationId = Types.ObjectId.isValid(effectiveOrgId)
          ? new Types.ObjectId(effectiveOrgId)
          : effectiveOrgId;
      }

      updateSet['provisioning'] = {
        status: 'COMPLETED',
        organizationId: effectiveOrgId ? effectiveOrgId.toString() : 'AUTO_PROVISIONED',
        organizationName: companyTitle,
        domain: customerEmail ? customerEmail.split('@')[1] : undefined,
        adminEmail: customerEmail || matchedLead.contactEmail,
        adminLinked: true,
        completedAt: now,
      };

      const existingContracts = matchedLead.contracts || [];
      const contractAlreadyListed = existingContracts.some(
        (c: any) =>
          c.id === contract._id.toString() ||
          c.contractNumber === contract.contractNumber,
      );

      const pushOps: any = {
        interactions: {
          id: randomUUID(),
          type: 'EMAIL',
          summary: `Contract ${contract.contractNumber} signed on Web 3 — pipeline automatically updated to Closed Won`,
          notes: `Khách hàng hoàn tất ký số điện tử trên Web 3 (${actorNameOrEmail}). Pipeline CRM tự động chuyển sang Closed Won và kích hoạt tài khoản khách hàng.`,
          performedBy: actorNameOrEmail || 'Web 3 E-Sign System',
          createdAt: now,
          timestamp: now,
        },
      };

      if (!contractAlreadyListed) {
        pushOps.contracts = {
          id: contract._id.toString(),
          contractNumber: contract.contractNumber,
          title: contract.title,
          status: 'FULLY_SIGNED',
          annualValue:
            contract.totalValue ||
            contract.commercialTerms?.totalValue ||
            0,
          signedAt: now,
          createdAt: contract.createdAt || now,
        };
      }

      await this.leadsCol.updateOne(
        { _id: matchedLead._id },
        {
          $set: updateSet,
          $push: pushOps,
        },
      );

      // Back-populate contract.leadId if it was missing
      if (!contract.leadId) {
        await this.contractsCol.updateOne(
          { _id: contract._id },
          { $set: { leadId: matchedLead._id } },
        );
      }

      // Record audit entry in audit_logs
      try {
        await this.connection.db!.collection('audit_logs').insertOne({
          _id: new Types.ObjectId(),
          actorUserId: Types.ObjectId.isValid(contract.createdByUserId)
            ? new Types.ObjectId(contract.createdByUserId)
            : new Types.ObjectId(),
          organizationId: effectiveOrgId && Types.ObjectId.isValid(effectiveOrgId)
            ? new Types.ObjectId(effectiveOrgId)
            : undefined,
          action: 'LEAD_CONVERTED_TO_CUSTOMER',
          resourceType: 'LEAD',
          resourceId: matchedLead._id.toString(),
          metadata: {
            customerOrganizationId: effectiveOrgId ? effectiveOrgId.toString() : '',
            contractId: contract._id.toString(),
            contractNumber: contract.contractNumber,
            reason: 'AUTOMATED_WEB3_SIGNATURE_WON',
          },
          createdAt: now,
        });
      } catch {
        // non-fatal
      }
    } catch (err) {
      console.warn('syncLeadToClosedWon non-fatal error:', err);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 12. GET CONTRACT INVOICE & PAYMENT DETAILS (VIETQR)
  // ─────────────────────────────────────────────────────────────────────────────
  async getContractInvoice(
    contractIdOrNumber: string,
    user?: {
      userId?: string;
      email?: string;
      isPlatformAdmin?: boolean;
      roles?: string[];
      organizationId?: string;
    },
  ) {
    let contract: any = null;
    let invoice: any = null;

    // 1. Try finding contract by _id or contractNumber
    const contractQuery: any = {};
    if (Types.ObjectId.isValid(contractIdOrNumber)) {
      contractQuery.$or = [{ _id: new Types.ObjectId(contractIdOrNumber) }, { contractNumber: contractIdOrNumber }];
    } else {
      contractQuery.contractNumber = contractIdOrNumber;
    }
    contract = await this.contractsCol.findOne(contractQuery);

    // 2. If not found by contract, check if contractIdOrNumber is an invoice _id or invoiceNumber
    if (!contract) {
      const invQuery: any = {};
      if (Types.ObjectId.isValid(contractIdOrNumber)) {
        invQuery.$or = [
          { _id: new Types.ObjectId(contractIdOrNumber) },
          { invoiceNumber: contractIdOrNumber },
          { invoice_number: contractIdOrNumber },
        ];
      } else {
        invQuery.$or = [
          { invoiceNumber: contractIdOrNumber },
          { invoice_number: contractIdOrNumber },
        ];
      }
      invoice = await this.invoicesCol.findOne(invQuery);
      if (invoice) {
        if (invoice.contractId && Types.ObjectId.isValid(invoice.contractId)) {
          contract = await this.contractsCol.findOne({ _id: new Types.ObjectId(invoice.contractId) });
        } else if (invoice.contractNumber) {
          contract = await this.contractsCol.findOne({ contractNumber: invoice.contractNumber });
        }
      }
    }

    if (!contract && !invoice) {
      throw new NotFoundException('Contract or invoice not found.');
    }

    if (!(await this.hasContractAccess(contract, user, invoice))) {
      throw new ForbiddenException('You do not have permission to access invoices for this contract.');
    }

    if (contract?.billingTerms) {
      if (!invoice || !user?.userId || !this.contractBilling) {
        throw new BadRequestException('Select an issued payment stage for this contract.');
      }
      const request = await this.contractBilling.paymentRequest(String(contract._id), String(invoice._id), user.userId);
      return { invoiceId: request.id, invoiceNumber: request.invoiceNumber, contractId: String(contract._id),
        contractNumber: contract.contractNumber, status: request.status, amountVnd: request.amountVnd,
        subtotalVnd: request.amountVnd, taxAmountVnd: 0, vatRate: 0, totalAmountVnd: request.amountVnd, currency: 'VND',
        outstandingVnd: request.remainingVnd, dueDate: request.dueAt, paymentDetails: request.payment,
        qrDataUrl: request.payment && 'qrDataUrl' in request.payment ? request.payment.qrDataUrl : undefined };
    }

    // Allow invoice generation and QR payment anytime during contract lifecycle
    const isBothSigned =
      contract &&
      contract.signingProcess?.customerSigningStatus === 'SIGNED' &&
      contract.signingProcess?.providerSigningStatus === 'SIGNED';

    // Find invoice if not already loaded
    if (!invoice && contract) {
      invoice = await this.invoicesCol.findOne({
        $or: [
          { contractId: contract._id.toString() },
          { contractNumber: contract.contractNumber },
        ],
      });
    }

    if (!invoice && contract) {
      const now = new Date();
      const invoiceNumber = `INV-${contract.contractNumber.replace('ALSM-CTR-', '')}`;
      const approvedMoney = contractInvoiceFinancials(
        contract as Parameters<typeof contractInvoiceFinancials>[0],
      );
      const {
        subtotalVnd: subtotal,
        vatRate,
        taxAmountVnd: taxAmount,
        totalAmountVnd: total,
      } = approvedMoney;

      const newInvoice = {
        _id: new Types.ObjectId(),
        invoiceNumber,
        invoice_number: invoiceNumber,
        contractId: contract._id.toString(),
        contractNumber: contract.contractNumber,
        organizationId: contract.organizationId,
        organizationName: contract.customer?.companyName || contract.organizationName,
        customerName: contract.customer?.representativeName || 'Customer Signatory',
        customerEmail: contract.customer?.contactEmail || '',
        amount: total,
        amountVnd: total,
        subtotalVnd: subtotal,
        vatRate,
        taxAmountVnd: taxAmount,
        currency: contract.currency || 'VND',
        status: 'ISSUED',
        dueDate: new Date(Date.now() + 72 * 60 * 60 * 1000), // 72 hours payment deadline
        items: [
          {
            description: `Enterprise Modernization Program (${contract.serviceMode}) - ${contract.scope?.screensQuota || 100} screens`,
            quantity: 1,
            unitPrice: subtotal,
            amount: subtotal,
          },
        ],
        paymentMethod: 'VIETQR_BANK_TRANSFER',
        createdAt: now,
        updatedAt: now,
      };

      await this.invoicesCol.insertOne(newInvoice);
      invoice = newInvoice;
    }

    // Proactively check Casso transactions if invoice is not yet marked as PAID
    if (invoice && invoice.status !== 'PAID') {
      try {
        const paymentService = this.moduleRef?.get(PaymentService, { strict: false });
        if (paymentService) {
          const syncRes = await paymentService.syncCassoTransactions();
          if (syncRes?.matched && syncRes.matched > 0) {
            const reloadedInv = await this.invoicesCol.findOne({ _id: invoice._id });
            if (reloadedInv) invoice = reloadedInv;
            const reloadedCtr = await this.contractsCol.findOne({ _id: contract._id });
            if (reloadedCtr) contract = reloadedCtr;
          }
        }
      } catch (e: any) {
        // non-fatal Casso sync error
      }
    }

    const money = invoiceFinancials(invoice as Parameters<typeof invoiceFinancials>[0]);
    const refCode = invoice.invoiceNumber;
    const payment = this.invoicePayments
      ? await this.invoicePayments.details(money.totalAmountVnd, money.currency, refCode)
      : {
        status: 'UNAVAILABLE',
        referenceCode: refCode,
        amountVnd: money.totalAmountVnd,
        currency: money.currency,
      };

    // ─── DEBUG LOGGING: getContractInvoice response ───────────────
    const responsePayload = {
      invoiceId: invoice._id.toString(),
      invoiceNumber: invoice.invoiceNumber,
      contractId: contract._id.toString(),
      contractNumber: contract.contractNumber,
      organizationName:
        invoice.organizationName || contract.customer?.companyName || contract.organizationName,
      customerName: invoice.customerName,
      customerEmail: invoice.customerEmail,
      ...money,
      dueDate: invoice.dueDate,
      items: invoice.items || [],
      paymentMethod: invoice.paymentMethod,
      ...payment,
      paymentInstructionsStatus: payment.status,
      status: invoice.status,
      paymentDetails: payment,
      qrDataUrl: 'qrDataUrl' in payment ? payment.qrDataUrl : undefined,
      paidAt: invoice.paidAt || null,
      serviceMode: contract.serviceMode,
      screensQuota: contract.scope?.screensQuota || 1000,
      web3PortalUrl: process.env.WEB3_URL || 'http://localhost:3003',
    };


    return responsePayload;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 13. SUBMIT & CONFIRM PAYMENT & SIMULATION WORKFLOW
  // ─────────────────────────────────────────────────────────────────────────────
  private async requirePaymentActor(userId: string) {
    if (!Types.ObjectId.isValid(userId))
      throw new ForbiddenException('A current authenticated payment actor is required.');
    const user = await this.usersCol.findOne({ _id: new Types.ObjectId(userId) });
    if (
      !user ||
      user.isActive !== true ||
      user.isLocked === true ||
      user.isEmailVerified !== true
    ) {
      throw new ForbiddenException('A current active payment actor is required.');
    }
    return user;
  }

  private async requirePaymentConfirmationPermission(userId: string): Promise<void> {
    const user = await this.requirePaymentActor(userId);
    if (user.isPlatformAdmin === true) return;
    const permissions = (await this.paymentPermissions?.getEffectivePermissions(userId)) ?? [];
    if (!permissions.includes('billing.payments.confirm')) {
      throw new ForbiddenException({
        code: 'PAYMENT_CONFIRMATION_FORBIDDEN',
        message: 'Finance payment confirmation permission is required.',
      });
    }
  }

  async submitContractPayment(
    contractId: string,
    dto: SubmitContractPaymentDto,
    actorUserId: string,
    userEmail?: string,
    actorContext?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[]; organizationId?: string },
  ) {
    const resolvedActor = actorContext ?? (actorUserId || userEmail ? { userId: actorUserId, email: userEmail } : undefined);
    if (!resolvedActor || (!resolvedActor.userId && !resolvedActor.email)) {
      throw new ForbiddenException('The sender of the payment confirmation must be authenticated.');
    }
    const query: any = {};
    if (Types.ObjectId.isValid(contractId)) {
      query.$or = [{ _id: new Types.ObjectId(contractId) }, { contractNumber: contractId }];
    } else {
      query.contractNumber = contractId;
    }

    let contract = await this.contractsCol.findOne(query);
    if (!contract) {
      let inv = await this.invoicesCol.findOne({
        $or: [{ invoiceNumber: contractId }, { invoice_number: contractId }],
      });

      // Normalized fallback if hyphens or prefixes (DEMO, ALSM) were omitted by bank
      if (!inv) {
        const cleanInput = contractId.replace(/[^A-Z0-9]/gi, '').toUpperCase();
        const allInvoices = await this.invoicesCol.find({}).toArray();
        // A partial bank reference is only usable when it identifies exactly one invoice.
        const candidates = allInvoices.filter((candidate: any) => {
            const cleanInv = (candidate.invoiceNumber || '')
              .replace(/[^A-Z0-9]/gi, '')
              .toUpperCase();
            const cleanCtr = (candidate.contractNumber || '')
              .replace(/[^A-Z0-9]/gi, '')
              .toUpperCase();
            const strippedInv = cleanInv.replace(/^(DEMO|ALSM)/, '');
            const strippedCtr = cleanCtr.replace(/^(ALSM)/, '');
            return (
              cleanInv === cleanInput ||
              cleanCtr === cleanInput ||
              (strippedInv.length >= 6 && cleanInput.includes(strippedInv))
            );
          });
        inv = candidates.length === 1 ? candidates[0] : null;
      }

      if (inv) {
        if (inv.contractId && Types.ObjectId.isValid(inv.contractId)) {
          contract = await this.contractsCol.findOne({ _id: new Types.ObjectId(inv.contractId) });
        } else if (inv.contractNumber) {
          contract = await this.contractsCol.findOne({ contractNumber: inv.contractNumber });
        }
      }
    }
    if (!contract) throw new NotFoundException('Contract not found.');
    // Resolve identity from persistence, never from payment payload/header claims.
    const actor = await this.requirePaymentActor(actorUserId);
    const linkedCustomer = String(
      contract.customerUserId || contract.signingProcess?.customerSigner?.authenticatedUserId || '',
    );
    const ownsPayment = linkedCustomer
      ? linkedCustomer === actorUserId
      : String(contract.customer?.contactEmail || '')
        .trim()
        .toLowerCase() === String(actor.email).trim().toLowerCase();
    if (!ownsPayment) {
      throw new ForbiddenException({
        code: 'CONTRACT_PAYMENT_ACCESS_DENIED',
        message: 'You do not own this contract.',
      });
    }

    if (!(await this.hasContractAccess(contract, resolvedActor))) {
      throw new ForbiddenException('You do not have permission to submit a payment confirmation for this contract.');
    }

    if (contract.billingTerms) throw new BadRequestException('Scheduled payments are confirmed from reconciled bank transactions.');

    const isCustomerSigned =
      contract.signingProcess?.customerSigningStatus === 'SIGNED' ||
      contract.status === 'SIGNED' ||
      contract.status === 'Signed' ||
      contract.status === 'Pending Payment' ||
      contract.status === 'PENDING_PAYMENT' ||
      contract.status === 'ACTIVE' ||
      contract.status === 'Active' ||
      contract.lifecycleStatus === 'COMPLETED' ||
      contract.lifecycleStatus === 'CUSTOMER_SIGNED';

    if (!isCustomerSigned) {
      throw new BadRequestException('The contract must be digitally signed before submitting payment.');
    }

    const now = new Date();
    const submittedInvoice = await this.invoicesCol.findOne({
      $or: [
        { contractId: contract._id.toString() },
        { contractNumber: contract.contractNumber },
      ],
    });
    const submittedAmountVnd = submittedInvoice
      ? invoiceFinancials(submittedInvoice as Parameters<typeof invoiceFinancials>[0]).totalAmountVnd
      : 0;
    const auditEntry = {
      id: randomUUID(),
      action: 'PAYMENT_SUBMITTED',
      actorUserId: userEmail || actorUserId,
      actorName: contract.customer?.representativeName || contract.organizationName || 'Customer Signatory',
      timestamp: now.toISOString(),
      details: `Payment transfer completed & submitted by customer. Ref: ${dto.transactionRef || 'BANK-TRANSFER'}. Notes: ${dto.note || 'Transfer verified on mobile banking'}. Awaiting Admin verification.`,
    };

    await this.invoicesCol.updateOne(
      {
        $or: [
          { contractId: contract._id.toString() },
          { contractNumber: contract.contractNumber },
        ],
      },
      {
        $set: {
          status: 'PAYMENT_SUBMITTED',
          customerSubmittedAt: now,
          transactionRef: dto.transactionRef,
          updatedAt: now,
        },
      },
    );

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          status: 'Payment Verification',
          paymentStatus: 'Payment Submitted',
          lifecycleStatus: 'CUSTOMER_SIGNED',
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    await this.syncLeadPayment(contract, 'SUBMITTED', submittedAmountVnd, now, dto.transactionRef);

    return this.getContractDetail(contract._id.toString());
  }

  async confirmContractPayment(
    contractId: string,
    dto: ConfirmContractPaymentDto,
    adminUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (!this.isInternalProviderActor(actor ?? { userId: adminUserId })) {
      throw new ForbiddenException('Only administrators or internal staff may confirm contract payments.');
    }
    await this.requirePaymentConfirmationPermission(adminUserId);
    return this.confirmIssuedInvoicePayment(contractId, dto, adminUserId);
  }

  /** Internal provider entry point, never exposed as an HTTP action. The webhook
   * caller validates provider credentials and the approved receiving bank first. */
  async confirmBankTransfer(contractId: string, amountVnd: number, transactionId: string) {
    return this.confirmIssuedInvoicePayment(
      contractId,
      { note: 'Verified bank transfer: ' + transactionId },
      'CASSO_WEBHOOK',
      amountVnd,
    );
  }

  private async confirmIssuedInvoicePayment(
    contractId: string,
    dto: ConfirmContractPaymentDto,
    adminUserId: string,
    receivedAmountVnd?: number,
  ) {
    const query: any = {};
    if (Types.ObjectId.isValid(contractId)) {
      query.$or = [{ _id: new Types.ObjectId(contractId) }, { contractNumber: contractId }];
    } else {
      query.contractNumber = contractId;
    }

    let contract = await this.contractsCol.findOne(query);
    if (!contract) {
      let inv = await this.invoicesCol.findOne({
        $or: [{ invoiceNumber: contractId }, { invoice_number: contractId }],
      });

      // Normalized fallback if hyphens or prefixes (DEMO, ALSM) were omitted by bank
      if (!inv) {
        const cleanInput = contractId.replace(/[^A-Z0-9]/gi, '').toUpperCase();
        const allInvoices = await this.invoicesCol.find({}).toArray();
        inv =
          allInvoices.find((candidate: any) => {
            const cleanInv = (candidate.invoiceNumber || '')
              .replace(/[^A-Z0-9]/gi, '')
              .toUpperCase();
            const cleanCtr = (candidate.contractNumber || '')
              .replace(/[^A-Z0-9]/gi, '')
              .toUpperCase();
            const strippedInv = cleanInv.replace(/^(DEMO|ALSM)/, '');
            const strippedCtr = cleanCtr.replace(/^(ALSM)/, '');
            return (
              cleanInv === cleanInput ||
              cleanCtr === cleanInput ||
              (strippedInv.length >= 6 && cleanInput.includes(strippedInv))
            );
          }) || null;
        if (inv) {
        }
      }

      if (inv) {
        if (inv.contractId && Types.ObjectId.isValid(inv.contractId)) {
          contract = await this.contractsCol.findOne({ _id: new Types.ObjectId(inv.contractId) });
        } else if (inv.contractNumber) {
          contract = await this.contractsCol.findOne({ contractNumber: inv.contractNumber });
        }
      }
    }
    if (!contract) throw new NotFoundException('Contract not found.');
    if (contract.billingTerms) throw new BadRequestException('Use invoice-level bank reconciliation for scheduled payments.');
    const contractStatusUpper = String(contract.status || '').toUpperCase();
    const contractLifecycleUpper = String(contract.lifecycleStatus || '').toUpperCase();
    if (
      ['TERMINATED', 'CANCELLED', 'EXPIRED'].includes(contractStatusUpper) ||
      ['TERMINATED', 'CANCELLED', 'EXPIRED'].includes(contractLifecycleUpper)
    ) {
      throw new BadRequestException({
        code: 'CONTRACT_NOT_PAYABLE',
        message: 'Cannot confirm payment for a terminated, cancelled, or expired contract.',
      });
    }

    const invoice = await this.invoicesCol.findOne({
      $or: [{ contractId: contract._id.toString() }, { contractNumber: contract.contractNumber }],
    });
    if (!invoice)
      throw new NotFoundException(
        'The issued contract invoice is required before payment confirmation.',
      );
    const money = invoiceFinancials(invoice as Parameters<typeof invoiceFinancials>[0]);
    const approvedTotal = contract.commercialTerms?.totalValue ?? contract.totalValue;
    const approvedCurrency = contract.currency ?? contract.commercialTerms?.currency ?? 'VND';
    if (money.totalAmountVnd !== approvedTotal || money.currency !== approvedCurrency) {
      throw new BadRequestException({
        code: 'PAYMENT_INVOICE_MISMATCH',
        message: 'Invoice and approved contract totals must agree before confirmation.',
      });
    }

    if (receivedAmountVnd !== undefined && receivedAmountVnd !== money.totalAmountVnd) {
      throw new BadRequestException(
        'Bank transfer amount does not equal the issued invoice total.',
      );
    }

    const receiving = await this.invoicePayments?.details(
      money.totalAmountVnd,
      money.currency,
      invoice.invoiceNumber,
    );
    if (receiving?.status !== 'READY')
      throw new BadRequestException(
        'Administrator confirmation of the receiving bank is required before confirming payment.',
      );

    // Idempotency check: prevent duplicate payment confirmations and duplicate quota provisioning
    if (contract.paymentStatus === 'Payment Verified' && (contract.status === 'Active' || contract.status === 'ACTIVE') && contract.activationStatus === 'COMPLETED') {
      if (!(await findContractWorkspace(this.connection.db!, contract))) throw missingWorkspace();
      await this.syncLeadPayment(contract, 'CONFIRMED', money.totalAmountVnd, invoice.paidAt ?? new Date(), invoice.transactionRef);
      return {
        success: true,
        alreadyConfirmed: true,
        message: 'Payment already verified and organization quotas already provisioned.',
        contract: await this.getContractDetail(contract._id.toString()),
      };
    }

    const now = new Date();
    const auditEntry = {
      id: randomUUID(),
      action: 'PAYMENT_VERIFIED',
      actorUserId: adminUserId,
      actorName: 'Admin / Finance Officer',
      timestamp: now.toISOString(),
      details: `Payment verified and confirmed by Admin. Note: ${dto?.note || 'Bank transfer verified against statement'}.`,
    };

    await this.invoicesCol.updateOne(
      {
        $or: [{ contractId: contract._id.toString() }, { contractNumber: contract.contractNumber }],
      },
      {
        $set: {
          status: 'PAID',
          paidAt: invoice.paidAt ?? now,
          verifiedBy: adminUserId,
          updatedAt: now,
        },
      },
    );

    const customerSigner = contract.signingProcess?.customerSigner || {
      name: contract.customer?.representativeName || 'Authorized Signatory',
      title: contract.customer?.representativeTitle || 'Director',
      email: contract.customer?.contactEmail || '',
      signedAt: now.toISOString(),
      method: 'VIETQR_PAYMENT_ASSURANCE',
      certificate: 'AUTO-VERIFIED-BY-BANK',
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          paymentStatus: 'Payment Verified',
          lifecycleStatus: 'COMPLETED',
          'signingProcess.customerSigningStatus': 'SIGNED',
          'signingProcess.customerSigner': customerSigner,
          'signingStatus.customer': true,
          signedDate: contract.signedDate || now.toISOString().slice(0, 10),
          updatedAt: now,
        },
        $push: { auditTrail: auditEntry } as any,
      },
    );

    await this.syncLeadPayment(contract, 'CONFIRMED', money.totalAmountVnd, now, invoice.transactionRef);

    const activation = await this.activateContractAndProvisionWeb3(
      contract._id.toString(),
      adminUserId,
      { force: true, reason: 'Payment confirmed & verified by Admin' },
    );

    const updated = await this.getContractDetail(contract._id.toString());

    const notifications = this.getNotificationsService();
    if (notifications) {
      const orgIdStr = contract.organizationId ? String(contract.organizationId) : undefined;
      await Promise.all([
        orgIdStr
          ? notifications.createForOrganizationMembers({
              organizationId: orgIdStr,
              roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
              type: 'CONTRACT_PAYMENT_CONFIRMED',
              category: 'CONTRACT_BILLING',
              actorId: adminUserId,
              title: 'Contract Payment Verified & Workspace Activated',
              message: `Payment for contract ${contract.contractNumber} has been verified. Organization quotas are now active.`,
              resourceType: 'CONTRACT',
              resourceId: contract._id.toString(),
              actionUrl: `/billing/contracts/${contract._id.toString()}`,
              eventKey: `ctr-payment-confirmed-${contract._id.toString()}`,
              metadata: { contractNumber: contract.contractNumber },
            })
          : Promise.resolve(0),
        contract.customer?.contactEmail
          ? notifications.createForEmails({
              recipientEmails: [contract.customer.contactEmail],
              type: 'CONTRACT_PAYMENT_CONFIRMED',
              category: 'CONTRACT_BILLING',
              organizationId: orgIdStr,
              actorId: adminUserId,
              title: 'Contract Payment Verified & Workspace Activated',
              message: `Payment for contract ${contract.contractNumber} has been confirmed.`,
              resourceType: 'CONTRACT',
              resourceId: contract._id.toString(),
              actionUrl: `/billing/contracts/${contract._id.toString()}`,
              eventKey: `ctr-payment-confirmed-email-${contract._id.toString()}`,
              metadata: { contractNumber: contract.contractNumber },
            })
          : Promise.resolve(0),
      ]).catch(() => {});
    }

    return {
      success: true,
      activation,
      contract: updated,
    };
  }

  async generateContractFromPackage(
    dto: GenerateContractFromPackageDto,
    actorUserId: string,
    userEmail?: string,
  ) {
    const now = new Date();
    const year = now.getUTCFullYear();
    const randomSuffix = randomUUID().replace(/-/g, '').slice(0, 4).toUpperCase();
    const contractNumber = `ALSM-CTR-${year}-${randomSuffix}`;

    let screensQuota = 100;
    let programsQuota = 50;
    let storageGb = 20;
    let subtotal = 50000000;
    let packageTitle = 'Starter Modernization Package';

    if (dto.packageTier === 'GROWTH') {
      screensQuota = 500;
      programsQuota = 250;
      storageGb = 50;
      subtotal = 200000000;
      packageTitle = 'Growth Modernization Package';
    } else if (dto.packageTier === 'ENTERPRISE') {
      screensQuota = 1000;
      programsQuota = 500;
      storageGb = 100;
      subtotal = 450000000;
      packageTitle = 'Enterprise Full Scale Modernization';
    } else if (dto.packageTier === 'CUSTOM') {
      screensQuota = dto.customScreensQuota || 1500;
      programsQuota = Math.round(screensQuota / 2);
      storageGb = Math.round(screensQuota / 10);
      subtotal = screensQuota * 400000;
      packageTitle = 'Custom Tailored Modernization';
    }

    const vatRate = 10;
    const vatAmount = Math.round(subtotal * (vatRate / 100));
    const totalValue = subtotal + vatAmount;

    const companyName = dto.organizationName || 'Enterprise Partner';
    const contactEmail = dto.contactEmail || userEmail || 'customer@enterprise.io';
    const repName = dto.representativeName || 'Authorized Signatory';
    const repTitle = dto.representativeTitle || 'Managing Director';

    const effectiveDate = now.toISOString().slice(0, 10);
    const oneYearLater = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    const endDate = oneYearLater.toISOString().slice(0, 10);

    const contractDoc: any = {
      _id: new Types.ObjectId(),
      createRequestId: randomUUID(),
      contractNumber,
      title: `${packageTitle} (${dto.serviceMode}) — ${companyName}`,
      serviceMode: dto.serviceMode,
      contractType:
        dto.serviceMode === 'SELF_SERVICE' ? 'SELF_SERVICE_SUBSCRIPTION' : 'ENTERPRISE_HYBRID_MSA',
      organizationName: companyName,
      plan: packageTitle,
      effectiveDate,
      endDate,
      status: 'Pending Signature',
      lifecycleStatus: 'READY_FOR_SIGNATURE',
      activationStatus: 'NOT_ELIGIBLE',
      paymentStatus: 'Not Required',
      totalValue,
      currency: 'VND',
      customer: {
        companyName,
        taxId: dto.taxId || '0109988776',
        businessAddress: dto.businessAddress || 'Enterprise Headquarters',
        representativeName: repName,
        representativeTitle: repTitle,
        contactEmail,
      },
      parties: {
        provider: {
          legalName: 'ALSM Technology Solutions JSC',
          brandName: 'ALSM Enterprise Platform',
          taxId: '0109876543',
          headquarters: '8th Floor, ALSM Modernization Center, Duy Tan, Cau Giay, Hanoi, Vietnam',
          signatoryName: 'Dr. Nguyen Van Tien',
          signatoryTitle: 'General Director / Legal Representative',
          contactEmail: 'contracts@alsm.io',
        },
        customer: {
          legalName: companyName,
          taxId: dto.taxId || '0109988776',
          businessAddress: dto.businessAddress || 'Enterprise Headquarters',
          representativeName: repName,
          representativeTitle: repTitle,
          contactEmail,
        },
      },
      scope: {
        screensQuota,
        programsQuota,
        storageGb,
        targetTechnology: 'React 19 + TypeScript + Spring Boot 3 Java',
        sourceCodeType: 'IBM 3270 BMS / AS400 DSPF & COBOL Logic',
        supportTier:
          dto.packageTier === 'ENTERPRISE'
            ? 'Mission-Critical SLA (2h response)'
            : 'Standard Enterprise SLA (4h response)',
        slaCommitment: '99.9% AST Validation & Runtime Equivalence Guarantee',
        deliverables: [
          'Synthesized React 19 UI component repository with Tailwind styles',
          'Spring Boot 3 Java DTO contracts and JPA entities',
          'AST semantic equivalence & rule verification dossier',
          'Deployment architecture blueprint and migration runbook',
        ],
      },
      commercialTerms: {
        subtotal,
        discountPercent: 0,
        discountAmount: 0,
        vatRate,
        vatAmount,
        totalValue,
        currency: 'VND',
        paymentStructure: 'FULL_OR_MILESTONE',
        bankAccountInfo: '',
        paymentTermsDays: 'Net 15 days upon signing',
      },
      clauses: DEFAULT_LEGAL_CLAUSES,
      signingProcess: {
        providerSigningStatus: 'SIGNED',
        customerSigningStatus: 'NOT_SIGNED',
        alsmSigner: {
          name: 'Dr. Nguyen Van Tien',
          title: 'General Director',
          email: 'contracts@alsm.io',
          signedAt: now.toISOString(),
          certificateReference: 'ALSM-ECA-OFFICIAL',
        },
        customerSigner: null,
      },
      auditTrail: [
        {
          id: randomUUID(),
          action: 'CONTRACT_GENERATED_FROM_PACKAGE',
          actorUserId,
          actorName: repName,
          timestamp: now.toISOString(),
          details: `Contract generated based on selected package: ${packageTitle} (${dto.serviceMode}). Quota: ${screensQuota} screens, ${programsQuota} programs. Total Value: ${totalValue.toLocaleString('en-US')} VND.`,
        },
      ],
      createdByUserId: Types.ObjectId.isValid(actorUserId)
        ? new Types.ObjectId(actorUserId)
        : actorUserId,
      createdAt: now,
      updatedAt: now,
    };

    // Pre-associate CRM Lead if an open lead exists for this customer
    try {
      const existingLead = await this.leadsCol.findOne({
        $or: [
          { contactEmail: contactEmail.toLowerCase().trim() },
          { email: contactEmail.toLowerCase().trim() },
          { company: companyName },
          { companyName: companyName },
        ],
        stage: { $ne: 'WON' },
      });
      if (existingLead) {
        contractDoc.leadId = existingLead._id;
        await this.leadsCol.updateOne(
          { _id: existingLead._id },
          {
            $set: { stage: 'PROPOSAL', updatedAt: now },
            $push: {
              contracts: {
                id: contractDoc._id.toString(),
                contractNumber,
                title: contractDoc.title,
                status: 'SENT_FOR_SIGNATURE',
                annualValue: totalValue,
                signedAt: null,
                createdAt: now,
              },
            } as any,
          },
        );
      }
    } catch (leadLinkErr) {
      console.warn('Pre-associating CRM lead failed non-fatally:', leadLinkErr);
    }

    await this.contractsCol.insertOne(contractDoc);
    // Strip heavy Base64 signature/seal images from the creation response payload
    const responseDoc = {
      ...contractDoc,
      parties: {
        ...contractDoc.parties,
        provider: {
          ...contractDoc.parties.provider,
          signatureImageUrl: undefined,
          signatureImage: undefined,
          companySealUrl: undefined,
          officialSealImage: undefined,
        },
      },
      signingProcess: {
        ...contractDoc.signingProcess,
        alsmSignatureImage: undefined,
        alsmOfficialSealImage: undefined,
        alsmSigner: contractDoc.signingProcess?.alsmSigner
          ? {
              ...contractDoc.signingProcess.alsmSigner,
              signatureImageUrl: undefined,
              companySealUrl: undefined,
            }
          : undefined,
      },
    };
    return await this.mapFullContract(responseDoc);
  }

  async getOrCreateContractInvoice(contract: any) {
    if (contract.billingTerms) throw new BadRequestException('Choose an issued payment stage.');
    const invoice = await this.invoicesCol.findOne({
      $or: [{ contractId: contract._id.toString() }, { contractNumber: contract.contractNumber }],
    });

    if (invoice) return invoice;

    const isDemoMode = process.env.DEMO_MODE !== 'false';
    const now = new Date();
    const prefix = isDemoMode ? 'DEMO-INV-' : 'INV-';
    const invoiceNumber = `${prefix}${contract.contractNumber.replace('ALSM-CTR-', '')}`;

    const approvedMoney = contractInvoiceFinancials(
      contract as Parameters<typeof contractInvoiceFinancials>[0],
    );
    const {
      subtotalVnd: subtotal,
      vatRate,
      taxAmountVnd: taxAmount,
      totalAmountVnd: total,
    } = approvedMoney;

    const newInvoice = {
      _id: new Types.ObjectId(),
      invoiceNumber,
      invoice_number: invoiceNumber,
      isDemo: isDemoMode,
      invoiceType: isDemoMode ? 'DEMO_INVOICE' : 'OFFICIAL_VAT_INVOICE',
      contractId: contract._id.toString(),
      contractNumber: contract.contractNumber,
      organizationId: contract.organizationId,
      organizationName: contract.customer?.companyName || contract.organizationName,
      customerName: contract.customer?.representativeName || contract.signingProcess?.customerSigner?.name || 'Customer Signatory',
      customerEmail: contract.customer?.contactEmail || contract.signingProcess?.customerSigner?.email || '',
      amount: total,
      amountVnd: total,
      subtotalVnd: subtotal,
      vatRate,
      taxAmountVnd: taxAmount,
      currency: contract.currency || 'VND',
      status: 'ISSUED',
      dueDate: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
      items: [
        {
          description: `${isDemoMode ? '[DEMO] ' : ''}Enterprise Modernization Program (${contract.serviceMode}) - ${contract.scope?.screensQuota || 100} screens`,
          quantity: 1,
          unitPrice: subtotal,
          amount: subtotal,
        },
      ],
      paymentMethod: 'VIETQR_BANK_TRANSFER',
      createdAt: now,
      updatedAt: now,
    };

    await this.invoicesCol.insertOne(newInvoice);

    const auditEntry = {
      id: randomUUID(),
      action: 'INVOICE_GENERATED',
      actorUserId: 'SYSTEM_BILLING_ENGINE',
      actorName: 'ALSM Billing Engine',
      timestamp: now.toISOString(),
      details: `${isDemoMode ? 'Demo Invoice' : 'VAT Invoice'} ${invoiceNumber} generated for amount ${total.toLocaleString('en-US')} VND. Bank transfer QR code active.`,
    };
    await this.contractsCol.updateOne(
      { _id: contract._id },
      { $push: { auditTrail: auditEntry } as any },
    );

    return newInvoice;
  }

  /** Carries a changed term or quota over to the workspace. The contract change itself is already saved. */
  private async syncActiveWorkspace(contractId: Types.ObjectId, reason: string) {
    const contract = await this.contractsCol.findOne({ _id: contractId });
    if (!contract || contractState(contract) !== 'EFFECTIVE') return;
    await this.activateContractAndProvisionWeb3(String(contractId), 'SYSTEM_PROVISIONING', { resync: true, reason }).catch(
      (error: Error) => this.logger.error(`Workspace of contract ${contractId} was not synchronized: ${error.message}`),
    );
  }

  /**
   * Finishes activations interrupted between payment and provisioning, and workspaces left behind by an
   * active contract. Only contracts whose own workspace exists and already has the signer as a member are
   * touched; anything else needs a person (see scripts/contract-integrity-audit.cjs).
   */
  @Cron('30 */10 * * * *')
  async recoverContractActivations(): Promise<{ recovered: number; failed: number }> {
    const result = { recovered: 0, failed: 0 };
    if (this.recovering || !this.connection.db) return result;
    this.recovering = true;
    try {
      const paid = { paymentStatus: 'Payment Verified', 'signingProcess.customerSigningStatus': 'SIGNED' };
      const contracts = await this.contractsCol
        .find({
          billingTerms: { $exists: false },
          status: { $nin: ['TERMINATED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'SUSPENDED', 'INACTIVE'] },
          $or: [{ ...paid, activationStatus: { $ne: 'COMPLETED' } }, { status: 'ACTIVE', activationStatus: 'COMPLETED' }],
        })
        .sort({ updatedAt: -1 })
        .limit(200)
        .toArray();
      for (const contract of contracts) {
        const state = contractState(contract);
        if (state !== 'EFFECTIVE' && state !== 'PENDING_ACTIVATION') continue;
        if (!Types.ObjectId.isValid(String(contract.organizationId ?? ''))) continue;
        const workspace = await this.orgsCol.findOne({ _id: new Types.ObjectId(String(contract.organizationId)) });
        if (!workspace || workspace.status === 'SUSPENDED') continue;
        if (state === 'EFFECTIVE' && workspace.status !== 'TRIAL') continue;
        const signerId = contract.signingProcess?.customerSigner?.authenticatedUserId;
        if (!signerId || !(workspace.members ?? []).some((member: any) => String(member.userId) === String(signerId))) continue;
        const invoice = await this.invoicesCol.findOne({ contractId: String(contract._id), status: 'PAID' });
        if (!invoice) continue;
        try {
          await this.activateContractAndProvisionWeb3(String(contract._id), 'SYSTEM_RECOVERY', {
            resync: true,
            reason: 'Interrupted activation recovered',
          });
          result.recovered++;
        } catch {
          result.failed++;
          this.logger.error(`Activation recovery failed for contract ${contract._id}`);
        }
      }
    } finally {
      this.recovering = false;
    }
    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 14. RETRY PROVISIONING (ADMIN WEB 2)
  // ─────────────────────────────────────────────────────────────────────────────
  async retryProvisioning(
    contractId: string,
    actorUserId: string,
    _actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    await this.requirePaymentConfirmationPermission(actorUserId);
    return this.activateContractAndProvisionWeb3(contractId, actorUserId, {
      resync: true,
      reason: 'Admin manual retry provisioning',
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 12. AMENDMENTS & RENEWALS
  // ─────────────────────────────────────────────────────────────────────────────
  async amendContract(
    contractId: string,
    dto: AmendContractDto,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Sales or Admin staff can amend contracts.');
    }
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          'parties.provider.signatureImageUrl': 0,
          'parties.provider.signatureImage': 0,
          'parties.provider.companySealUrl': 0,
          'parties.provider.officialSealImage': 0,
          'signingProcess.alsmSignatureImage': 0,
          'signingProcess.alsmOfficialSealImage': 0,
          'signingProcess.alsmSigner.signatureImageUrl': 0,
          'signingProcess.alsmSigner.signatureImage': 0,
          'signingProcess.alsmSigner.companySealUrl': 0,
          'signingProcess.alsmSigner.officialSealImage': 0,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    if (contract.billingTerms) throw new BadRequestException('Use signed payment schedule amendments for billing changes.');
    const now = new Date();
    const amendmentNumber = `AMD-${contract.contractNumber}-${(contract.amendments?.length || 0) + 1}`;

    const amendmentRecord = {
      id: randomUUID(),
      amendmentNumber,
      title: dto.amendmentTitle,
      effectiveDate: dto.effectiveDate,
      changesSummary: dto.changesSummary,
      additionalValue: dto.additionalValue || 0,
      additionalScreensQuota: dto.additionalScreensQuota || 0,
      status: 'APPROVED',
      createdAt: now.toISOString(),
    };

    // If quota increases, update contract scope
    const newQuota = (contract.scope?.screensQuota || 0) + (dto.additionalScreensQuota || 0);
    const newTotal = (contract.totalValue || 0) + (dto.additionalValue || 0);

    const auditEntry = {
      id: randomUUID(),
      action: 'CONTRACT_AMENDMENT_CREATED',
      actorUserId,
      actorName: 'Contract Administrator',
      timestamp: now.toISOString(),
      details: `Amendment ${amendmentNumber} recorded. ${dto.changesSummary}.`,
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          'scope.screensQuota': newQuota,
          maxScreens: newQuota,
          remainingScreens: (contract.remainingScreens || 0) + (dto.additionalScreensQuota || 0),
          totalValue: newTotal,
          updatedAt: now,
        },
        $push: {
          amendments: amendmentRecord,
          auditTrail: auditEntry,
        } as any,
      },
    );
    await this.syncActiveWorkspace(contract._id, 'Contract amended');

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  async renewContract(
    contractId: string,
    renewalMonths: number = 12,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Sales or Admin staff can renew contracts.');
    }
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          lifecycleStatus: 1,
          contractNumber: 1,
          organizationId: 1,
          customer: 1,
          commercialTerms: 1,
          totalValue: 1,
          currency: 1,
          effectiveDate: 1,
          endDate: 1,
          scope: 1,
          billingTerms: 1,
          milestones: 1,
          'parties.customer': 1,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');
    if (contract.billingTerms) throw new BadRequestException('Scheduled contracts must be renewed through a new signed agreement.');
    if (contractState(contract) === 'TERMINATED') {
      throw new BadRequestException('A terminated contract cannot be renewed. Create a new contract instead.');
    }

    const now = new Date();
    const currentEnd = new Date(contract.endDate || now);
    currentEnd.setMonth(currentEnd.getMonth() + renewalMonths);
    const newEndDate = currentEnd.toISOString().slice(0, 10);

    const renewalRecord = {
      id: randomUUID(),
      renewedAt: now.toISOString(),
      additionalMonths: renewalMonths,
      previousEndDate: contract.endDate,
      newEndDate,
      status: 'ACTIVE',
    };

    const auditEntry = {
      id: randomUUID(),
      action: 'CONTRACT_RENEWED',
      actorUserId,
      actorName: 'Account Executive',
      timestamp: now.toISOString(),
      details: `Contract extended by ${renewalMonths} months. New expiration date: ${newEndDate}.`,
    };

    await this.contractsCol.updateOne(
      { _id: contract._id },
      {
        $set: {
          endDate: newEndDate,
          // Renewing extends the term; it neither activates an unpaid contract nor lifts a suspension.
          ...(contract.activationStatus === 'COMPLETED' && contractState(contract) !== 'SUSPENDED'
            ? { status: 'ACTIVE' }
            : {}),
          updatedAt: now,
        },
        $push: {
          renewals: renewalRecord,
          auditTrail: auditEntry,
        } as any,
      },
    );
    await this.syncActiveWorkspace(contract._id, 'Contract renewed');

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  async terminateContract(
    contractId: string,
    dto: TerminateContractDto,
    actorUserId: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[] },
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal Sales, Legal, or Admin staff can terminate contracts.');
    }
    const contract = await this.contractsCol.findOne(
      { _id: new Types.ObjectId(contractId) },
      {
        projection: {
          'parties.provider.signatureImageUrl': 0,
          'parties.provider.signatureImage': 0,
          'parties.provider.companySealUrl': 0,
          'parties.provider.officialSealImage': 0,
          'signingProcess.alsmSignatureImage': 0,
          'signingProcess.alsmOfficialSealImage': 0,
          'signingProcess.alsmSigner.signatureImageUrl': 0,
          'signingProcess.alsmSigner.signatureImage': 0,
          'signingProcess.alsmSigner.companySealUrl': 0,
          'signingProcess.alsmSigner.officialSealImage': 0,
        },
      },
    );
    if (!contract) throw new NotFoundException('Contract not found.');

    const now = new Date();
    const auditEntry = {
      id: randomUUID(),
      action: 'CONTRACT_TERMINATED',
      actorUserId,
      actorName: 'Legal Compliance Officer',
      timestamp: now.toISOString(),
      details: `Contract terminated on ${dto.effectiveTerminationDate}. Reason: ${dto.reason}`,
    };

    await this.connection.getClient().withSession((session) =>
      session.withTransaction(async () => {
        await this.contractsCol.updateOne(
          { _id: contract._id },
          {
            $set: {
              status: 'TERMINATED',
              lifecycleStatus: 'TERMINATED',
              terminationReason: dto.reason,
              terminatedAt: now,
              updatedAt: now,
            },
            $push: { auditTrail: auditEntry } as any,
          },
          { session },
        );
        await releaseContractWorkspace(this.connection.db!, session, contract, now);
      }),
    );

    const notifications = this.getNotificationsService();
    if (notifications) {
      const orgIdStr = contract.organizationId ? String(contract.organizationId) : undefined;
      if (orgIdStr) {
        await notifications
          .createForOrganizationMembers({
            organizationId: orgIdStr,
            roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
            excludeUserIds: [actorUserId],
            type: 'CONTRACT_TERMINATED',
            category: 'CONTRACT_BILLING',
            actorId: actorUserId,
            title: 'Enterprise Contract Terminated',
            message: `Contract ${contract.contractNumber || contractId} was terminated effective ${dto.effectiveTerminationDate}.`,
            resourceType: 'CONTRACT',
            resourceId: contractId,
            actionUrl: `/billing/contracts/${contractId}`,
            eventKey: `ctr-terminated-${contractId}`,
            metadata: { contractNumber: contract.contractNumber, reason: dto.reason },
          })
          .catch(() => {});
      }
    }

    return this.getContractDetail(contractId, undefined, { includeMedia: false });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 13. TEMPLATES & CLAUSES LIBRARY
  // ─────────────────────────────────────────────────────────────────────────────
  getTemplatesAndClauses() {
    return {
      templates: [
        {
          id: 'tmpl-msa-hybrid',
          title: CONTRACT_TITLES.ENTERPRISE_HYBRID_MSA.titleEn || CONTRACT_TITLES.ENTERPRISE_HYBRID_MSA.titleVi,
          titleVi: CONTRACT_TITLES.ENTERPRISE_HYBRID_MSA.titleVi,
          titleEn: CONTRACT_TITLES.ENTERPRISE_HYBRID_MSA.titleEn,
          type: 'ENTERPRISE_HYBRID_MSA',
          version: 'v2026.1',
          status: 'APPROVED',
          jurisdiction: 'Vietnam Civil & Commercial Law / Electronic Transactions Law 2023',
          summary:
            'Comprehensive legal framework covering modernization platform licensing and managed conversion services with AST acceptance commitments.',
        },
        {
          id: 'tmpl-sow-managed',
          title: CONTRACT_TITLES.MANAGED_CONVERSION_SOW.titleEn || CONTRACT_TITLES.MANAGED_CONVERSION_SOW.titleVi,
          titleVi: CONTRACT_TITLES.MANAGED_CONVERSION_SOW.titleVi,
          titleEn: CONTRACT_TITLES.MANAGED_CONVERSION_SOW.titleEn,
          type: 'MANAGED_CONVERSION_SOW',
          version: 'v2026.1',
          status: 'APPROVED',
          jurisdiction: 'Commercial Law & Law on Electronic Transactions 2023',
          summary:
            'Statement of Work for legacy codebase modernization (BMS, DSPF, COBOL) to React 19 and Spring Boot 3 Java with milestone acceptance and AST validation dossier.',
        },
        {
          id: 'tmpl-sub-self-service',
          title: CONTRACT_TITLES.SELF_SERVICE_SUBSCRIPTION.titleEn || CONTRACT_TITLES.SELF_SERVICE_SUBSCRIPTION.titleVi,
          titleVi: CONTRACT_TITLES.SELF_SERVICE_SUBSCRIPTION.titleVi,
          titleEn: CONTRACT_TITLES.SELF_SERVICE_SUBSCRIPTION.titleEn,
          type: 'SELF_SERVICE_SUBSCRIPTION',
          version: 'v2026.1',
          status: 'APPROVED',
          jurisdiction: 'Vietnam Law on Electronic Transactions 2023',
          summary:
            'Tiered access to ALSM Studio platform enabling customer technical teams to autonomously analyze and convert legacy code.',
        },
        {
          id: 'tmpl-nda-confidentiality',
          title: CONTRACT_TITLES.NON_DISCLOSURE_AGREEMENT.titleEn || CONTRACT_TITLES.NON_DISCLOSURE_AGREEMENT.titleVi,
          titleVi: CONTRACT_TITLES.NON_DISCLOSURE_AGREEMENT.titleVi,
          titleEn: CONTRACT_TITLES.NON_DISCLOSURE_AGREEMENT.titleEn,
          type: 'NON_DISCLOSURE_AGREEMENT',
          version: 'v2026.1',
          status: 'APPROVED',
          jurisdiction: 'Decree 13/2023/ND-CP & Cyber Information Security Law',
          summary:
            'Mutual non-disclosure terms protecting trade secrets, banking legacy codebase, and proprietary data compliance.',
        },
        {
          id: 'tmpl-order-form',
          title: CONTRACT_TITLES.ORDER_FORM.titleEn || CONTRACT_TITLES.ORDER_FORM.titleVi,
          titleVi: CONTRACT_TITLES.ORDER_FORM.titleVi,
          titleEn: CONTRACT_TITLES.ORDER_FORM.titleEn,
          type: 'ORDER_FORM',
          version: 'v2026.1',
          status: 'APPROVED',
          jurisdiction: 'Vietnam Commercial Law',
          summary:
            'Order form for purchasing additional modernization screen conversion quota or batch logic volume under the active Master Agreement.',
        },
        {
          id: 'tmpl-amendment',
          title: CONTRACT_TITLES.CONTRACT_AMENDMENT.titleEn || CONTRACT_TITLES.CONTRACT_AMENDMENT.titleVi,
          titleVi: CONTRACT_TITLES.CONTRACT_AMENDMENT.titleVi,
          titleEn: CONTRACT_TITLES.CONTRACT_AMENDMENT.titleEn,
          type: 'CONTRACT_AMENDMENT',
          version: 'v2026.1',
          status: 'APPROVED',
          jurisdiction: 'Civil Code 2015',
          summary:
            'Contract amendment addendum for extending terms, adjusting scope, or modifying commercial conditions of existing contracts.',
        },
      ],
      clauses: STANDARD_LEGAL_ARTICLES.map((a) => ({
        articleNumber: a.articleNumber,
        category: a.category,
        title: a.titleEn || a.titleVi,
        titleVi: a.titleVi,
        titleEn: a.titleEn,
        description: a.contentEn || a.contentVi,
        descriptionVi: a.contentVi,
        descriptionEn: a.contentEn,
        legalReference: a.legalReference,
        isMandatory: a.isMandatory,
      })),
      appendices: CONTRACT_APPENDICES.map((ap) => ({
        id: ap.id,
        title: ap.titleEn || ap.titleVi,
        titleEn: ap.titleEn,
        titleVi: ap.titleVi,
        summary: ap.summaryEn || ap.summaryVi,
        summaryEn: ap.summaryEn,
        summaryVi: ap.summaryVi,
      })),
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 14. SELECTABLE CUSTOMERS (ORGS & CONVERTED LEADS)
  // ─────────────────────────────────────────────────────────────────────────────
  private async findLeadCustomerOrganization(leadId?: string) {
    if (!leadId || !Types.ObjectId.isValid(leadId)) return null;
    const lead = await this.leadsCol.findOne({ _id: new Types.ObjectId(leadId) });
    if (!lead) return null;

    // The lead's organizationId scopes the CRM record. The converted ID identifies the customer tenant.
    const linkedId = String(
      lead.convertedOrganizationId ??
        (lead.provisioning?.status === 'COMPLETED' ? lead.provisioning.organizationId : '') ??
        '',
    );
    if (Types.ObjectId.isValid(linkedId)) {
      const organization = await this.orgsCol.findOne({ _id: new Types.ObjectId(linkedId) });
      if (organization) return organization;
    }

    const email = String(lead.signatoryEmail || lead.contactEmail || (lead as any).email || '')
      .trim()
      .toLowerCase();
    if (!email) return null;
    const user = await this.usersCol.findOne(
      { email, isActive: { $ne: false }, isLocked: { $ne: true } },
      { projection: { organizationId: 1 } },
    );
    if (!user) return null;
    const ownedTrial = {
      type: 'SELF_SERVICE',
      members: { $elemMatch: { userId: { $in: [user._id, String(user._id)] }, role: OrganizationRole.OWNER } },
    };
    const currentId = String(user.organizationId ?? '');
    if (Types.ObjectId.isValid(currentId)) {
      const organization = await this.orgsCol.findOne({ ...ownedTrial, _id: new Types.ObjectId(currentId) });
      if (organization) return organization;
    }
    const candidates = await this.orgsCol.find(ownedTrial).limit(2).toArray();
    if (candidates.length === 1) return candidates[0];

    if (Types.ObjectId.isValid(currentId)) {
      const fallbackOrg = await this.orgsCol.findOne({
        _id: new Types.ObjectId(currentId),
        type: { $nin: ['INTERNAL'] },
        members: { $elemMatch: { userId: { $in: [user._id, String(user._id)] } } },
      });
      if (fallbackOrg) return fallbackOrg;
    }
    return null;
  }

  async getSelectableCustomers(
    actor?: {
      userId?: string;
      email?: string;
      isPlatformAdmin?: boolean;
      roles?: string[];
    },
    selection: { leadId?: string; organizationId?: string } = {},
  ) {
    if (actor && !(await this.isAuthorizedInternalActor(actor))) {
      throw new ForbiddenException('Only internal staff can list selectable customers.');
    }
    const orgProjection = {
      name: 1,
      taxId: 1,
      contactEmail: 1,
      email: 1,
      contactPhone: 1,
      address: 1,
      representativeName: 1,
      representativeTitle: 1,
      legalProfile: 1,
    };
    const leadProjection = {
      company: 1,
      companyName: 1,
      contactName: 1,
      contactEmail: 1,
      email: 1,
      signatoryEmail: 1,
      phone: 1,
      taxId: 1,
      address: 1,
      representativeName: 1,
      representativeTitle: 1,
      contactTitle: 1,
      dealValue: 1,
      estimatedValue: 1,
      estimatedScreens: 1,
      estimatedPrograms: 1,
      stage: 1,
    };
    const [orgs, leads, recommended] = await Promise.all([
      this.orgsCol
        .find(
          {
            type: { $nin: ['SELF_SERVICE'] },
            name: { $not: /(?:'s Organization|'s Workspace|Personal Workspace)$/i },
          },
          { projection: orgProjection },
        )
        .sort({ name: 1 })
        .limit(100)
        .toArray(),
      this.leadsCol
        .find({ stage: { $nin: ['LOST'] } }, { projection: leadProjection })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray(),
      this.findLeadCustomerOrganization(selection.leadId),
    ]);
    if (
      selection.leadId &&
      Types.ObjectId.isValid(selection.leadId) &&
      !leads.some((lead) => String(lead._id) === selection.leadId)
    ) {
      const selectedLead = await this.leadsCol.findOne(
        { _id: new Types.ObjectId(selection.leadId) },
        { projection: leadProjection },
      );
      if (selectedLead) leads.unshift(selectedLead);
    }
    const requestedId = selection.organizationId;
    const requested =
      requestedId &&
      Types.ObjectId.isValid(requestedId) &&
      !orgs.some((organization) => String(organization._id) === requestedId)
        ? await this.orgsCol.findOne({ _id: new Types.ObjectId(requestedId) }, { projection: orgProjection })
        : null;
    const organizations = new Map(orgs.map((organization) => [String(organization._id), organization]));
    for (const match of [recommended, requested]) {
      if (match) organizations.set(String(match._id), match);
    }

    return {
      recommendedOrganizationId: recommended ? String(recommended._id) : undefined,
      organizations: [...organizations.values()].map((o) => {
        const legal = o.legalProfile || {};
        return {
          id: o._id.toString(),
          name: o.name || legal.legalCompanyName || 'Unnamed Organization',
          legalCompanyName: legal.legalCompanyName || '',
          hasSavedLegalProfile: Boolean(
            legal.taxId &&
            legal.legalCompanyName &&
            legal.registeredAddress &&
            legal.legalRepresentative,
          ),
          taxId: o.taxId || legal.taxId || '',
          contactEmail: o.contactEmail || o.email || legal.contactEmail || '',
          contactPhone: o.contactPhone || legal.contactPhone || '',
          businessAddress: o.address || legal.registeredAddress || '',
          representativeName: o.representativeName || legal.legalRepresentative || '',
          representativeTitle: o.representativeTitle || legal.representativeTitle || '',
        };
      }),
      leads: leads.map((l) => ({
        id: l._id.toString(),
        company: l.company || l.companyName || '',
        companyName: l.company || l.companyName || '',
        contactName: l.contactName || '',
        contactEmail: l.contactEmail || (l as any).email || '',
        email: (l as any).email || l.contactEmail || '',
        signatoryEmail: l.signatoryEmail || '',
        phone: l.phone || '',
        taxId: l.taxId || '',
        address: l.address || '',
        representativeName: l.representativeName || '',
        representativeTitle: l.representativeTitle || (l as any).contactTitle || '',
        dealValue: l.dealValue || 0,
        estimatedValue: l.estimatedValue || l.dealValue || 0,
        estimatedScreens: l.estimatedScreens || 0,
        estimatedPrograms: l.estimatedPrograms || 0,
        stage: l.stage,
      })),
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 15. VALIDATE CONTRACT INTEGRITY & READINESS
  // ─────────────────────────────────────────────────────────────────────────────
  private assertContractLegalReadiness(
    contract: any,
    customMessage = 'The contract does not yet contain valid legal information for the customer or its representative.',
  ): void {
    const validation = EnterpriseContractValidator.validate(contract);
    if (!validation.canIssueOfficialContract) {
      const firstError = validation.errors[0]?.messageEn;
      throw new BadRequestException({
        code: 'CONTRACT_LEGAL_INFO_INCOMPLETE',
        message: firstError ? `${customMessage} (${firstError})` : customMessage,
        details: validation.errors,
      });
    }
  }

  async validateContractIntegrity(
    contractIdOrNumber: string,
    actor?: { userId?: string; email?: string; isPlatformAdmin?: boolean; roles?: string[]; organizationId?: string },
  ) {
    let contract: any = null;
    if (Types.ObjectId.isValid(contractIdOrNumber)) {
      contract = await this.contractsCol.findOne({ _id: new Types.ObjectId(contractIdOrNumber) });
    }
    if (!contract) {
      contract = await this.contractsCol.findOne({ contractNumber: contractIdOrNumber });
    }
    if (!contract) throw new NotFoundException('Contract not found.');
    if (
      actor &&
      !(await this.isAuthorizedInternalActor(actor)) &&
      !(await this.hasCustomerContractOwnership(contract, actor))
    ) {
      throw new ForbiddenException('You are not authorized to validate this contract.');
    }

    return EnterpriseContractValidator.validate(contract);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 16. FORMAL LEGAL HTML DOCUMENT RENDERER (Clean Corporate Styling)
  // ─────────────────────────────────────────────────────────────────────────────
  renderContractHtml(contract: any, locale: 'vi' | 'en' | 'vi-en' = 'vi'): string {
    const configDict = {
      PROVIDER_LEGAL_NAME: this.config?.get<string>('PROVIDER_LEGAL_NAME'),
      PROVIDER_TAX_ID: this.config?.get<string>('PROVIDER_TAX_ID'),
      PROVIDER_REGISTERED_ADDRESS: this.config?.get<string>('PROVIDER_REGISTERED_ADDRESS'),
      PROVIDER_REPRESENTATIVE_NAME: this.config?.get<string>('PROVIDER_REPRESENTATIVE_NAME'),
      PROVIDER_REPRESENTATIVE_TITLE: this.config?.get<string>('PROVIDER_REPRESENTATIVE_TITLE'),
      PROVIDER_CONTACT_PHONE: this.config?.get<string>('PROVIDER_CONTACT_PHONE'),
      PROVIDER_CONTACT_EMAIL: this.config?.get<string>('PROVIDER_CONTACT_EMAIL'),
    };

    const docData = buildContractDocumentData(contract, configDict);
    const schedule = paymentScheduleDocument(contract.signedBillingTerms ?? contract.billingTerms);
    const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const scheduleHtml = schedule ? [
      '<section><h2>Payment Schedule</h2>',
      ...schedule.paragraphs.map(paragraph => '<p>' + escape(paragraph) + '</p>'),
      '<table><thead><tr>' + schedule.headings.map(title => '<th>' + title + '</th>').join('') + '</tr></thead><tbody>',
      ...schedule.rows.map(row => '<tr>' + row.map(cell => '<td>' + escape(cell) + '</td>').join('') + '</tr>'),
      '</tbody></table></section>',
    ].join('') : '';

    const isSigned =
      contract?.lifecycleStatus === 'COMPLETED' ||
      contract?.lifecycleStatus === 'CUSTOMER_SIGNED' ||
      contract?.signingProcess?.customerSigningStatus === 'SIGNED';

    const isDemoMode = Boolean(contract?.isDemoMode ?? process.env.DEMO_MODE !== 'false');

    return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <title>${docData.contractNumber} — ${docData.contractTitle}</title>
  <style>
    @page { size: A4; margin: 25mm 20mm 25mm 20mm; }
    body {
      font-family: 'Times New Roman', Times, serif;
      font-size: 13pt;
      line-height: 1.5;
      color: #000000;
      background: #ffffff;
      padding: 45px 55px;
      margin: 0 auto;
      max-width: 820px;
    }
    .national-header { text-align: center; margin-bottom: 22px; }
    .national-title { font-weight: bold; font-size: 13pt; text-transform: uppercase; margin-bottom: 3px; color: #000000; }
    .national-motto { font-size: 12.5pt; font-weight: bold; margin-bottom: 6px; color: #000000; }
    .national-line { width: 160px; height: 1px; background: #000000; margin: 8px auto 20px auto; }
    .contract-title { font-size: 15pt; font-weight: bold; text-transform: uppercase; text-align: center; color: #000000; margin: 18px 0 6px 0; }
    .contract-meta { text-align: center; font-size: 11pt; color: #222222; margin-bottom: 18px; }
    .preamble { text-align: justify; font-style: italic; font-size: 11pt; color: #222222; margin-bottom: 22px; line-height: 1.55; }
    .section-title { font-size: 12.5pt; font-weight: bold; color: #000000; text-transform: uppercase; margin-top: 20px; margin-bottom: 6px; }
    .parties-block { margin-bottom: 18px; font-size: 12pt; line-height: 1.55; }
    .party-title { font-weight: bold; font-size: 12pt; text-transform: uppercase; margin-top: 14px; margin-bottom: 4px; color: #000000; }
    .party-details { padding-left: 20px; }
    .lead-in { text-align: justify; font-size: 12pt; margin: 16px 0; color: #000000; }
    .article-block { margin-top: 18px; margin-bottom: 16px; text-align: justify; }
    .article-title { font-weight: bold; font-size: 12pt; color: #000000; text-transform: uppercase; margin-bottom: 6px; }
    .article-item { font-size: 12pt; line-height: 1.55; color: #000000; margin-bottom: 6px; text-align: justify; }
    .article-subitem { font-size: 12pt; line-height: 1.55; color: #000000; padding-left: 24px; margin-bottom: 4px; text-align: justify; }
    .signature-closing { text-align: justify; font-style: italic; font-size: 11pt; color: #222222; margin-top: 28px; margin-bottom: 24px; line-height: 1.5; }
    .signature-row { display: flex; justify-content: space-between; margin-top: 20px; page-break-inside: avoid; }
    .signature-col { width: 46%; text-align: center; font-size: 11pt; }
    .sig-heading { font-weight: bold; font-size: 12pt; text-transform: uppercase; color: #000000; }
    .sig-role { font-weight: bold; font-size: 11pt; color: #222222; margin-top: 2px; }
    .sig-title-info { font-size: 11pt; color: #444444; margin-top: 4px; }
    .sig-space { min-height: 90px; margin: 12px 0; display: flex; flex-direction: column; justify-content: center; align-items: center; }
    .sig-signed-box { font-size: 10pt; line-height: 1.45; text-align: center; color: #15803d; font-weight: bold; }
    .sig-meta { font-size: 8.5pt; color: #555555; font-style: italic; margin-top: 4px; font-weight: normal; }
    .sig-unsigned-label { font-style: italic; color: #666666; font-size: 10.5pt; }
    .sig-fullname { font-weight: bold; font-size: 12pt; color: #000000; margin-top: 6px; }
    .watermark-banner {
      padding: 6px 12px;
      margin-bottom: 20px;
      text-align: center;
      font-weight: bold;
      font-size: 9pt;
      letter-spacing: 0.5px;
      border: 1px solid #d1d5db;
      color: #6b7280;
      background: #f9fafb;
    }
    .watermark-banner.demo { color: #b91c1c; border-color: #fca5a5; background: #fff5f5; }
  </style>
</head>
<body>
  
  <div class="national-header">
    <div class="national-title">${docData.nationalHeader.country}</div>
    <div class="national-motto">${docData.nationalHeader.motto}</div>
    <div class="national-line"></div>
    <div class="contract-title">${docData.contractTitle}</div>
    <div class="contract-meta">
      Số: <strong>${docData.contractNumber}</strong><br/>
      Hôm nay, ${docData.effectiveDate.dateStr}, tại văn phòng ${docData.partyA.legalName}, các Bên gồm có:
    </div>
  </div>

  <div class="preamble">
    ${docData.preamble.map((p) => '- ' + p).join('<br/>')}
  </div>

  <div class="parties-block">
    <div class="party-title">${docData.partyA.roleHeader}</div>
    <div class="party-details">
      Tên doanh nghiệp: <strong>${docData.partyA.legalName}</strong><br/>
      Mã số doanh nghiệp / Mã số thuế: <strong>${docData.partyA.taxId}</strong><br/>
      Địa chỉ trụ sở chính: ${docData.partyA.address}<br/>
      Người đại diện theo pháp luật: <strong>${docData.partyA.representativeName}</strong><br/>
      Chức vụ: ${docData.partyA.representativeTitle}<br/>
      Điện thoại liên hệ: ${docData.partyA.phone}<br/>
      Thư điện tử (Email): ${docData.partyA.email}<br/>
      Tài khoản thanh toán: <strong>${docData.partyA.bankAccount || 'Chờ xác nhận thông tin ngân hàng bởi quản trị viên'}</strong>
    </div>

    <div class="party-title">${docData.partyB.roleHeader}</div>
    <div class="party-details">
      Tên doanh nghiệp: <strong>${docData.partyB.legalName}</strong><br/>
      Mã số doanh nghiệp / Mã số thuế: <strong>${docData.partyB.taxId}</strong><br/>
      Địa chỉ trụ sở: ${docData.partyB.address}<br/>
      Người đại diện theo pháp luật: <strong>${docData.partyB.representativeName}</strong><br/>
      Chức vụ: ${docData.partyB.representativeTitle}<br/>
      Điện thoại liên hệ: ${docData.partyB.phone}<br/>
      Thư điện tử (Email): ${docData.partyB.email}
    </div>
  </div>

  <div class="lead-in">
    Hai Bên cùng thống nhất ký kết Hợp đồng Dịch vụ này với các điều khoản cụ thể sau đây:
  </div>

  ${docData.articles
        .map(
          (article) => `
    <div class="article-block">
      <div class="article-title">${article.title}</div>
      ${article.items
              .map(
                (item) => `
        <div class="article-item">${item.clauseNumber}. ${item.text}</div>
        ${item.subItems
                    ? item.subItems
                      .map(
                        (sub) => `
          <div class="article-subitem">${sub.key} ${sub.text}</div>
        `,
                      )
                      .join('')
                    : ''
                  }
      `,
              )
              .join('')}
    </div>
  `,
        )
        .join('')}

  ${scheduleHtml}
  <div class="signature-closing">
    Hợp đồng này được lập thành 02 bản điện tử có giá trị pháp lý như nhau. Mỗi Bên giữ 01 bản để thực hiện. Các Bên xác nhận đã đọc, hiểu rõ và hoàn toàn đồng ý với toàn bộ các điều khoản và tiến hành ký tên dưới đây.
  </div>

  <div class="signature-row">
    <div class="signature-col">
      <div class="sig-heading">${docData.signatures.partyA.title}</div>
      <div class="sig-role">${docData.signatures.partyA.roleTitle}</div>
      <div class="sig-title-info">Chức vụ: ${docData.signatures.partyA.signerTitle}</div>
      <div class="sig-space">
        ${docData.signatures.partyA.isSigned
        ? `
          <div class="sig-signed-box">
            ${docData.signatures.partyA.officialSealImage ||
          docData.signatures.partyA.signatureImage
          ? `
              <div style="display: flex; align-items: center; justify-content: center; gap: 12px; margin-bottom: 6px;">
                ${docData.signatures.partyA.stampPosition === 'overlap'
            ? `
                  <div style="position: relative; width: 180px; height: 85px; display: flex; align-items: center; justify-content: center; margin: 0 auto;">
                    ${docData.signatures.partyA.officialSealImage ? `<img src="${docData.signatures.partyA.officialSealImage}" style="position: absolute; left: 10px; width: 80px; height: 80px; object-fit: contain; opacity: 0.85;" />` : ''}
                    ${docData.signatures.partyA.signatureImage ? `<img src="${docData.signatures.partyA.signatureImage}" style="position: relative; z-index: 2; max-height: 60px; max-width: 130px; object-fit: contain;" />` : ''}
                  </div>
                `
            : `
                  ${docData.signatures.partyA.officialSealImage ? `<img src="${docData.signatures.partyA.officialSealImage}" style="height: 70px; width: 70px; object-fit: contain;" />` : ''}
                  ${docData.signatures.partyA.signatureImage ? `<img src="${docData.signatures.partyA.signatureImage}" style="max-height: 55px; max-width: 130px; object-fit: contain;" />` : ''}
                `
          }
              </div>
            `
          : `<div style="font-weight: 700; color: #15803d; margin-bottom: 4px;">[ĐÃ KÝ ĐIỆN TỬ BỞI BÊN A]</div>`
        }
            <div class="sig-meta" style="font-size: 8pt; color: #15803d; border-top: 1px dashed #cbd5e1; padding-top: 4px;">
              ✓ Ký số xác thực: ${docData.signatures.partyA.certificateProvider || 'VNPT-CA'} (Serial: ${docData.signatures.partyA.certificateReference || 'VNPT-ECA-ALSM-01'})<br/>
              Thời gian: ${new Date(docData.signatures.partyA.signedAt || Date.now()).toLocaleString('vi-VN')}
            </div>
          </div>
        `
        : `
          <div class="sig-unsigned-label">(Ký, ghi rõ họ tên và đóng dấu)</div>
        `
      }
      </div>
      <div class="sig-fullname">${docData.signatures.partyA.signerName}</div>
    </div>

    <div class="signature-col">
      <div class="sig-heading">${docData.signatures.partyB.title}</div>
      <div class="sig-role">${docData.signatures.partyB.roleTitle}</div>
      <div class="sig-title-info">Chức vụ: ${docData.signatures.partyB.signerTitle}</div>
      <div class="sig-space">
        ${docData.signatures.partyB.isSigned
        ? `
          <div class="sig-signed-box">
            [ĐÃ KÝ ĐIỆN TỬ BỞI BÊN B]
            <div class="sig-meta">
              Thời gian: ${new Date(docData.signatures.partyB.signedAt || Date.now()).toLocaleString('vi-VN')}<br/>
              Chứng chỉ: ${docData.signatures.partyB.certificateReference || 'VNPT-ECA-CLIENT-VERIFIED'}
            </div>
          </div>
        `
        : `
          <div class="sig-unsigned-label">(Ký, ghi rõ họ tên và đóng dấu)</div>
        `
      }
      </div>
      <div class="sig-fullname">${docData.signatures.partyB.signerName}</div>
    </div>
  </div>
</body>
</html>`;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // PRIVATE HELPERS
  // ─────────────────────────────────────────────────────────────────────────────
  computeContractAndPaymentStatus(doc: any, invoice?: any): { contractStatus: string; paymentStatus: string } {
    const rawStatus = (doc.status || '').toString().trim();
    const rawLifecycle = (doc.lifecycleStatus || '').toString().trim().toUpperCase();
    const rawPayment = (doc.paymentStatus || '').toString().trim();
    const invoiceStatus = (invoice?.status || '').toString().trim().toUpperCase();

    // 1. Cancelled
    if (rawStatus.toUpperCase() === 'CANCELLED' || rawLifecycle === 'CANCELLED') {
      return { contractStatus: 'Cancelled', paymentStatus: doc.paymentStatus || 'Not Required' };
    }

    // 2. Completed
    if (rawStatus.toUpperCase() === 'COMPLETED' || rawLifecycle === 'COMPLETED_CLOSED') {
      return { contractStatus: 'Completed', paymentStatus: 'Payment Verified' };
    }

    // 2b. No longer in force: having been paid or activated once does not make it active.
    const state = contractState(doc);
    if (state === 'TERMINATED') return { contractStatus: 'Terminated', paymentStatus: doc.paymentStatus || 'Not Required' };
    if (state === 'SUSPENDED') return { contractStatus: 'Suspended', paymentStatus: doc.paymentStatus || 'Not Required' };
    if (state === 'EXPIRED' && (doc.activationStatus === 'COMPLETED' || rawStatus.toUpperCase() === 'EXPIRED')) {
      return { contractStatus: 'Expired', paymentStatus: doc.paymentStatus || 'Not Required' };
    }

    // 3. Active / Payment Verified
    if (
      rawStatus === 'Active' ||
      rawStatus === 'ACTIVE' ||
      rawPayment === 'Payment Verified' ||
      rawPayment === 'PAYMENT_VERIFIED' ||
      invoiceStatus === 'PAID' ||
      doc.activationStatus === 'COMPLETED'
    ) {
      return { contractStatus: 'Active', paymentStatus: 'Payment Verified' };
    }

    // 4. Payment Verification / Payment Submitted
    if (
      rawStatus === 'Payment Verification' ||
      rawStatus === 'PAYMENT_VERIFICATION' ||
      rawPayment === 'Payment Submitted' ||
      rawPayment === 'PAYMENT_SUBMITTED' ||
      invoiceStatus === 'PAYMENT_SUBMITTED'
    ) {
      return { contractStatus: 'Payment Verification', paymentStatus: 'Payment Submitted' };
    }

    // 5. Signed / Pending Payment
    const isCustomerSigned =
      doc.signingProcess?.customerSigningStatus === 'SIGNED' ||
      rawStatus === 'Signed' ||
      rawStatus === 'SIGNED' ||
      rawStatus === 'Pending Payment' ||
      rawStatus === 'PENDING_PAYMENT' ||
      rawLifecycle === 'CUSTOMER_SIGNED';

    if (isCustomerSigned) {
      return { contractStatus: 'Pending Payment', paymentStatus: 'Pending Payment' };
    }

    // 6. Pending Signature
    if (
      rawStatus === 'Pending Signature' ||
      rawStatus === 'PENDING_SIGNATURE' ||
      rawLifecycle === 'SENT_TO_CUSTOMER' ||
      rawLifecycle === 'READY_FOR_SIGNATURE'
    ) {
      return { contractStatus: 'Pending Signature', paymentStatus: 'Not Required' };
    }

    // 7. Draft
    return { contractStatus: 'Draft', paymentStatus: 'Not Required' };
  }

  private mapContractSummary(doc: any, invoice?: any) {
    const isCustomerSigned =
      doc.signingProcess?.customerSigningStatus === 'SIGNED' ||
      doc.status === 'SIGNED' ||
      doc.status === 'Signed' ||
      doc.status === 'Pending Payment' ||
      doc.status === 'Payment Verification' ||
      doc.status === 'ACTIVE' ||
      doc.status === 'Active' ||
      doc.lifecycleStatus === 'COMPLETED' ||
      doc.lifecycleStatus === 'CUSTOMER_SIGNED';

    const statusPair = this.computeContractAndPaymentStatus(doc, invoice);
    const isDemoMode = process.env.DEMO_MODE !== 'false';

    return {
      id: doc._id.toString(),
      contractNumber: doc.contractNumber,
      title: doc.title,
      organizationId: doc.organizationId?.toString(),
      organizationName: doc.organizationName || doc.customer?.companyName || 'Enterprise Partner',
      serviceMode: doc.serviceMode || 'HYBRID',
      contractType: doc.contractType || 'ENTERPRISE_HYBRID_MSA',
      status: statusPair.contractStatus,
      contractStatus: statusPair.contractStatus,
      paymentStatus: statusPair.paymentStatus,
      isDemoMode,
      lifecycleStatus: doc.lifecycleStatus || 'DRAFT',
      reviewStatus: doc.reviewStatus || 'NOT_SUBMITTED',
      plan: doc.plan || 'Enterprise Core Modernization',
      effectiveDate: doc.effectiveDate,
      endDate: doc.endDate,
      signedDate: doc.signedDate,
      totalValue: doc.totalValue || doc.commercialTerms?.totalValue || 0,
      currency: doc.currency || doc.commercialTerms?.currency || 'VND',
      screensQuota: doc.scope?.screensQuota || doc.maxScreens || 100,
      remainingScreens: doc.remainingScreens ?? doc.scope?.screensQuota ?? 100,
      customer: doc.customer || {
        companyName: doc.organizationName || 'Enterprise Partner',
        taxId: '0109988776',
        businessAddress: 'Hanoi, Vietnam',
        representativeName: 'Corporate Representative',
        representativeTitle: 'Director',
        contactEmail: 'partner@enterprise.io',
      },
      signingStatus: {
        alsm: doc.signingProcess?.providerSigningStatus === 'SIGNED' || doc.status === 'ACTIVE' || doc.status === 'Active',
        customer: isCustomerSigned,
      },
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  private async mapFullContract(doc: any, invoice?: any) {
    const summary = this.mapContractSummary(doc, invoice);
    const billing = doc.billingTerms && this.contractBilling ? await this.contractBilling.summarize(doc) : undefined;
    const isCustomerSigned = summary.signingStatus.customer;
    const isDemoMode = process.env.DEMO_MODE !== 'false';

    let invoiceDetails: any = null;
    let qrPayment: any = null;

    // QR payment section is available immediately so customers can scan and pay anytime (even during contract signing)
    const effectiveInvoice = invoice || {
      _id: doc._id,
      invoiceNumber: `INV-${doc.contractNumber.replace('ALSM-CTR-', '')}`,
      amount: doc.totalValue || doc.commercialTerms?.totalValue || 0,
      currency: doc.currency || doc.commercialTerms?.currency || 'VND',
      status: 'PENDING',
      createdAt: doc.createdAt || new Date(),
      items: [],
      paymentMethod: 'VIETQR_BANK_TRANSFER',
    };

    if (!doc.billingTerms) {
      const money = invoiceFinancials(effectiveInvoice);
      const refCode = effectiveInvoice.invoiceNumber;
      invoiceDetails = {
        id: effectiveInvoice._id?.toString(),
        invoiceNumber: refCode,
        ...money,
        status: effectiveInvoice.status || 'PENDING',
        dueDate: effectiveInvoice.dueDate,
        createdAt: effectiveInvoice.createdAt,
        paidAt: effectiveInvoice.paidAt || null,
        items: effectiveInvoice.items || [],
        paymentMethod: effectiveInvoice.paymentMethod,
        transactionRef: effectiveInvoice.transactionRef || null,
      };
      const payment = await this.invoicePayments?.details(
        money.totalAmountVnd,
        money.currency,
        refCode,
      );
      qrPayment =
        payment?.status === 'READY'
          ? {
            ...payment,
            paymentInstructions: [
              'Use the displayed approved account, exact invoice amount and reference. Submit payment proof for finance verification.',
            ],
          }
          : null;
    }

    // RULE: Do not activate Web 3 access before payment verification.
    const isPaymentVerified =
      summary.paymentStatus === 'Payment Verified' ||
      summary.contractStatus === 'Active' ||
      summary.contractStatus === 'Completed' ||
      doc.activationStatus === 'COMPLETED';

    // Paid is not the same as provisioned: the portal is ready only once the workspace was activated.
    const isProvisioned = contractState(doc) === 'EFFECTIVE';
    const web3Activation = {
      isActivated: isProvisioned,
      status: isProvisioned ? 'ACTIVE' : 'LOCKED',
      activationStatus: isProvisioned
        ? 'COMPLETED'
        : isPaymentVerified
          ? doc.activationStatus === 'FAILED'
            ? 'PROVISIONING_FAILED'
            : 'PENDING_PROVISIONING'
          : 'PENDING_PAYMENT_VERIFICATION',
      errorCode: isProvisioned ? null : (doc.activationError?.code ?? null),
      web3PortalUrl: process.env.WEB3_URL || 'http://localhost:3003',
      organizationId: doc.organizationId ? doc.organizationId.toString() : null,
      activatedAt: isProvisioned ? doc.activatedAt || doc.updatedAt || null : null,
      message: isProvisioned
        ? 'Partner Portal Web 3 access is active and provisioned.'
        : isPaymentVerified
          ? 'Payment is confirmed. The workspace has not been provisioned for this contract yet; ALSM support has to complete it.'
          : 'Partner Portal Web 3 access is locked. It will be activated once payment is confirmed and verified by Admin.',
    };

    let paymentConfirmationStatus = 'Pending Payment';
    if (summary.paymentStatus === 'Payment Verified') {
      paymentConfirmationStatus = 'Verified & Confirmed by Admin';
    } else if (summary.paymentStatus === 'Payment Submitted') {
      paymentConfirmationStatus = 'Submitted by Customer — Awaiting Admin Verification';
    } else if (summary.paymentStatus === 'Not Required') {
      paymentConfirmationStatus = 'Not Required (Pending Signature)';
    }

    return {
      ...summary,
      ...(billing && !billing.legacy ? { paymentStatus: billing.paymentStatus } : {}),
      billingTerms: doc.billingTerms,
      signedBillingTerms: doc.signedBillingTerms,
      billing,
      invoice: invoiceDetails,
      qrPayment,
      paymentInstructions: qrPayment?.paymentInstructions || null,
      paymentConfirmationStatus,
      web3Activation,
      customer: doc.customer || {
        companyName: doc.organizationName || 'Enterprise Partner',
        taxId: '0109988776',
        businessAddress: 'Hanoi, Vietnam',
        representativeName: 'Corporate Representative',
        representativeTitle: 'Managing Director',
        contactEmail: 'partner@enterprise.io',
      },
      parties: doc.parties || {
        provider: {
          legalName: 'ALSM Technology Solutions JSC',
          brandName: 'ALSM Enterprise Platform',
          taxId: '0109876543',
          headquarters: '8th Floor, ALSM Modernization Center, Duy Tan, Cau Giay, Hanoi, Vietnam',
          signatoryName: 'Dr. Nguyen Van Tien',
          signatoryTitle: 'General Director / Legal Representative',
          contactEmail: 'contracts@alsm.io',
        },
        customer: doc.customer || {},
      },
      scope: doc.scope || {
        screensQuota: 1000,
        programsQuota: 500,
        storageGb: 50,
        targetTechnology: 'React 19 + TypeScript + Spring Boot 3 Java',
        supportTier: 'Dedicated Enterprise SLA (2h response)',
        slaCommitment: '99.9% Uptime with Deterministic AST Validation',
        deliverables: [],
      },
      commercialTerms: doc.commercialTerms || {
        subtotal: doc.totalValue || 75000,
        discountPercent: 0,
        discountAmount: 0,
        vatRate: 10,
        vatAmount: (doc.totalValue || 75000) * 0.1,
        totalValue: (doc.totalValue || 75000) * 1.1,
        currency: doc.currency || 'VND',
        paymentStructure: 'MILESTONE_BASED',
        bankAccountInfo: '',
        paymentTermsDays: 'Net 15 days upon milestone invoice',
      },
      clauses: doc.clauses && doc.clauses.length > 0 ? doc.clauses : DEFAULT_LEGAL_CLAUSES,
      milestones: doc.milestones || [],
      paymentSchedule: doc.paymentSchedule || [],
      signingProcess: doc.signingProcess || {
        providerSigningStatus: 'NOT_SIGNED',
        customerSigningStatus: 'NOT_SIGNED',
        documentSha256: 'pending-generation',
      },
      serviceUsage: {
        screensQuota: doc.scope?.screensQuota || 1000,
        usedScreens: doc.usedScreens || 0,
        remainingScreens: doc.remainingScreens ?? doc.scope?.screensQuota ?? 1000,
        programsQuota: doc.scope?.programsQuota || 500,
        usedPrograms: 0,
        storageQuotaGb: doc.scope?.storageGb || 50,
        usedStorageGb: 0,
      },
      amendments: doc.amendments || [],
      renewals: doc.renewals || [],
      auditTrail: doc.auditTrail || [],
      paymentAuditTrail: (doc.auditTrail || []).filter(
        (a: any) =>
          (a.action || '').includes('PAYMENT') ||
          (a.action || '').includes('INVOICE') ||
          (a.action || '').includes('CONTRACT_SIGNED') ||
          (a.action || '').includes('PROVISION') ||
          (a.action || '').includes('ACTIVATION'),
      ),
    };
  }

  private generateDefaultMilestones(serviceMode: string, effectiveDate: string, endDate: string) {
    if (serviceMode === 'SELF_SERVICE') {
      return [
        {
          id: 'ms-1',
          title: 'Milestone 1: Workspace Activation & SDK Provisioning',
          description: 'Autonomous workspace provisioning, AST compiler license keys, and API credentials.',
          targetDate: effectiveDate,
          paymentPercentage: 50,
          deliverables: ['Dedicated tenant cluster', 'CLI & Web 3 workspace credentials', 'Screen parsing quota'],
          status: 'COMPLETED' as const,
        },
        {
          id: 'ms-2',
          title: 'Milestone 2: Annual Platform Maintenance & Upgrades',
          description: 'Quarterly AST parser enhancements, bug patches, and developer support.',
          targetDate: endDate,
          paymentPercentage: 50,
          deliverables: ['Quarterly engine updates', 'Continuous compliance audit'],
          status: 'PENDING' as const,
        },
      ];
    }

    return [
      {
        id: 'ms-1',
        title: 'Milestone 1: Legacy Extraction & Architecture Blueprint',
        description: 'Complete analysis of legacy BMS maps, copybooks, and batch dependencies.',
        targetDate: effectiveDate,
        paymentPercentage: 30,
        deliverables: ['Legacy Architecture Assessment', 'Component inventory matrix', 'Target schema specifications'],
        status: 'COMPLETED' as const,
      },
      {
        id: 'ms-2',
        title: 'Milestone 2: Deterministic AST Conversion & Validation',
        description: 'Automated synthesis of React 19 UI components and Spring Boot 3 microservices.',
        targetDate: this.calculateIntermediateDate(effectiveDate, endDate, 0.6),
        paymentPercentage: 40,
        deliverables: ['Synthesized frontend bundles', 'Spring Boot backend microservices', 'AST compliance report'],
        status: 'IN_PROGRESS' as const,
      },
      {
        id: 'ms-3',
        title: 'Milestone 3: Final Acceptance & Production Handover',
        description: 'User acceptance testing, gap remediation, and certified production deliverables handover.',
        targetDate: endDate,
        paymentPercentage: 30,
        deliverables: ['Production deployment bundle', 'Certified sign-off dossier', '30-day warranty coverage'],
        status: 'PENDING' as const,
      },
    ];
  }

  private generatePaymentSchedule(milestones: any[], totalValue: number, currency: string) {
    return milestones.map((m, idx) => ({
      installment: `Stage ${idx + 1}`,
      title: m.title,
      dueDate: m.targetDate,
      percentage: m.paymentPercentage,
      amount: Math.round((totalValue * m.paymentPercentage) / 100),
      currency,
      status: m.status === 'COMPLETED' ? 'PAID' : 'PENDING',
    }));
  }

  private calculateIntermediateDate(start: string, end: string, ratio: number): string {
    const s = new Date(start).getTime();
    const e = new Date(end).getTime();
    if (!s || !e || e <= s) return end;
    const inter = new Date(s + (e - s) * ratio);
    return inter.toISOString().slice(0, 10);
  }
}
