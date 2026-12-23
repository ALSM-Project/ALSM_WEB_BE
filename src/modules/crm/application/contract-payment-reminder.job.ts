import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { NotificationsService } from '../../notifications/notifications.service';
import { MailService } from '../../../shared/mail/mail.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function toUtcDayMs(input: unknown): number | null {
  if (!input) return null;
  if (input instanceof Date) {
    if (!Number.isFinite(input.getTime())) return null;
    return Date.UTC(input.getUTCFullYear(), input.getUTCMonth(), input.getUTCDate());
  }
  const raw = String(input).trim();
  const dateOnly = raw.match(ISO_DATE_PATTERN);
  if (dateOnly) {
    return Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
  }
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;
  return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
}

function formatUtcDay(dayMs: number): string {
  return new Date(dayMs).toISOString().slice(0, 10);
}

function resolveStageAmountVnd(stage: any, totalVnd: number): number {
  if (typeof stage?.amountVnd === 'number' && Number.isFinite(stage.amountVnd) && stage.amountVnd > 0) {
    return Math.round(stage.amountVnd);
  }
  if (typeof stage?.basisPoints === 'number' && Number.isFinite(stage.basisPoints) && stage.basisPoints > 0 && totalVnd > 0) {
    return Math.round((totalVnd * stage.basisPoints) / 10000);
  }
  return Math.max(0, Math.round(totalVnd));
}

@Injectable()
export class ContractPaymentReminderJob {
  private readonly logger = new Logger(ContractPaymentReminderJob.name);
  private isProcessing = false;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly notifications: NotificationsService,
    @Optional() private readonly mailService?: MailService,
  ) {}

  /** Periodically evaluate signed contracts with billingTerms.reminderDays and notify customers. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleCron(): Promise<void> {
    await this.processDueReminders();
  }

  /** Scan all eligible customer-signed contracts and dispatch any matching payment reminders. */
  async processDueReminders(now = new Date()): Promise<{ contractsScanned: number; remindersSent: number }> {
    if (this.isProcessing || !this.connection?.db) {
      return { contractsScanned: 0, remindersSent: 0 };
    }
    this.isProcessing = true;
    try {
      const contracts = await this.connection.db
        .collection('contracts')
        .find({
          'billingTerms.reminderDays.0': { $exists: true },
          $or: [
            { 'signingProcess.customerSigningStatus': 'SIGNED' },
            { status: { $in: ['SIGNED', 'Signed', 'Pending Payment', 'PENDING_PAYMENT', 'Payment Verification', 'PAYMENT_VERIFICATION'] } },
          ],
          status: { $nin: ['ACTIVE', 'Active', 'COMPLETED', 'TERMINATED', 'CANCELLED', 'REJECTED', 'EXPIRED'] },
          activationStatus: { $ne: 'COMPLETED' },
        })
        .limit(200)
        .toArray();

      let remindersSent = 0;
      for (const contract of contracts) {
        remindersSent += await this.processContractReminders(contract, now);
      }
      return { contractsScanned: contracts.length, remindersSent };
    } catch (err: any) {
      this.logger.warn(`Failed to process contract payment reminders: ${err?.message || err}`);
      return { contractsScanned: 0, remindersSent: 0 };
    } finally {
      this.isProcessing = false;
    }
  }

  /** Evaluate reminderDays for a single contract and send deduplicated in-app + email notices. */
  async processContractReminders(contract: any, now = new Date()): Promise<number> {
    if (!contract || !this.connection?.db) return 0;

    const terms = contract.billingTerms;
    const rawReminderDays: unknown[] = Array.isArray(terms?.reminderDays) ? terms.reminderDays : [];
    const reminderDays = [
      ...new Set(
        rawReminderDays
          .map((value) => Number(value))
          .filter((day) => Number.isInteger(day) && day >= 0 && day <= 365),
      ),
    ];
    const stages: any[] = Array.isArray(terms?.stages) ? terms.stages : [];
    if (!reminderDays.length || !stages.length) return 0;

    const statusUpper = String(contract.status || '').toUpperCase();
    if (['ACTIVE', 'COMPLETED', 'TERMINATED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(statusUpper)) {
      return 0;
    }
    if (contract.activationStatus === 'COMPLETED') return 0;

    const isCustomerSigned =
      contract.signingProcess?.customerSigningStatus === 'SIGNED' ||
      ['SIGNED', 'PENDING_PAYMENT', 'PAYMENT_VERIFICATION', 'PENDING PAYMENT', 'PAYMENT VERIFICATION'].includes(statusUpper);
    if (!isCustomerSigned) return 0;

    const paidInvoice = await this.connection.db.collection('invoices').findOne({
      $or: [{ contractId: String(contract._id) }, { contractNumber: contract.contractNumber }],
      status: 'PAID',
    });
    if (paidInvoice) return 0;

    const signedDayMs =
      toUtcDayMs(contract.signingProcess?.customerSigner?.signedAt) ??
      toUtcDayMs(contract.signedDate) ??
      toUtcDayMs(contract.updatedAt);
    const todayDayMs = toUtcDayMs(now);
    if (todayDayMs === null) return 0;

    const totalVnd = Number(contract.totalValue || contract.commercialTerms?.totalValue || 0);
    const recipientEmails = [
      contract.customer?.contactEmail,
      contract.signingProcess?.customerSigner?.email,
    ]
      .map((email) => (typeof email === 'string' ? email.trim().toLowerCase() : ''))
      .filter(Boolean);
    const uniqueEmails = [...new Set(recipientEmails)];
    const customerUserId = contract.customerUserId ? String(contract.customerUserId) : '';
    const customerName =
      contract.customer?.representativeName ||
      contract.customer?.companyName ||
      'Valued Customer';

    let sentCount = 0;

    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index];
      const sequence = Number(stage?.sequence || index + 1);
      const stageName = String(stage?.name || `Stage ${sequence}`).trim();

      let dueDayMs: number | null = null;
      if (stage?.trigger === 'FIXED_DATE') {
        dueDayMs = toUtcDayMs(stage?.paymentDate);
      } else if (signedDayMs !== null) {
        const offsetDays = Math.max(0, Math.floor(Number(stage?.days || 0)));
        dueDayMs = signedDayMs + offsetDays * DAY_MS;
      }
      if (dueDayMs === null) continue;

      const daysUntilDue = Math.round((dueDayMs - todayDayMs) / DAY_MS);
      if (daysUntilDue < 0 || !reminderDays.includes(daysUntilDue)) continue;

      const dueDate = formatUtcDay(dueDayMs);
      const amountVnd = resolveStageAmountVnd(stage, totalVnd);
      const reminderKey = `${sequence}:${daysUntilDue}:${dueDate}`;
      const eventKey = `contract-payment-reminder:${String(contract._id)}:${reminderKey}`;

      const title =
        daysUntilDue === 0
          ? `Payment due today · ${stageName}`
          : `Payment reminder (${daysUntilDue} day(s) left) · ${stageName}`;
      const amountText = amountVnd > 0 ? ` (${amountVnd.toLocaleString('vi-VN')} VND)` : '';
      const message = `Contract ${contract.contractNumber} - installment "${stageName}"${amountText} is due on ${dueDate}.`;
      const link = `/contracts/${String(contract._id)}`;

      let notified = 0;
      if (customerUserId) {
        notified += await this.notifications.createForUsers({
          recipientUserIds: [customerUserId],
          type: 'PAYMENT_DUE',
          title,
          message,
          resourceType: 'CONTRACT',
          resourceId: String(contract._id),
          link,
          eventKey,
        });
      }
      if (uniqueEmails.length > 0) {
        notified += await this.notifications.createForEmails({
          recipientEmails: uniqueEmails,
          type: 'PAYMENT_DUE',
          title,
          message,
          resourceType: 'CONTRACT',
          resourceId: String(contract._id),
          link,
          eventKey,
        });
      }

      if (this.mailService && uniqueEmails.length > 0) {
        const claim = await this.connection.db.collection('contracts').updateOne(
          { _id: contract._id, sentPaymentReminders: { $ne: reminderKey } },
          { $addToSet: { sentPaymentReminders: reminderKey } },
        );
        if (claim.modifiedCount > 0) {
          const web1Url = process.env.WEB1_URL || 'http://localhost:5173';
          this.mailService
            .sendPaymentDueReminderEmail({
              to: uniqueEmails[0],
              customerName,
              contractNumber: contract.contractNumber,
              stageName,
              amountVnd,
              dueDate,
              daysUntilDue,
              contractUrl: `${web1Url}${link}`,
            })
            .catch((mailErr) => {
              this.logger.warn(`Failed to send payment reminder email for ${contract.contractNumber}: ${mailErr?.message || mailErr}`);
            });
        }
      }

      if (notified > 0) sentCount += 1;
    }

    return sentCount;
  }
}
