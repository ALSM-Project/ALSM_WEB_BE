import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsIn,
  IsNumber,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Max,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  BillingCycle,
  InvoiceStatus,
  PaymentStatus,
  PlanTier,
  QuoteRequestStatus,
  SubscriptionStatus,
} from '../domain/billing.types';

// ═════════════════════════════════════════════════════════════════
// ─── REQUEST DTOs
// ═════════════════════════════════════════════════════════════════

export class CreateSubscriptionDto {
  @ApiProperty({
    enum: PlanTier,
    example: PlanTier.PROFESSIONAL,
    description: 'Plan tier to subscribe to',
  })
  @IsEnum(PlanTier)
  planTier!: PlanTier;

  @ApiProperty({
    enum: BillingCycle,
    example: BillingCycle.MONTHLY,
    description: 'Billing cycle interval (MONTHLY or ANNUAL)',
  })
  @IsEnum(BillingCycle)
  billingCycle!: BillingCycle;
}

export class UpgradeSubscriptionDto {
  @ApiProperty({
    enum: PlanTier,
    example: PlanTier.PROFESSIONAL,
    description: 'Target plan tier to upgrade to',
  })
  @IsEnum(PlanTier)
  targetPlanTier!: PlanTier;
}

export class RequestEnterpriseQuoteDto {
  @ApiProperty({
    example: 'John Doe',
    description: 'Full name of contact person',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  fullName!: string;

  @ApiProperty({
    example: 'ACME Corp',
    description: 'Organization or enterprise company name',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  companyName!: string;

  @ApiProperty({
    example: 'johndoe@acme.com',
    description: 'Work email address for quote delivery',
  })
  @IsEmail()
  @IsNotEmpty()
  @MaxLength(254)
  email!: string;

  @ApiPropertyOptional({
    example: '+84901234567',
    description: 'Phone number for enterprise consultation',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  @Matches(/^[+]?[(]?[0-9]{1,4}[)]?[-\s./0-9]{6,20}$/, {
    message: 'Phone number must be a valid international or local phone format (8-20 digits)',
  })
  phone?: string;

  @ApiPropertyOptional({
    example:
      'We require custom on-premise deployment and full legacy modernization for 500+ screens.',
    description: 'Custom modernization requirements and scope description',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  message?: string;
}

export class SubmitEnterpriseAppealDto {
  @ApiProperty({ example: 'We have corrected the issue and would like the suspension reviewed.', maxLength: 2000 })
  @IsString()
  @IsNotEmpty()
  @MinLength(10)
  @MaxLength(2000)
  message!: string;
}

export class ResolveEnterpriseAppealDto {
  @ApiProperty({ enum: ['APPROVED', 'DECLINED'] })
  @IsIn(['APPROVED', 'DECLINED'])
  decision!: 'APPROVED' | 'DECLINED';

  @ApiPropertyOptional({ maxLength: 1000, description: 'Optional explanation shown to the customer' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  response?: string;
}

export class ListQuoteRequestsQueryDto {
  @ApiPropertyOptional({
    enum: QuoteRequestStatus,
    description: 'Filter quote requests by status (PENDING, CONTACTED, APPROVED, SUSPENDED, REJECTED, CLOSED)',
  })
  @IsOptional()
  @IsEnum(QuoteRequestStatus)
  status?: QuoteRequestStatus;

  @ApiPropertyOptional({ description: 'Opaque keyset pagination cursor' })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ example: 10, description: 'Number of records per page' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class UpdateQuoteRequestStatusDto {
  @ApiProperty({
    enum: QuoteRequestStatus,
    example: QuoteRequestStatus.CONTACTED,
    description: 'APPROVED activates or restores Enterprise access; SUSPENDED requires a reason and blocks Enterprise access; REJECTED declines the request. CLOSED is retained for legacy data.',
  })
  @IsEnum(QuoteRequestStatus)
  @IsNotEmpty()
  status!: QuoteRequestStatus;

  @ApiPropertyOptional({ example: 'Repeated abuse of service quotas', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class CancelSubscriptionDto {
  @ApiProperty({
    example: 'Price is too high for our current project scope',
    description: 'Reason for cancelling the subscription',
  })
  @IsString()
  @IsNotEmpty()
  reason!: string;

  @ApiPropertyOptional({
    example: 'Could improve automated token extraction speed.',
    description: 'Optional additional feedback',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  feedback?: string;
}

export class UpdateBankConfigDto {
  @IsString()
  @Matches(/^\d{6}$/)
  bankId!: string;

  @IsString()
  @IsNotEmpty()
  bankName!: string;

  @IsString()
  @Matches(/^\d{4,34}$/)
  accountNumber!: string;

  @IsString()
  @IsNotEmpty()
  accountName!: string;
}

export class CreatePaymentDto {
  @ApiProperty({
    enum: PlanTier,
    example: PlanTier.PROFESSIONAL,
    description: 'Target plan tier for payment',
  })
  @IsEnum(PlanTier)
  planTier!: PlanTier;

  @ApiProperty({
    enum: BillingCycle,
    example: BillingCycle.MONTHLY,
    description: 'Billing cycle (MONTHLY or ANNUAL)',
  })
  @IsEnum(BillingCycle)
  billingCycle!: BillingCycle;

  @ApiPropertyOptional({
    example: 499000,
    description: 'Custom payment amount in VND (defaults to plan catalog price)',
  })
  @IsOptional()
  @IsNumber()
  amountVnd?: number;
}

export class CassoTransaction {
  @ApiProperty({ example: 123456, description: 'Casso transaction ID' })
  @IsNumber()
  id!: number;

  @ApiPropertyOptional({
    example: 'MBVCB.123456789',
    description: 'Bank transaction reference ID',
  })
  @IsOptional()
  @IsString()
  tid?: string;

  @ApiPropertyOptional({
    example: 'FT123456',
    description: 'Transaction reference ID (V2)',
  })
  @IsOptional()
  @IsString()
  reference?: string;

  @ApiProperty({
    example: 'ALSM8821 NAP TIEN PRO',
    description: 'Transaction description containing payment reference code',
  })
  @IsString()
  description!: string;

  @ApiProperty({ example: 499000, description: 'Transferred amount in VND' })
  @IsNumber()
  amount!: number;

  @ApiPropertyOptional({
    example: 12500000,
    description: 'Cumulative bank account balance after transaction',
  })
  @IsOptional()
  @IsNumber()
  cusum_balance?: number;

  @ApiPropertyOptional({
    example: 12500000,
    description: 'Running balance after transaction (V2)',
  })
  @IsOptional()
  @IsNumber()
  runningBalance?: number;

  @ApiPropertyOptional({
    example: '2026-09-05 14:30:00',
    description: 'Transaction timestamp',
  })
  @IsOptional()
  @IsString()
  when?: string;

  @ApiPropertyOptional({
    example: '2026-09-05 14:30:00',
    description: 'Transaction date time (V2)',
  })
  @IsOptional()
  @IsString()
  transactionDateTime?: string;

  @ApiPropertyOptional({
    example: '2026-09-05',
    description: 'Booking date (V2)',
  })
  @IsOptional()
  @IsString()
  booking_date?: string;

  @ApiPropertyOptional({
    example: '090123456789',
    description: 'Bank sub-account ID',
  })
  @IsOptional()
  @IsString()
  bank_sub_acc_id?: string;

  @ApiPropertyOptional({ example: '123456789' })
  @IsOptional()
  @IsString()
  accountNumber?: string;

  @ApiPropertyOptional({ example: 'MBBank' })
  @IsOptional()
  @IsString()
  bankName?: string;

  @ApiPropertyOptional({ example: 'MB' })
  @IsOptional()
  @IsString()
  bankAbbreviation?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  virtualAccountNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  virtualAccountName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  counterAccountName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  counterAccountNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  counterAccountBankId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  counterAccountBankName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  currency?: string;
}

export class CassoWebhookPayload {
  @ApiPropertyOptional({
    example: 0,
    description: 'Error code from Casso (0 = success)',
  })
  @IsOptional()
  @IsNumber()
  error?: number;

  @ApiPropertyOptional({
    description: 'List or single bank transaction received (Casso test call sends single object)',
  })
  @IsOptional()
  data?: CassoTransaction[] | CassoTransaction;
}

// ═════════════════════════════════════════════════════════════════
// ─── RESPONSE DTOs (FOR SWAGGER DOCUMENTATION & CLIENT GENERATION)
// ═════════════════════════════════════════════════════════════════

export class PlanResponseDto {
  @ApiProperty({ enum: PlanTier, example: PlanTier.PROFESSIONAL })
  id!: PlanTier;

  @ApiProperty({ example: 'Professional' })
  name!: string;

  @ApiProperty({
    example: 'Advanced AI capabilities for high-velocity engineering workflows.',
  })
  description!: string;

  @ApiProperty({ example: 499000, description: 'Monthly price in VND' })
  monthlyPrice!: number;

  @ApiProperty({ example: 399000, description: 'Annual price per month in VND' })
  annualPrice!: number;

  @ApiProperty({ example: true })
  isPopular!: boolean;

  @ApiProperty({
    type: [String],
    example: [
      'Unlimited Projects',
      '100 Screens per month',
      '50GB Storage',
      'AI-assisted structural mapping',
      'Code review workflow',
      'Priority email support',
    ],
  })
  features!: string[];
}

export class SubscriptionResponseDto {
  @ApiProperty({ example: '66d9c84e1234567890abcdef' })
  id!: string;

  @ApiProperty({ enum: PlanTier, example: PlanTier.PROFESSIONAL })
  planTier!: PlanTier;

  @ApiProperty({ example: 'Professional' })
  planName!: string;

  @ApiProperty({ enum: SubscriptionStatus, example: SubscriptionStatus.ACTIVE })
  status!: SubscriptionStatus;

  @ApiProperty({ enum: BillingCycle, example: BillingCycle.MONTHLY })
  billingCycle!: BillingCycle;

  @ApiProperty({ example: 499000 })
  amountVnd!: number;

  @ApiPropertyOptional({ example: '2026-09-19T20:00:00.000Z', nullable: true })
  trialEndsAt?: Date | string | null;

  @ApiProperty({ example: '2026-09-05T20:00:00.000Z' })
  currentPeriodStart!: Date | string;

  @ApiProperty({ example: '2026-10-05T20:00:00.000Z' })
  currentPeriodEnd!: Date | string;

  @ApiPropertyOptional({ example: null, nullable: true })
  cancelledAt?: Date | string | null;

  @ApiProperty({ example: '2026-09-05T20:00:00.000Z' })
  createdAt!: Date | string;
}

export class CancelSubscriptionResponseDto {
  @ApiProperty({ example: '66d9c84e1234567890abcdef' })
  id!: string;

  @ApiProperty({ enum: SubscriptionStatus, example: SubscriptionStatus.CANCELLED })
  status!: SubscriptionStatus;

  @ApiProperty({ example: '2026-09-05T20:30:00.000Z' })
  cancelledAt!: Date | string;

  @ApiProperty({
    example: '2026-10-05T20:00:00.000Z',
    description: 'Access continues until the end of paid period',
  })
  accessUntil!: Date | string;
}

export class UpgradePlanInfoDto {
  @ApiProperty({ enum: PlanTier, example: PlanTier.PROFESSIONAL })
  tier!: PlanTier;

  @ApiProperty({ example: 'Professional' })
  name!: string;

  @ApiPropertyOptional({ example: 499000 })
  amountVnd?: number;

  @ApiPropertyOptional({ example: 499000 })
  monthlyPriceVnd?: number;

  @ApiPropertyOptional({
    type: [String],
    example: ['Unlimited Projects', '100 Screens per month', '50GB Storage'],
  })
  features?: string[];
}

export class ProrationDto {
  @ApiProperty({
    example: 120000,
    description: 'Remaining credit from current subscription in VND',
  })
  creditRemainingVnd!: number;

  @ApiProperty({ example: 400000, description: 'Prorated cost for target subscription in VND' })
  proratedNewCostVnd!: number;

  @ApiProperty({ example: 280000, description: 'Net amount due today in VND' })
  dueTodayVnd!: number;

  @ApiProperty({ example: 24, description: 'Number of remaining days in billing cycle' })
  remainingDays!: number;
}

export class UpgradePreviewResponseDto {
  @ApiProperty({ type: UpgradePlanInfoDto })
  currentPlan!: UpgradePlanInfoDto;

  @ApiProperty({ type: UpgradePlanInfoDto })
  targetPlan!: UpgradePlanInfoDto;

  @ApiProperty({ type: ProrationDto })
  proration!: ProrationDto;
}

export class InvoiceResponseDto {
  @ApiProperty({ example: '66d9c84e1234567890abcdef' })
  id!: string;

  @ApiProperty({ example: 'INV-2026-0001' })
  invoiceNumber!: string;

  @ApiProperty({ example: 'Professional' })
  planName!: string;

  @ApiProperty({ example: 499000 })
  amountVnd!: number;

  @ApiProperty({ enum: InvoiceStatus, example: InvoiceStatus.PAID })
  status!: InvoiceStatus;

  @ApiProperty({ example: '2026-09-05T20:00:00.000Z' })
  billingPeriodStart!: Date | string;

  @ApiProperty({ example: '2026-10-05T20:00:00.000Z' })
  billingPeriodEnd!: Date | string;

  @ApiPropertyOptional({ example: '2026-09-05T20:05:00.000Z', nullable: true })
  paidAt?: Date | string | null;

  @ApiPropertyOptional({ example: 'QR Bank Transfer', nullable: true })
  paymentMethod?: string | null;

  @ApiProperty({ example: '2026-09-05T20:00:00.000Z' })
  createdAt!: Date | string;
}

export class InvoiceDownloadResponseDto {
  @ApiProperty({ example: 'Invoice PDF generated successfully' })
  message!: string;

  @ApiProperty({ example: '/api/v1/billing/invoices/sample-receipt.pdf' })
  downloadUrl!: string;

  @ApiPropertyOptional({ example: 'INV-2026-0001' })
  invoiceNumber?: string;

  @ApiPropertyOptional({ example: 'INV-2026-0001.pdf' })
  filename?: string;
}

export class UsageStatsItemDto {
  @ApiProperty({ example: 12, description: 'Used quantity in current cycle' })
  used!: number;

  @ApiProperty({ example: 100, description: 'Maximum allowed (-1 for unlimited)' })
  max!: number;
}

export class UsageStorageDto {
  @ApiProperty({ example: 2.5, description: 'Used storage in GB' })
  usedGb!: number;

  @ApiProperty({ example: 50, description: 'Maximum storage limit in GB (-1 for unlimited)' })
  maxGb!: number;
}

export class MonthlyConversionItemDto {
  @ApiProperty({ example: 'Sep', description: 'Month name abbreviation' })
  month!: string;

  @ApiProperty({ example: 45, description: 'Total conversions processed in this month' })
  count!: number;
}

export class UsageStatsPlanDto {
  @ApiPropertyOptional({ enum: PlanTier, example: PlanTier.PROFESSIONAL })
  tier?: PlanTier;

  @ApiPropertyOptional({ example: 'Professional' })
  name?: string;

  @ApiPropertyOptional({ example: 'ALSM-CTR-2026-9A52' })
  contractNumber?: string;

  @ApiPropertyOptional({ example: true })
  isContractPlan?: boolean;

  @ApiPropertyOptional({ example: 'EFFECTIVE', description: 'Why the workspace contract is or is not in force' })
  contractStatus?: string;
}

export class UsagePeriodDto {
  @ApiProperty({ description: 'Conversions are counted from this moment on' })
  start!: Date;

  @ApiProperty({ enum: ['CONTRACT', 'MONTH'] })
  basis!: 'CONTRACT' | 'MONTH';
}

export class UsageStatsResponseDto {
  @ApiProperty({ type: UsageStatsPlanDto })
  plan!: UsageStatsPlanDto;

  @ApiProperty({ type: UsagePeriodDto })
  period!: UsagePeriodDto;

  @ApiProperty({ type: UsageStatsItemDto })
  screens!: UsageStatsItemDto;

  @ApiProperty({ type: UsageStatsItemDto })
  programs!: UsageStatsItemDto;

  @ApiProperty({ type: UsageStatsItemDto })
  projects!: UsageStatsItemDto;

  @ApiProperty({ type: UsageStorageDto })
  storage!: UsageStorageDto;

  @ApiProperty({ type: [MonthlyConversionItemDto] })
  monthlyConversions!: MonthlyConversionItemDto[];
}

export class PaymentOrderResponseDto {
  @ApiProperty({ example: '66d9c84e1234567890abcdef' })
  paymentId!: string;

  @ApiPropertyOptional({ example: '66d9c84e1234567890abcdef', nullable: true })
  subscriptionId?: string | null;

  @ApiProperty({ example: 'INV-2026-0001' })
  invoiceNumber!: string;

  @ApiProperty({ example: 'PROFESSIONAL' })
  planName!: string;

  @ApiProperty({ example: 499000 })
  amountVnd!: number;

  @ApiProperty({ example: 'VND' })
  currency!: string;

  @ApiProperty({ example: 'ALSM8821' })
  referenceCode!: string;

  @ApiProperty({
    example:
      'https://img.vietqr.io/image/MB-090123456789-compact2.png?amount=499000&addInfo=ALSM8821&accountName=CONG%20TY%20COPHANA%20ALSM%20SOFTWARE',
    description: 'Direct URL to VietQR code image',
  })
  qrDataUrl!: string;

  @ApiProperty({ example: 'MBBank (Ngan hang Quan doi)' })
  bankName!: string;

  @ApiProperty({ example: '090123456789' })
  accountNumber!: string;

  @ApiProperty({ example: 'CONG TY COPHANA ALSM SOFTWARE' })
  accountName!: string;

  @ApiProperty({ example: '2026-09-05T20:45:00.000Z' })
  expiresAt!: string;
}

export class PaymentStatusResponseDto {
  @ApiProperty({ enum: PaymentStatus, example: PaymentStatus.COMPLETED })
  status!: PaymentStatus;

  @ApiPropertyOptional({ example: '2026-09-05T20:32:00.000Z', nullable: true })
  paidAt!: Date | string | null;

  @ApiProperty({ example: 499000 })
  amountVnd!: number;
}

export class CassoWebhookResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiPropertyOptional({ example: 1, description: 'Number of transactions processed' })
  processed?: number;

  @ApiPropertyOptional({ example: 1, description: 'Number of transactions successfully matched' })
  matched?: number;

  @ApiPropertyOptional({ example: 'No transactions to process' })
  message?: string;

  @ApiPropertyOptional({ example: 'Casso reported an error' })
  error?: string;
}

export class QuoteRequestResponseDto {
  @ApiProperty({ example: '66d9c84e1234567890abcdef' })
  id!: string;

  @ApiProperty({ enum: QuoteRequestStatus, example: QuoteRequestStatus.PENDING })
  status!: QuoteRequestStatus;

  @ApiPropertyOptional({ example: 'Repeated abuse of service quotas' })
  statusReason?: string;

  @ApiPropertyOptional({ example: 'We corrected the issue and request a review.' })
  appealMessage?: string;

  @ApiPropertyOptional({ enum: ['PENDING', 'APPROVED', 'DECLINED'] })
  appealStatus?: 'PENDING' | 'APPROVED' | 'DECLINED';

  @ApiPropertyOptional()
  appealResponse?: string;

  @ApiPropertyOptional()
  appealedAt?: Date | string;

  @ApiPropertyOptional()
  appealResolvedAt?: Date | string;

  @ApiProperty({ example: 'John Doe' })
  fullName!: string;

  @ApiProperty({ example: 'ACME Corp' })
  companyName!: string;

  @ApiProperty({ example: 'johndoe@acme.com' })
  email!: string;

  @ApiPropertyOptional({ example: '+84901234567' })
  phone?: string;

  @ApiPropertyOptional({ example: 'We require custom on-premise deployment.' })
  message?: string;

  @ApiProperty({ enum: PlanTier, example: PlanTier.STARTER })
  currentPlanTier!: PlanTier;

  @ApiProperty({ example: '2026-09-25T09:00:00.000Z' })
  createdAt!: Date | string;
}

// ═════════════════════════════════════════════════════════════════
// ─── INVOICE DTOs (View Invoices Workflow)
// ═════════════════════════════════════════════════════════════════

export class ListInvoicesQueryDto {
  @ApiPropertyOptional({ description: 'Opaque keyset pagination cursor' })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ example: 20, default: 20, description: 'Items per page (max 100)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ enum: InvoiceStatus, description: 'Filter by invoice payment status' })
  @IsOptional()
  @IsEnum(InvoiceStatus)
  status?: InvoiceStatus;

  @ApiPropertyOptional({ enum: PlanTier, description: 'Filter by plan tier (e.g. ENTERPRISE, PROFESSIONAL)' })
  @IsOptional()
  @IsEnum(PlanTier)
  planTier?: PlanTier;

  @ApiPropertyOptional({ description: 'Filter by organization ID (enterprise scope)' })
  @IsOptional()
  @IsString()
  organizationId?: string;

  @ApiPropertyOptional({ description: 'Search term matching invoice number or plan name' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Start date filter ISO string' })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiPropertyOptional({ description: 'End date filter ISO string' })
  @IsOptional()
  @IsString()
  endDate?: string;
}

export class InvoiceLineItemDto {
  @ApiProperty({ example: 'Enterprise Modernization License' })
  description!: string;

  @ApiProperty({ example: 1 })
  quantity!: number;

  @ApiProperty({ example: 150000000 })
  unitPriceVnd!: number;

  @ApiProperty({ example: 150000000 })
  amountVnd!: number;
}

export class InvoicePaymentDetailsDto {
  @ApiProperty({ example: 'MB Bank (Military Commercial Joint Stock Bank)' })
  bankName!: string;

  @ApiProperty({ example: '090123456789' })
  accountNumber!: string;

  @ApiProperty({ example: 'CONG TY CO PHAN ALSM SOFTWARE' })
  accountName!: string;

  @ApiProperty({ example: 'ALSM20260001' })
  referenceCode!: string;

  @ApiPropertyOptional({ example: 'https://img.vietqr.io/image/...' })
  qrDataUrl?: string;
}

export class InvoiceDetailResponseDto extends InvoiceResponseDto {
  @ApiPropertyOptional({ example: '66d9c84e1234567890abcdef' })
  organizationId?: string;

  @ApiPropertyOptional({ example: 'TechCorp Enterprise' })
  organizationName?: string;

  @ApiPropertyOptional({ example: '66d9c84e1234567890abcdef' })
  userId?: string;

  @ApiPropertyOptional({ example: 'John Doe' })
  customerName?: string;

  @ApiPropertyOptional({ example: 'john@techcorp.com' })
  customerEmail?: string;

  @ApiProperty({ example: 'VND' })
  currency!: string;

  @ApiProperty({ example: 150000000 })
  subtotalVnd!: number;

  @ApiProperty({ example: 0.1, description: 'Tax rate (0.1 for 10% VAT)' })
  taxRate!: number;

  @ApiProperty({ example: 15000000, description: 'Tax amount in VND' })
  taxAmountVnd!: number;

  @ApiProperty({ example: 165000000, description: 'Total amount including tax in VND' })
  totalAmountVnd!: number;

  @ApiProperty({ type: [InvoiceLineItemDto] })
  lineItems!: InvoiceLineItemDto[];

  @ApiPropertyOptional({ type: InvoicePaymentDetailsDto })
  paymentDetails?: InvoicePaymentDetailsDto;

  @ApiProperty({ example: '/api/v1/billing/invoices/66d9c84e1234567890abcdef/receipt.pdf' })
  downloadUrl!: string;
}

export class KeysetPaginationDto {
  @ApiPropertyOptional({ type: String, nullable: true })
  nextCursor!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  previousCursor!: string | null;

  @ApiProperty({ example: true })
  hasNextPage!: boolean;

  @ApiProperty({ example: false })
  hasPreviousPage!: boolean;
}

export class PaginatedInvoicesResponseDto {
  @ApiProperty({ type: [InvoiceResponseDto] })
  items!: InvoiceResponseDto[];

  @ApiProperty({ example: 20 })
  limit!: number;

  @ApiProperty({ type: KeysetPaginationDto })
  pagination!: KeysetPaginationDto;
}
