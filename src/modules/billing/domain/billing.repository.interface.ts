import { ClientSession } from 'mongoose';
import { KeysetPaginationMeta } from '../../../shared/pagination/keyset-pagination';
import {
  BillingCycle,
  InvoiceStatus,
  PaymentStatus,
  PlanTier,
  QuoteRequestStatus,
  SubscriptionStatus,
} from './billing.types';
import type { ContractState } from '../../crm/domain/contract-entitlement';

export interface SubscriptionProps {
  id: string;
  userId: string;
  organizationId: string;
  planTier: PlanTier;
  planName: string;
  billingCycle: BillingCycle;
  status: SubscriptionStatus;
  amountVnd: number;
  trialEndsAt?: Date;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  cancelledAt?: Date;
  cancelReason?: string;
  cancelFeedback?: string;
  suspensionReason?: string;
  suspendedAt?: Date;
  suspendedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface InvoiceProps {
  id: string;
  userId: string;
  organizationId: string;
  subscriptionId?: string;
  contractId?: string;
  contractNumber?: string;
  invoiceNumber: string;
  planTier: PlanTier;
  planName: string;
  subtotalVnd?: number;
  vatRate?: number;
  taxAmountVnd?: number;
  amountVnd: number;
  currency?: string;
  totalAmountVnd?: number;
  status: InvoiceStatus;
  billingPeriodStart: Date;
  billingPeriodEnd: Date;
  dueDate?: Date;
  paidAt?: Date;
  paymentMethod?: string;
  cassoTransactionId?: string;
  items?: any[];
  createdAt?: Date;
}

export interface PaymentProps {
  id: string;
  userId: string;
  organizationId: string;
  subscriptionId?: string;
  invoiceId?: string;
  contractId?: string;
  contractNumber?: string;
  planTier: PlanTier;
  amountVnd: number;
  status: PaymentStatus;
  referenceCode: string;
  qrDataUrl: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  expiresAt: Date;
  paidAt?: Date;
  cassoTransactionId?: string;
  createdAt?: Date;
}

export interface PlanProps {
  id: string;
  tier: PlanTier;
  name: string;
  description: string;
  monthlyPriceVnd: number;
  annualPriceVnd: number;
  isPopular: boolean;
  maxProjects: number;
  maxScreensPerMonth: number;
  storageGb: number;
  features: string[];
  sortOrder?: number;
  isActive?: boolean;
}

export interface ISubscriptionRepository {
  findById(id: string): Promise<SubscriptionProps | null>;
  findActiveByUser(userId: string, session?: ClientSession): Promise<SubscriptionProps | null>;
  findLatestByUser(userId: string, session?: ClientSession): Promise<SubscriptionProps | null>;
  create(props: Omit<SubscriptionProps, 'id'>, session?: ClientSession): Promise<SubscriptionProps>;
  updatePlan(id: string, props: Pick<SubscriptionProps, 'planTier' | 'planName' | 'billingCycle' | 'status' | 'amountVnd' | 'currentPeriodStart' | 'currentPeriodEnd'>, session?: ClientSession): Promise<SubscriptionProps | null>;
  updateStatus(id: string, status: SubscriptionStatus, suspension?: { reason: string; actorUserId: string }, session?: ClientSession): Promise<SubscriptionProps | null>;
  cancel(id: string, reason: string, feedback?: string): Promise<SubscriptionProps | null>;
}

export interface InvoiceQueryOptions {
  userId?: string;
  userEmail?: string;
  organizationId?: string;
  organizationIds?: string[];
  contractNumber?: string;
  status?: InvoiceStatus;
  planTier?: PlanTier;
  startDate?: Date | string;
  endDate?: Date | string;
  search?: string;
  cursor?: string;
  limit?: number;
}

export interface IInvoiceRepository {
  findById(id: string): Promise<InvoiceProps | null>;
  findRecentByUser(userId: string, limit?: number): Promise<InvoiceProps[]>;
  findByOrganizationId?(organizationId: string, limit?: number): Promise<InvoiceProps[]>;
  findByInvoiceNumber?(invoiceNumber: string): Promise<InvoiceProps | null>;
  findByContractNumber?(contractNumber: string): Promise<InvoiceProps | null>;
  findByContractId?(contractId: string): Promise<InvoiceProps | null>;
  findInvoices?(options: InvoiceQueryOptions): Promise<{
    items: InvoiceProps[];
    pagination: KeysetPaginationMeta;
    limit: number;
  }>;
  countDocuments(): Promise<number>;
  create(props: Omit<InvoiceProps, 'id'>): Promise<InvoiceProps>;
  markPaid(id: string, paymentMethod: string, cassoTxId?: string): Promise<InvoiceProps | null>;
}

export interface IPaymentRepository {
  findById(id: string): Promise<PaymentProps | null>;
  findPending(): Promise<PaymentProps[]>;
  findByReferenceCode?(referenceCode: string): Promise<PaymentProps | null>;
  findByInvoiceId?(invoiceId: string): Promise<PaymentProps | null>;
  create(props: Omit<PaymentProps, 'id'>): Promise<PaymentProps>;
  updateStatus(
    id: string,
    status: PaymentStatus,
    paidAt?: Date,
    cassoTxId?: string,
  ): Promise<PaymentProps | null>;
  claimPending?(
    id: string,
    paidAt: Date,
    cassoTxId: string,
  ): Promise<PaymentProps | null>;
  releaseClaim?(id: string): Promise<void>;
}

export interface BankConfigProps {
  id?: string;
  bankId: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  isActive?: boolean;
  approvedBy?: string;
  approvedAt?: Date;
}

export interface IPlanRepository {
  findAllActive(): Promise<PlanProps[]>;
  findByTier(tier: PlanTier): Promise<PlanProps | null>;
  seedDefaults(defaults: PlanProps[]): Promise<void>;
  createOrUpdate(plan: Omit<PlanProps, 'id'>): Promise<PlanProps>;
}

export interface IBankConfigRepository {
  getActiveConfig(): Promise<BankConfigProps>;
  seedDefaults(defaultConfig: BankConfigProps): Promise<void>;
  updateConfig(props: Partial<BankConfigProps>): Promise<BankConfigProps>;
}

export interface OrganizationQuotaProps {
  organizationId?: string;
  planTier: string;
  planName: string;
  contractNumber?: string;
  maxScreens: number;
  maxPrograms?: number;
  maxProjects: number;
  maxStorageGb: number;
  isTrial: boolean;
  /** Why the workspace's contract is or is not in force; undefined when it has no contract. */
  contractStatus?: ContractPlanStatus;
  /** Quota of a contract is consumed from its activation on, not from the trial that preceded it. */
  quotaPeriodStart?: Date;
}

export type ContractPlanStatus = ContractState | 'WORKSPACE_NOT_ACTIVATED' | 'WORKSPACE_SUSPENDED';

/** CONF-07: one unit is one screen or one program that was converted successfully at least once. */
export interface ConvertedUnits {
  screens: number;
  programs: number;
}

export interface IBillingUsageRepository {
  findActiveSubscription(userId: string): Promise<SubscriptionProps | null>;
  countProjectsByOrganization(organizationId: string): Promise<number>;
  countProgramsByOrganization?(organizationId: string): Promise<number>;
  calculateStorageUsageGb?(organizationId: string): Promise<number>;
  /** Counts jobs completed successfully in the organization's billing period. */
  countConversionsByOrganizationSince(organizationId: string, sinceDate: Date): Promise<number>;
  /** Reports successful conversion jobs grouped by completion month. */
  getMonthlyConversions(
    organizationId: string,
    sinceDate: Date,
  ): Promise<Array<{ month: string; count: number }>>;
  countConvertedUnits?(organizationId: string, sinceDate: Date): Promise<ConvertedUnits>;
  /** The requested workspace if the user belongs to it, otherwise their own; null when there is none. */
  findMemberOrganizationId?(userId: string, requestedId?: string): Promise<string | null>;
  findOrganizationQuota?(organizationId: string, userId?: string): Promise<OrganizationQuotaProps | null>;
}

export interface QuoteRequestProps {
  id: string;
  userId: string;
  organizationId: string;
  fullName: string;
  companyName: string;
  email: string;
  phone?: string;
  message?: string;
  currentPlanTier: PlanTier;
  status: QuoteRequestStatus;
  statusReason?: string;
  appealMessage?: string;
  appealStatus?: 'PENDING' | 'APPROVED' | 'DECLINED';
  appealResponse?: string;
  appealedAt?: Date;
  appealResolvedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IQuoteRequestRepository {
  findById(id: string, session?: ClientSession): Promise<QuoteRequestProps | null>;
  findPendingByUser(userId: string): Promise<QuoteRequestProps | null>;
  findLatestByUser(userId: string): Promise<QuoteRequestProps | null>;
  findAll(
    filters?: { status?: QuoteRequestStatus },
    cursor?: string,
    limit?: number,
  ): Promise<{ items: QuoteRequestProps[]; pagination: KeysetPaginationMeta; limit: number }>;
  create(props: Omit<QuoteRequestProps, 'id'>): Promise<QuoteRequestProps>;
  updateStatus(id: string, status: QuoteRequestStatus, reason?: string, session?: ClientSession, expectedStatus?: QuoteRequestStatus): Promise<QuoteRequestProps | null>;
  submitAppeal(id: string, message: string): Promise<QuoteRequestProps | null>;
  resolveAppeal(id: string, status: 'APPROVED' | 'DECLINED', response?: string, session?: ClientSession): Promise<QuoteRequestProps | null>;
}

export const SUBSCRIPTION_REPOSITORY = Symbol('SUBSCRIPTION_REPOSITORY');
export const INVOICE_REPOSITORY = Symbol('INVOICE_REPOSITORY');
export const PAYMENT_REPOSITORY = Symbol('PAYMENT_REPOSITORY');
export const PLAN_REPOSITORY = Symbol('PLAN_REPOSITORY');
export const BANK_CONFIG_REPOSITORY = Symbol('BANK_CONFIG_REPOSITORY');
export const BILLING_USAGE_REPOSITORY = Symbol('BILLING_USAGE_REPOSITORY');
export const QUOTE_REQUEST_REPOSITORY = Symbol('QUOTE_REQUEST_REPOSITORY');
