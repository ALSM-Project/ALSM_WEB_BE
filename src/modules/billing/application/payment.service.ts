import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ModuleRef } from '@nestjs/core';
import { generateCleanBankQrDataUrl } from '../../../shared/utils/bank-qr.helper';
import { EnterpriseContractService } from '../../crm/application/enterprise-contract.service';
import { ContractBillingService, containsScheduledReference } from '../../crm/application/contract-billing.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { ConfigService } from '@nestjs/config';
import { CassoTransaction, PaymentStatus, PlanTier } from '../domain/billing.types';
import { BillingService } from './billing.service';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { BankAccountService } from '../../bank-accounts/application/services/bank-account.service';
import { isApprovedBankConfig, resolveApprovedBankConfig } from './invoice-payment.service';
import {
  BANK_CONFIG_REPOSITORY,
  IBankConfigRepository,
  BankConfigProps,
  IPaymentRepository,
  PAYMENT_REPOSITORY,
} from '../domain/billing.repository.interface';

@Injectable()
export class PaymentService implements OnModuleInit {
  private readonly logger = new Logger(PaymentService.name);

  private webhookLogs: Array<{
    id: string;
    timestamp: string;
    clientIp?: string;
    headers?: Record<string, string>;
    transactionsCount: number;
    matchedCount: number;
    transactions: any[];
    matchedDetails: any[];
    error?: string;
  }> = [];

  private isSyncingCasso = false;
  private processedCassoTxIds = new Set<number>();
  private activePaymentClaims = new Set<string>();
  private syncIntervalTimer: any = null;
  private lastSyncTimestamp = 0;

  constructor(
    @Inject(PAYMENT_REPOSITORY)
    private readonly paymentRepo: IPaymentRepository,
    @Inject(BANK_CONFIG_REPOSITORY)
    private readonly bankConfigRepo: IBankConfigRepository,
    private readonly billingService: BillingService,
    private readonly configService: ConfigService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly contractBilling?: ContractBillingService,
    @Optional() private readonly bankAccounts?: BankAccountService,
  ) {}

  recordWebhookLog(logEntry: any) {
    this.webhookLogs.unshift(logEntry);
    if (this.webhookLogs.length > 100) {
      this.webhookLogs.pop();
    }

    try {
                  const logDir = path.resolve(process.cwd(), 'logs');
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }
      const logFile = path.join(logDir, 'casso-webhook.log');
      const line = `[${logEntry.timestamp}] [IP: ${logEntry.clientIp || 'unknown'}] TX: ${logEntry.transactionsCount}, Matched: ${logEntry.matchedCount} | Details: ${JSON.stringify(logEntry.matchedDetails)} | Error: ${logEntry.error || 'none'}\n`;
      fs.appendFileSync(logFile, line, 'utf8');
    } catch (e: any) {
      this.logger.warn(`Failed to write to casso-webhook.log: ${e.message}`);
    }
  }

  getWebhookLogs() {
    return {
      total: this.webhookLogs.length,
      currentCloudflareUrl: 'https://socks-die-thick-originally.trycloudflare.com',
      logs: this.webhookLogs,
    };
  }

  async onModuleInit() {

    // ─── START AUTOMATIC CASSO BANK TRANSACTION SYNC ───
    const cassoKey = this.configService.get<string>('CASSO_API_KEY');
    if (cassoKey) {
      setTimeout(() => this.syncCassoTransactions().catch(() => {}), 1000);

      // Each tick only calls Casso while an invoice awaits payment (otherwise just a cheap
      // Mongo count), so a short period keeps QR payments fast without idle API traffic.
      this.syncIntervalTimer = setInterval(() => {
        this.syncCassoTransactions().catch(() => {});
      }, this.cassoSyncIntervalMs());
    } else {
      this.logger.warn('CASSO_API_KEY not configured. Background auto-sync is disabled.');
    }
  }

  // ─── Direct Casso API Synchronization Method ───────────────
  async syncCassoTransactions(force = false) {
    const cassoApiKey = this.configService.get<string>('CASSO_API_KEY');
    if (!cassoApiKey || this.isSyncingCasso) return { synced: 0, matched: 0 };

    const isFirstSync = this.lastSyncTimestamp === 0;
    // Throttle Casso API calls (checkout pages poll every few seconds) unless forced
    const now = Date.now();
    if (!force && now - this.lastSyncTimestamp < this.cassoSyncMinGapMs()) {
      return { synced: 0, matched: 0, throttled: true };
    }

    const enterpriseContractService = this.moduleRef.get(EnterpriseContractService, { strict: false });
    const hasInvoicesCol = Boolean(enterpriseContractService && enterpriseContractService['invoicesCol']);
    try {
      const [, pendingCount] = await Promise.all([
        this.requireApprovedBank(),
        hasInvoicesCol
          ? enterpriseContractService['invoicesCol'].countDocuments({
              status: { $in: ['ISSUED', 'PARTIALLY_PAID', 'PENDING', 'PAYMENT_SUBMITTED', 'PROCESSING', 'Pending Payment', 'Payment Verification'] },
            })
          : Promise.resolve(1),
      ]);
      if (hasInvoicesCol && pendingCount === 0) {
        return { synced: 0, matched: 0, skipped: true, reason: 'NO_PENDING_INVOICES' };
      }
    } catch (err: any) {
      if (err?.status === 400 || err?.status === 409 || String(err?.message || '').includes('bank')) {
        return { synced: 0, matched: 0, reason: 'BANK_CONFIRMATION_REQUIRED' };
      }
      // non-blocking fallback for countDocuments
    }

    this.lastSyncTimestamp = now;
    this.isSyncingCasso = true;
    try {
      const cleanKey = cassoApiKey.trim();
      const pageSize = isFirstSync || force ? 30 : 10;
      const response = await fetch(`https://oauth.casso.vn/v2/transactions?page=1&pageSize=${pageSize}&sort=DESC`, {
        headers: {
          Authorization: `Apikey ${cleanKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        return { synced: 0, matched: 0 };
      }

      const resData = (await response.json()) as any;
      const records = resData?.data?.records;

      if (Array.isArray(records) && records.length > 0) {
        const incomingTxs = records.filter(
          (r: any) => r.amount > 0 && !this.processedCassoTxIds.has(Number(r.id)),
        );

        if (incomingTxs.length > 0) {
          const formattedTxs: CassoTransaction[] = incomingTxs.map((r: any) => ({
            id: r.id,
            amount: r.amount,
            description: r.description,
            when: r.when,
            accountNumber: r.accountNumber,
            currency: r.currency,
            bank_sub_acc_id: r.bank_sub_acc_id,
            subAccId: r.subAccId,
            corresponsiveName: r.corresponsiveName,
            corresponsiveAccount: r.corresponsiveAccount,
            corresponsiveBankId: r.corresponsiveBankId,
            corresponsiveBankName: r.corresponsiveBankName,
          }));

          const result = await this.handleCassoWebhook(formattedTxs, 'CASSO_API_POLLER');

          for (const tx of formattedTxs) {
            this.processedCassoTxIds.add(Number(tx.id));
          }

          return { synced: incomingTxs.length, matched: result.matched };
        }
      }
      return { synced: 0, matched: 0 };
    } catch (err: any) {
      return { synced: 0, matched: 0, error: err.message };
    } finally {
      this.isSyncingCasso = false;
    }
  }

  // ─── Bank Config Get / Update ─────────────────────────────

  /** Background sync period (default 3s). */
  private cassoSyncIntervalMs(): number {
    return Number(this.configService.get('CASSO_SYNC_INTERVAL_MS')) || 3000;
  }

  /** Minimum gap between two Casso API calls (default 2.5s so 3s interval ticks are never dropped by timer jitter). */
  private cassoSyncMinGapMs(): number {
    const configured = Number(this.configService.get('CASSO_SYNC_MIN_GAP_MS'));
    if (Number.isFinite(configured) && configured > 0 && configured < this.cassoSyncIntervalMs()) {
      return configured;
    }
    return Math.max(2000, this.cassoSyncIntervalMs() - 500);
  }

  private async requireApprovedBank() { // 72 hours expiry (bỏ giới hạn 15 phút)
    const bank = await resolveApprovedBankConfig(this.bankConfigRepo, this.bankAccounts);
    if (!isApprovedBankConfig(bank)) {
      throw new ForbiddenException('Receiving bank account must be confirmed by an administrator.');
    }
    return bank;
  }

  // ─── Bank Config Get / Update ─────────────────────────────

  async getBankConfig() {
    const resolved = await resolveApprovedBankConfig(this.bankConfigRepo, this.bankAccounts);
    if (resolved) {
      return resolved;
    }
    return this.bankConfigRepo.getActiveConfig();
  }

  async updateBankConfig(props: Partial<BankConfigProps>, actorUserId?: string) {
    const permissions = actorUserId
      ? await this.moduleRef
          .get(EffectivePermissionsService, { strict: false })
          .getEffectivePermissions(actorUserId)
      : [];
    if (!actorUserId || !permissions.includes('billing.payments.configure'))
      throw new ForbiddenException('Receiving bank configuration permission is required.');
    return this.bankConfigRepo.updateConfig({
      bankId: props.bankId,
      bankName: props.bankName,
      accountNumber: props.accountNumber,
      accountName: props.accountName,
      isActive: true,
      approvedBy: actorUserId,
      approvedAt: new Date(),
    });
  }

  // ─── Casso Webhook Validation ─────────────────────────────

  private sortObjectKeys(obj: unknown): unknown {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map((item) => this.sortObjectKeys(item));
    return Object.keys(obj as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = this.sortObjectKeys((obj as Record<string, unknown>)[key]);
        return acc;
      }, {});
  }

  validateCassoWebhook(
    authHeader?: string,
    secureToken?: string,
    _isTestCall = false,
    payload?: unknown,
  ): boolean {
    const expectedKey =
      this.configService.get<string>('CASSO_WEBHOOK_TOKEN') || this.configService.get<string>('CASSO_API_KEY');
    if (!expectedKey) return false; // dev mode default

    const cleanExpected = expectedKey.replace(/[\r\n\s]/g, '').trim();
    if (!cleanExpected) return false;

    // Support Casso Webhook V2 HMAC-SHA512 header: X-Casso-Signature: t=<ts>,v1=<hex>
    if (secureToken && secureToken.includes('t=') && secureToken.includes('v1=') && payload !== undefined) {
      const parts = secureToken.split(',').map((p) => p.trim());
      const tPart = parts.find((p) => p.startsWith('t='));
      const v1Part = parts.find((p) => p.startsWith('v1='));
      const timestamp = tPart?.slice(2).trim();
      const signatureV1 = v1Part?.slice(3).trim().toLowerCase();
      if (timestamp && signatureV1) {
        const sorted = this.sortObjectKeys(payload);
        const message = `${timestamp}.${JSON.stringify(sorted)}`;
        const computed = createHmac('sha512', cleanExpected).update(message).digest('hex').toLowerCase();
        const expectedBuf = Buffer.from(computed);
        const receivedBuf = Buffer.from(signatureV1);
        if (receivedBuf.length === expectedBuf.length && timingSafeEqual(expectedBuf, receivedBuf)) {
          return true;
        }
      }
    }

    const candidate = (secureToken || authHeader || '').replace(/^Apikey\s+/i, '').trim();
    const cleanCandidate = candidate.replace(/[\r\n\s]/g, '').trim();

    const expected = Buffer.from(cleanExpected);
    const received = Buffer.from(cleanCandidate);
    return expected.length > 0 && received.length === expected.length && timingSafeEqual(expected, received);
  }

  // ─── VietQR Payment Order Creation ────────────────────────

  async createQRPayment(
    userId: string,
    organizationId: string,
    planTier: PlanTier,
    amountVnd: number,
    subscriptionId?: string,
    invoiceId?: string,
  ) {
    await this.contractBilling?.assertLegacyInvoice(invoiceId);
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const referenceCode = `ALSM${randomSuffix}`;

    const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000); // 72 hours expiry (bỏ giới hạn 15 phút)

    // Fetch active bank account configuration from MongoDB
    const bank = await this.requireApprovedBank();
    const qrDataUrl = await generateCleanBankQrDataUrl({
      bankBin: bank.bankId,
      accountNumber: bank.accountNumber,
      accountName: bank.accountName,
      amount: amountVnd,
      message: referenceCode,
    });

    const payment = await this.paymentRepo.create({
      userId,
      organizationId,
      subscriptionId,
      invoiceId,
      planTier,
      amountVnd,
      status: PaymentStatus.PENDING,
      referenceCode,
      qrDataUrl,
      bankName: bank.bankName,
      accountNumber: bank.accountNumber,
      accountName: bank.accountName,
      expiresAt,
    });



    return {
      paymentId: payment.id,
      subscriptionId: payment.subscriptionId,
      invoiceNumber: payment.invoiceId || 'INV-PENDING',
      planName: planTier,
      amountVnd: payment.amountVnd,
      currency: 'VND',
      referenceCode: payment.referenceCode,
      qrDataUrl: payment.qrDataUrl,
      bankName: payment.bankName,
      accountNumber: payment.accountNumber,
      accountName: payment.accountName,
      expiresAt: payment.expiresAt.toISOString(),
    };
  }

  // ─── Check Payment Status (Polling Endpoint) ──────────────

  async getPaymentStatus(paymentId: string, actorUserId?: string, isPlatformAdmin = false) {
    const payment = await this.paymentRepo.findById(paymentId);
    if (!payment) throw new NotFoundException('Payment not found');
    if (actorUserId && !isPlatformAdmin && String(payment.userId) !== actorUserId) {
      throw new ForbiddenException('You are not authorized to inspect this payment');
    }

    if (payment.status === PaymentStatus.PENDING && new Date() > payment.expiresAt) {
      await this.paymentRepo.updateStatus(paymentId, PaymentStatus.EXPIRED);
      return { status: PaymentStatus.EXPIRED, paidAt: null, amountVnd: payment.amountVnd };
    }

    return {
      status: payment.status,
      paidAt: payment.paidAt,
      amountVnd: payment.amountVnd,
    };
  }

  // ─── Casso Webhook Handler ───────────────────────────────

  async handleCassoWebhook(
    transactions: CassoTransaction[],
    clientIp?: string,
    headers?: Record<string, string>,
  ) {
    const receivingBank = await this.requireApprovedBank();
    let matchedCount = 0;
    const matchedDetails: any[] = [];
    let processingError: string | undefined;

    try {
      for (const tx of transactions) {
        let isTxMatched = false;

        const description = (tx.description || '').toUpperCase();
        const normalizedDesc = description.replace(/[^A-Z0-9]/g, '');
        if (containsScheduledReference(description)) {
          const result = await this.contractBilling?.reconcile(tx, receivingBank.accountNumber);
          if (result?.matched) {
            matchedCount++;
            matchedDetails.push({ type: 'SCHEDULE_PAYMENT', txId: tx.id });
            if (result.contractId) {
              try {
                await this.contractBilling?.activateIfEligible(result.contractId);
              } catch (err: any) {
                await new Promise((r) => setTimeout(r, 150));
                await this.contractBilling?.activateIfEligible(result.contractId).catch((retryErr: any) => {
                  this.logger.error(
                    `Scheduled payment recorded for ${result.contractId}, but activation requires retry: ${retryErr?.message || err?.message || 'unknown error'}`,
                  );
                });
              }
            }
          }
          continue;
        }
        if (await this.contractBilling?.hasRecordedTransaction(tx.id, receivingBank.accountNumber)) continue;

        // 1. Check pending individual payments in paymentRepo
        const pendingPayments = await this.paymentRepo.findPending();

        for (const payment of pendingPayments) {
          const refUpper = payment.referenceCode.toUpperCase();
          const refClean = refUpper.replace(/[^A-Z0-9]/g, '');

          const isMatched = description.includes(refUpper) || normalizedDesc.includes(refClean);

          const currencyOk = !tx.currency || String(tx.currency).toUpperCase() === 'VND';
          if (isMatched && currencyOk && tx.amount >= payment.amountVnd) {
            if (this.activePaymentClaims.has(payment.id)) {
              continue;
            }
            this.activePaymentClaims.add(payment.id);
            const cassoTxId = String(tx.id);
            let claimed: any = null;
            try {
              claimed = this.paymentRepo.claimPending
                ? await this.paymentRepo.claimPending(payment.id, new Date(), cassoTxId)
                : await this.paymentRepo.updateStatus(
                    payment.id,
                    PaymentStatus.COMPLETED,
                    new Date(),
                    cassoTxId,
                  );
            } catch (claimErr) {
              this.activePaymentClaims.delete(payment.id);
              throw claimErr;
            }
            if (!claimed) {
              continue;
            }

            try {
              if (payment.subscriptionId) {
                await this.billingService.activateSubscription(payment.subscriptionId);
              }

              if (payment.invoiceId) {
                await this.billingService.markInvoicePaid(payment.invoiceId, 'QR Bank Transfer');
              }
            } catch (err) {
              this.activePaymentClaims.delete(payment.id);
              await this.paymentRepo.releaseClaim?.(payment.id).catch(() => {});
              throw err;
            }

            try {
              const notifications = this.moduleRef.get(NotificationsService, { strict: false });
              if (notifications && payment.userId) {
                await notifications.createForUsers({
                  recipientUserIds: [String(payment.userId)],
                  type: 'PAYMENT_SUCCEEDED',
                  category: 'CONTRACT_BILLING',
                  organizationId: payment.organizationId ? String(payment.organizationId) : undefined,
                  title: 'Payment Confirmed',
                  message: `Your payment (${payment.referenceCode}) of ${payment.amountVnd.toLocaleString()} VND has been confirmed and your plan is now active.`,
                  resourceType: 'INVOICE',
                  resourceId: payment.invoiceId ? String(payment.invoiceId) : payment.id,
                  actionUrl: '/billing/invoices',
                  eventKey: `payment-succeeded-${payment.id}-${String(tx.id)}`,
                  metadata: {
                    referenceCode: payment.referenceCode,
                    amountVnd: payment.amountVnd,
                    invoiceId: payment.invoiceId,
                  },
                });
              }
            } catch {
              // Non-blocking notification failure
            }

            matchedCount++;
            isTxMatched = true;
            matchedDetails.push({
              type: 'SUBSCRIPTION_PAYMENT',
              reference: payment.referenceCode,
              txId: tx.id,
              amount: tx.amount,
            });
            break;
          } else if (isMatched && tx.amount < payment.amountVnd) {
            this.logger.warn(
              `⚠️ Partial payment detected! Ref=${payment.referenceCode}, Required=${payment.amountVnd}, Received=${tx.amount}`,
            );
          }
        }

        // 2. Check for Enterprise Contracts or Contract Invoices
        if (!isTxMatched) {
          try {
            const enterpriseContractService = this.moduleRef.get(EnterpriseContractService, {
              strict: false,
            });
            if (enterpriseContractService) {
              let rawRef: string | null = null;

              // 2.1 FIRST: Match against actual database pending invoices by normalized description
              if (enterpriseContractService['invoicesCol']) {
                const pendingInvoices = await enterpriseContractService['invoicesCol']
                  .find({ scheduleVersion: { $exists: false }, status: { $in: ['ISSUED', 'PENDING', 'PAYMENT_SUBMITTED', 'PROCESSING', 'Pending Payment', 'Payment Verification'] } })
                  .toArray();

                for (const inv of pendingInvoices) {
                  const cleanInv = (inv.invoiceNumber || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                  const cleanCtr = (inv.contractNumber || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                  const strippedInv = cleanInv.replace(/^(DEMO|ALSM)/, '');
                  const strippedCtr = cleanCtr.replace(/^(ALSM)/, '');

                  if (
                    (cleanInv && normalizedDesc.includes(cleanInv)) ||
                    (cleanCtr && normalizedDesc.includes(cleanCtr)) ||
                    (strippedInv.length >= 6 && normalizedDesc.includes(strippedInv)) ||
                    (strippedCtr.length >= 6 && normalizedDesc.includes(strippedCtr))
                  ) {
                    rawRef = inv.invoiceNumber;
                    break;
                  }
                }
              }

              // 2.2 SECOND: Fallback regex if not found in pending list
              if (!rawRef) {
                const contractMatch = description.match(/(ALSM-CTR-[A-Z0-9-]+|DEMO-INV-[A-Z0-9-]+|INV-[A-Z0-9-]+|ALSMCTR[A-Z0-9]+|DEMOINV[A-Z0-9]+|INV[A-Z0-9]+)/i);
                rawRef = contractMatch ? contractMatch[1].toUpperCase() : null;
              }

              if (rawRef) {
                const confirmRes = await enterpriseContractService.confirmBankTransfer(
                  rawRef,
                  tx.amount,
                  String(tx.id),
                );
                if (confirmRes?.success) {
                  matchedCount++;
                  isTxMatched = true;
                  matchedDetails.push({
                    type: 'ENTERPRISE_CONTRACT',
                    reference: rawRef,
                    txId: tx.id,
                    amount: tx.amount,
                    alreadyConfirmed: confirmRes.alreadyConfirmed || false,
                  });
                }
              }
            }
          } catch (err: any) {
            processingError = err.message;
          }
        }
        if (!isTxMatched && !processingError) {
          await this.contractBilling?.reconcile(tx, receivingBank.accountNumber, true);
        }
      }
    } catch (e: any) {
      if (this.contractBilling) throw e;
      processingError = e.message;
    }

    const logEntry = {
      id: Math.random().toString(36).substring(2, 10),
      timestamp: new Date().toISOString(),
      clientIp,
      headers: headers ? { providerAuthenticated: true } : undefined,
      transactionsCount: transactions.length,
      matchedCount,
      transactions: transactions.map((t) => ({ id: t.id, amount: t.amount })),
      matchedDetails,
      error: processingError,
    };
    this.recordWebhookLog(logEntry);

    return { processed: transactions.length, matched: matchedCount, matchedDetails };
  }
}
