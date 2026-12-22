import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Connection, Types } from 'mongoose';
import { createHash, randomUUID } from 'node:crypto';
import { InvoicePaymentService } from '../../billing/application/invoice-payment.service';
import { CassoTransaction } from '../../billing/domain/billing.types';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { buildPaymentSchedule, ContractPaymentSchedule, DAY_MS, isVnd, PaymentStage, PaymentStageStatus, RESTRICTABLE_ACTIONS, stageTiming } from '../domain/contract-payment-schedule';
import { CONTRACT_ENTITLEMENT_PROJECTION, contractState, coversManaged, coversSelfService, rankContracts, selectContract, tenantFilter } from '../domain/contract-entitlement';
import { provisionContractWorkspace, stableId } from './contract-provisioning';

const closed = ['TERMINATED', 'CANCELLED', 'EXPIRED', 'REJECTED'];
const contractReference = /(?:^|[^A-Z0-9])(ALSMP[A-F0-9]{16})(?=$|[^A-Z0-9])/gi;
const PAYMENT_CONFIRM = 'billing.payments.confirm';

function eligibleContract(contract: any) {
  return contract.signedBillingTerms && contract.billingSignedAt &&
    !closed.includes(String(contract.status).toUpperCase()) &&
    !closed.includes(String(contract.lifecycleStatus).toUpperCase());
}

export function scheduledReference(description: string): string | undefined {
  const values = new Set([...description.matchAll(contractReference)].map(match => match[1].toUpperCase()));
  return values.size === 1 ? [...values][0] : undefined;
}

export function containsScheduledReference(description: string): boolean {
  return Boolean(description.match(contractReference));
}

export function allocation(amountVnd: number, alreadyPaid: number, total: number) {
  if (!isVnd(amountVnd) || !isVnd(total) || !Number.isSafeInteger(alreadyPaid) || alreadyPaid < 0 || alreadyPaid > total) {
    throw new BadRequestException('Invalid VND amount or invoice balance.');
  }
  const allocatedVnd = Math.min(amountVnd, total - alreadyPaid);
  return { allocatedVnd, excessVnd: amountVnd - allocatedVnd, paidVnd: alreadyPaid + allocatedVnd };
}

@Injectable()
export class ContractBillingService {
  private readonly logger = new Logger(ContractBillingService.name);
  private checkingDue = false;
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly invoicePayments: InvoicePaymentService,
    private readonly permissions: EffectivePermissionsService,
    private readonly notifications: NotificationsService,
  ) {}

  private get db() { return this.connection.db!; }

  private async getContract(id: string, projection?: Record<string, 1>) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Contract not found.');
    const contract = await this.db
      .collection('contracts')
      .findOne({ _id: new Types.ObjectId(id) }, projection ? { projection } : undefined);
    if (!contract) throw new NotFoundException('Contract not found.');
    return contract;
  }

  private async actor(userId: string) {
    if (!Types.ObjectId.isValid(userId)) throw new ForbiddenException();
    const user = await this.db.collection('users').findOne({ _id: new Types.ObjectId(userId) });
    if (!user || user.isActive !== true || user.isLocked === true || user.isEmailVerified !== true) throw new ForbiddenException();
    return user;
  }

  private async allowed(user: any, permission: string) {
    return user.isPlatformAdmin === true ||
      (await this.permissions.getEffectivePermissions(String(user._id))).includes(permission);
  }

  async authorize(contract: any, userId: string, finance = false) {
    const user = await this.actor(userId);
    if (await this.allowed(user, PAYMENT_CONFIRM)) return { user, internal: true };
    if (finance) throw new ForbiddenException();
    const orgId = contract.organizationId;
    const org = Types.ObjectId.isValid(String(orgId))
      ? await this.db.collection('organizations').findOne({ _id: new Types.ObjectId(String(orgId)) })
      : undefined;
    if (String(contract.billingSignerUserId ?? contract.customerUserId) === userId ||
      org?.members?.some((member: any) => String(member.userId) === userId && ['OWNER', 'ADMIN'].includes(member.role))) {
      return { user, internal: false };
    }
    if (!contract.billingSignerUserId && !contract.customerUserId &&
      ['SENT_TO_CUSTOMER', 'CUSTOMER_VIEWED', 'ALSM_SIGNED'].includes(contract.lifecycleStatus) &&
      String(contract.customer?.contactEmail ?? '').trim().toLowerCase() === String(user.email ?? '').trim().toLowerCase()) {
      return { user, internal: false };
    }
    if ([contract.createdByUserId, contract.assignedSalesId].some(actorId => String(actorId) === userId) &&
        (await this.allowed(user, 'billing.quotes.manage') || await this.allowed(user, 'sales.contracts.review'))) {
      return { user, internal: true };
    }
    if ((await this.allowed(user, 'partner_project.update') || await this.allowed(user, 'conversion_result.review')) &&
      await this.db.collection('projects').findOne({
        contractId: String(contract._id), $or: [{ assignedStaffId: user._id }, { assignedTeamLeadId: user._id }, { createdBy: userId }],
      })) return { user, internal: true };
    throw new ForbiddenException();
  }

  private reference(contractId: string, sequence: number) {
    return `ALSMP${createHash('sha256').update(`${contractId}:${sequence}`).digest('hex').slice(0, 16).toUpperCase()}`;
  }

  private timing(contract: any, stage: PaymentStage) {
    const acceptedAt = stage.milestone && contract.billingMilestones?.[stage.milestone - 1]?.acceptedAt;
    return stageTiming(stage, new Date(contract.billingSignedAt), acceptedAt ? new Date(acceptedAt) : undefined);
  }

  async issueDue(candidate: any, now = new Date()) {
    const contracts = this.db.collection('contracts');
    const invoices = this.db.collection('invoices');
    await this.connection.getClient().withSession(session => session.withTransaction(async () => {
      const contract = await contracts.findOne({ _id: candidate._id }, { session });
      if (!contract || !eligibleContract(contract)) return;
      const terms: ContractPaymentSchedule = contract.billingCurrentTerms ?? contract.signedBillingTerms;
      const issued = await invoices.find({ contractId: String(contract._id), scheduleVersion: { $exists: true } },
        { session, projection: { stageSequence: 1 } }).toArray();
      const existing = new Set(issued.map(invoice => invoice.stageSequence));
      const due = terms.stages.flatMap(stage => {
        const timing = this.timing(contract, stage);
        return !existing.has(stage.sequence) && timing && timing.activation <= now ? [{ stage, timing }] : [];
      });
      if (!due.length) return;
      await contracts.updateOne({ _id: contract._id }, { $inc: { billingRevision: 1 } }, { session });
      for (const { stage, timing } of due) {
        const ref = this.reference(String(contract._id), stage.sequence);
        const id = stableId('invoice:' + ref);
        await invoices.updateOne({ _id: id }, { $setOnInsert: {
          invoiceNumber: ref, invoice_number: ref, referenceCode: ref,
          invoiceType: 'INTERNAL_PAYMENT_REQUEST',
          contractId: String(contract._id), contractNumber: contract.contractNumber,
          organizationId: contract.organizationId, customerUserId: contract.billingSignerUserId,
          stageSequence: stage.sequence, scheduleVersion: terms.version, stageName: stage.name,
          amountVnd: stage.amountVnd, amount: stage.amountVnd, totalAmountVnd: stage.amountVnd,
          subtotalVnd: stage.amountVnd, taxAmountVnd: 0, vatRate: 0,
          currency: 'VND', status: 'ISSUED', allocatedVnd: 0, paymentMethod: 'VIETQR_BANK_TRANSFER',
          dueDate: timing.dueAt, dueAt: timing.dueAt, createdAt: now, updatedAt: now,
          organizationName: contract.organizationName, customerName: contract.customer?.representativeName,
        } }, { upsert: true, session });
      }
    }));
  }

  async overview(id: string, userId: string, now = new Date()) {
    const overviewProjection: Record<string, 1> = {
      contractNumber: 1,
      organizationId: 1,
      organizationName: 1,
      customerUserId: 1,
      status: 1,
      lifecycleStatus: 1,
      activationStatus: 1,
      serviceMode: 1,
      effectiveDate: 1,
      endDate: 1,
      totalValue: 1,
      currency: 1,
      commercialTerms: 1,
      customer: 1,
      billingTerms: 1,
      signedBillingTerms: 1,
      billingCurrentTerms: 1,
      billingSignedAt: 1,
      billingCompletedAt: 1,
      billingSignerUserId: 1,
      billingMilestones: 1,
      legacyBillingLink: 1,
    };
    let contract = await this.getContract(id, overviewProjection);
    const { user, internal } = await this.authorize(contract, userId);
    if (contract.status === 'SIGNED' && contract.activationStatus !== 'COMPLETED') {
      const activated = await this.activateIfEligible(id, now).catch(() => false);
      if (activated) {
        contract = await this.getContract(id, overviewProjection);
      }
    }
    const projects = internal ? await this.db.collection('projects').find({ contractId: id,
      organizationId: { $in: [contract.organizationId, String(contract.organizationId)] } },
    { projection: { name: 1 } }).limit(50).toArray() : [];
    return { ...await this.summarize(contract, now), projects,
      canPropose: internal && !contract.billingCompletedAt && await this.allowed(user, PAYMENT_CONFIRM),
      canReview: internal && !contract.billingCompletedAt && await this.allowed(user, 'sales.contracts.review'),
      canManage: internal && await this.allowed(user, 'partner_project.update'),
      canApproveMilestone: internal && await this.allowed(user, 'conversion_result.review'),
      canAccept: !internal, canAcceptAmendment: contract.billingSignerUserId === userId };
  }

  async summarize(contract: any, now = new Date()) {
    const terms: ContractPaymentSchedule | undefined = contract.billingCurrentTerms ?? contract.signedBillingTerms ?? contract.billingTerms;
    const invoices = this.db.collection('invoices');
    if (!terms) {
      const legacyScope = { scheduleVersion: { $exists: false }, $and: [
        { $or: [{ contractId: String(contract._id) }, { contractId: contract._id },
          ...(contract.contractNumber ? [{ contractNumber: contract.contractNumber }] : [])] },
        { $or: [{ organizationId: { $in: [contract.organizationId, String(contract.organizationId)] } },
          { organizationId: { $exists: false } }] },
      ] };
      const linked = contract.legacyBillingLink?.invoiceId;
      const invoice = (linked ? await invoices.findOne({ ...legacyScope, _id: linked }) : null)
        ?? await invoices.findOne(legacyScope);
      const totalVnd = contract.commercialTerms?.totalValue ?? contract.totalValue;
      const paidVnd = invoice?.status === 'PAID' ? (invoice.totalAmountVnd ?? invoice.amountVnd ?? invoice.amount) : 0;
      return { legacy: true as const, mode: 'ONE_TIME', currency: contract.currency ?? 'VND', totalVnd, paidVnd, outstandingVnd: typeof totalVnd === 'number' ? totalVnd - paidVnd : null, invoiceId: invoice?._id.toString() };
    }
    const rows = await invoices.find({ contractId: String(contract._id), scheduleVersion: { $exists: true } }).toArray();
    const byStage = new Map(rows.map(row => [row.stageSequence, row]));
    const stages = terms.stages.map(stage => {
      const invoice = byStage.get(stage.sequence);
      const paidVnd = invoice?.allocatedVnd ?? 0;
      const balanceVnd = stage.amountVnd - paidVnd;
      const timing = contract.billingSignedAt ? this.timing(contract, stage) : undefined;
      const overdue = Boolean(invoice && timing && balanceVnd && timing.dueAt < now);
      const status = balanceVnd === 0 ? PaymentStageStatus.Paid : overdue ? PaymentStageStatus.Overdue :
        paidVnd > 0 ? PaymentStageStatus.PartiallyPaid : invoice ? PaymentStageStatus.Due :
          stage.milestone && !timing ? PaymentStageStatus.PendingCondition : PaymentStageStatus.Scheduled;
      return { ...stage, paidVnd, balanceVnd, status, overdue, dueAt: timing?.dueAt, invoiceId: invoice?._id.toString(), reference: invoice?.referenceCode };
    });
    const paidVnd = stages.reduce((sum, stage) => sum + stage.paidVnd, 0);
    const outstandingVnd = terms.totalVnd - paidVnd;
    const overdueVnd = stages.reduce((sum, stage) => sum + (stage.overdue ? stage.balanceVnd : 0), 0);
    const graceExpired = stages.some(stage => stage.overdue && stage.dueAt!.valueOf() + terms.graceDays * DAY_MS < now.valueOf());
    const inactive = ['TERMINATED', 'CANCELLED', 'EXPIRED', 'SUSPENDED'].includes(String(contract.status).toUpperCase()) ||
      (contract.endDate && String(contract.endDate).slice(0, 10) < now.toISOString().slice(0, 10));
    const accessStatus = inactive ? 'INACTIVE' : contract.activationStatus !== 'COMPLETED' ? 'INACTIVE' :
      graceExpired && terms.restrictedActions.length ? 'RESTRICTED' : overdueVnd && !graceExpired ? 'GRACE_PERIOD' : 'ACTIVE';
    return { legacy: false as const, ...terms, stages, paidVnd, outstandingVnd, overdueVnd, accessStatus,
      paymentStatus: outstandingVnd === 0 ? 'FULLY_PAID' : paidVnd > 0 ? 'PARTIALLY_PAID' : 'UNPAID',
      currentlyDueVnd: stages.reduce((sum, stage) => sum + (stage.invoiceId ? stage.balanceVnd : 0), 0),
      milestones: (contract.billingMilestones ?? []).map(({ internalReason: _internalReason, ...milestone }: any) => milestone),
      amendments: contract.billingAmendments ?? [], pendingAmendment: contract.billingPendingAmendment,
      completedAt: contract.billingCompletedAt,
    };
  }

  async paymentRequest(id: string, invoiceId: string, userId: string) {
    const contract = await this.getContract(id);
    await this.authorize(contract, userId);
    if (!eligibleContract(contract) || !Types.ObjectId.isValid(invoiceId)) throw new NotFoundException();
    const invoice = await this.db.collection('invoices').findOne({
      _id: new Types.ObjectId(invoiceId), contractId: String(contract._id), scheduleVersion: { $exists: true },
    });
    if (!invoice) throw new NotFoundException('Payment request not found.');
    const remainingVnd = invoice.amountVnd - invoice.allocatedVnd;
    const payment = remainingVnd > 0 && invoice.status !== 'VOID'
      ? await this.invoicePayments.details(remainingVnd, 'VND', invoice.referenceCode) : null;
    return { id: invoiceId, invoiceNumber: invoice.invoiceNumber, amountVnd: invoice.amountVnd, paidVnd: invoice.allocatedVnd, remainingVnd,
      status: invoice.status, dueAt: invoice.dueAt, payment };
  }

  async assertLegacyInvoice(invoiceId?: string) {
    if (invoiceId && Types.ObjectId.isValid(invoiceId) && await this.db.collection('invoices').findOne({
      _id: new Types.ObjectId(invoiceId), scheduleVersion: { $exists: true },
    })) throw new BadRequestException('Open the issued payment stage to pay this invoice.');
  }

  async hasRecordedTransaction(txId: number, account: string) {
    return isVnd(txId) && Boolean(await this.db.collection('contract_payment_transactions').findOne({
      _id: stableId(`casso:${account}:${txId}`),
    }));
  }

  async reconcile(tx: CassoTransaction, approvedAccount: string, retainUnmatched = false): Promise<{ matched: boolean; contractId?: string } | null> {
    const description = tx.description ?? '';
    const reference = scheduledReference(description);
    if (!retainUnmatched && !containsScheduledReference(description)) return null;
    if (!isVnd(tx.id) || !isVnd(tx.amount) || (tx.currency && tx.currency !== 'VND')) return { matched: false };
    const reportedAccount = tx.accountNumber || tx.bank_sub_acc_id;
    if (reportedAccount && reportedAccount !== approvedAccount) return { matched: false };
    const id = stableId(`casso:${approvedAccount}:${tx.id}`);
    const payments = this.db.collection('contract_payment_transactions');
    const invoices = this.db.collection('invoices');
    return this.connection.getClient().withSession(session => session.withTransaction(async () => {
      const prior = await payments.findOne({ _id: id }, { session });
      if (prior) return { matched: Boolean(prior.invoiceId), contractId: prior.contractId };
      const recordedLegacy = await this.db.collection('payments').findOne({
        cassoTransactionId: { $in: [String(tx.id), tx.id] },
      }, { session });
      if (recordedLegacy) return { matched: false };
      const invoice = reference ? await invoices.findOne({ referenceCode: reference, scheduleVersion: { $exists: true } }, { session }) : null;
      const contract = invoice?.contractId && Types.ObjectId.isValid(invoice.contractId)
        ? await this.db.collection('contracts').findOne({ _id: new Types.ObjectId(invoice.contractId) }, { session }) : null;
      const now = new Date();
      const amount = invoice && invoice.status !== 'VOID' && eligibleContract(contract ?? {}) &&
          String(contract?.organizationId) === String(invoice.organizationId)
        ? allocation(tx.amount, invoice.allocatedVnd, invoice.amountVnd) : null;
      await payments.insertOne({
        _id: id, provider: 'CASSO', providerId: String(tx.id), reference, amountVnd: tx.amount,
        allocatedVnd: amount?.allocatedVnd ?? 0, excessVnd: amount?.excessVnd ?? 0,
        status: !amount ? 'UNMATCHED' : amount.excessVnd ? 'OVERPAID' : 'ALLOCATED',
        invoiceId: amount ? invoice?._id : undefined, contractId: amount ? invoice?.contractId : undefined,
        organizationId: amount ? invoice?.organizationId : undefined, receivedAt: now,
      }, { session });
      if (!invoice || !amount) return { matched: false };
      const paid = amount.paidVnd === invoice.amountVnd;
      await invoices.updateOne({ _id: invoice._id }, {
        $set: { allocatedVnd: amount.paidVnd, status: paid ? 'PAID' : 'PARTIALLY_PAID', updatedAt: now,
          ...(paid && !invoice.paidAt ? { paidAt: now } : {}) },
      }, { session });
      await this.db.collection('contracts').updateOne({ _id: contract!._id }, {
        $push: { auditTrail: this.audit('PAYMENT_ALLOCATED', 'CASSO', String(id),
          `Stage ${invoice.stageSequence}: ${invoice.allocatedVnd} → ${amount.paidVnd} VND`) } as any,
      }, { session });
      return { matched: true, contractId: invoice.contractId as string };
    }));
  }

  private audit(action: string, actorUserId: string, correlationId: string, details: string) {
    return { id: randomUUID(), action, actorUserId, correlationId, details, timestamp: new Date().toISOString() };
  }

  async activateIfEligible(id: string, now = new Date()) {
    const contract = await this.getContract(id);
    if (!eligibleContract(contract) || contract.activationStatus === 'COMPLETED' ||
        ['SUSPENDED', 'INACTIVE'].includes(String(contract.status).toUpperCase()) ||
        String(contract.effectiveDate).slice(0, 10) > now.toISOString().slice(0, 10) ||
        String(contract.endDate).slice(0, 10) < now.toISOString().slice(0, 10)) return false;
    const terms: ContractPaymentSchedule = contract.billingCurrentTerms ?? contract.signedBillingTerms;
    const invoices = this.db.collection('invoices');
    const initialPaid = await invoices.countDocuments({
      contractId: id, scheduleVersion: { $exists: true }, stageSequence: { $in: terms.activationStages }, status: 'PAID',
    });
    if (initialPaid !== terms.activationStages.length) return false;
    return this.connection.getClient().withSession(session => session.withTransaction(async () => {
      const contracts = this.db.collection('contracts');
      const changed = await contracts.updateOne({ _id: contract._id, activationStatus: { $ne: 'COMPLETED' },
        status: 'SIGNED', 'signedBillingTerms.version': contract.signedBillingTerms.version,
        'billingCurrentTerms.version': contract.billingCurrentTerms?.version ?? { $exists: false } }, {
        $set: { status: 'ACTIVE', activationStatus: 'COMPLETED', activatedAt: now, updatedAt: now },
        $push: { auditTrail: this.audit('INITIAL_PAYMENT_ACTIVATION', 'SYSTEM_BILLING', id, 'Signed activation stages paid in full. SIGNED → ACTIVE') } as any,
      }, { session });
      if (!changed.modifiedCount) return false;
      const { signer, organizationId } = await provisionContractWorkspace(this.db, session, contract, now, { requireSigner: true });
      if (String(signer.email).toLowerCase().trim() !== String(contract.signingProcess?.customerSigner?.email).toLowerCase().trim()) {
        throw new ConflictException('Verified contract signer is required for activation.');
      }
      if (!contract.organizationId) await contracts.updateOne({ _id: contract._id }, { $set: { organizationId } }, { session });
      return true;
    }));
  }

  @Cron('0 * * * * *')
  async checkDue() {
    if (this.checkingDue || !this.connection.db) return;
    this.checkingDue = true;
    try {
      const contracts = this.db.collection('contracts');
      const now = new Date();
      const batch = await contracts.find({ billingNextCheckAt: { $lte: now } })
        .sort({ billingNextCheckAt: 1 }).limit(50).toArray();
      for (const contract of batch) {
        const id = String(contract._id);
        try {
          if (eligibleContract(contract)) {
            await this.issueDue(contract, now);
            await this.activateIfEligible(id, now);
            await this.completeManagedContract(id, now);
            await this.processNotices(await this.getContract(id), now);
          }
          await contracts.updateOne({ _id: contract._id, billingNextCheckAt: contract.billingNextCheckAt },
            eligibleContract(contract)
              ? { $set: { billingNextCheckAt: new Date(now.valueOf() + 5 * 60_000) } }
              : { $unset: { billingNextCheckAt: '' } });
        } catch {
          this.logger.error(`Billing maintenance failed for contract ${id}`);
          await contracts.updateOne({ _id: contract._id, billingNextCheckAt: contract.billingNextCheckAt },
            { $set: { billingNextCheckAt: new Date(now.valueOf() + 5 * 60_000) } });
        }
      }
    } finally { this.checkingDue = false; }
  }

  async completeManagedContract(id: string, now = new Date()) {
    const contract = await this.getContract(id);
    if (!eligibleContract(contract) || contract.status !== 'ACTIVE' || contract.billingCompletedAt ||
        contract.serviceMode !== 'WE_CONVERT_FOR_YOU' || !contract.billingMilestones?.length ||
        !contract.billingMilestones.every((milestone: any) => milestone.status === 'ACCEPTED')) return false;
    const summary = await this.summarize(contract, now);
    if (summary.legacy || summary.outstandingVnd !== 0 || summary.accessStatus !== 'ACTIVE') return false;
    const orgId = new Types.ObjectId(String(contract.organizationId));
    const projectIds = [...new Set<string>(contract.billingMilestones.map((milestone: any) => String(milestone.projectId)))];
    for (const value of projectIds) {
      if (!Types.ObjectId.isValid(value)) return false;
      const projectId = new Types.ObjectId(value);
      const scope = { projectId, organizationId: orgId };
      const evidence = await this.db.collection('export_bundles').findOne({ ...scope, storageReference: { $type: 'string' } }, { projection: { _id: 1 } })
        ?? await this.db.collection('deliverables').findOne({ ...scope, publishedAt: { $type: 'date' } }, { projection: { _id: 1 } });
      if (!evidence) return false;
    }
    const result = await this.db.collection('contracts').updateOne({
      _id: contract._id, status: 'ACTIVE', billingCompletedAt: { $exists: false },
      billingCurrentTerms: contract.billingCurrentTerms ?? { $exists: false },
    }, {
      $set: { billingCompletedAt: now },
      $push: { auditTrail: this.audit('MANAGED_CONTRACT_COMPLETED', 'SYSTEM_BILLING', id,
        'Payment, milestone acceptance and published delivery confirmed.') } as any,
    });
    return result.modifiedCount === 1;
  }

  async updateMilestone(id: string, sequence: number, userId: string, body: Record<string, unknown>) {
    const contract = await this.getContract(id);
    const user = await this.actor(userId);
    if (!eligibleContract(contract) || !Number.isSafeInteger(sequence) || sequence < 1) throw new NotFoundException();
    const milestone = contract.billingMilestones?.[sequence - 1];
    if (!milestone) throw new NotFoundException('Milestone not found.');
    const action = body.action;
    const transitions = {
      START: { from: ['PENDING', 'REVISION_REQUESTED'], to: 'IN_PROGRESS', permission: 'partner_project.update' },
      SUBMIT: { from: ['IN_PROGRESS'], to: 'SUBMITTED', permission: 'partner_project.update' },
      APPROVE: { from: ['SUBMITTED'], to: 'INTERNAL_APPROVED', permission: 'conversion_result.review' },
      REQUEST_ACCEPTANCE: { from: ['INTERNAL_APPROVED'], to: 'AWAITING_ACCEPTANCE', permission: 'conversion_result.review' },
      INTERNAL_REVISION: { from: ['SUBMITTED'], to: 'REVISION_REQUESTED', permission: 'conversion_result.review' },
      ACCEPT: { from: ['AWAITING_ACCEPTANCE'], to: 'ACCEPTED', permission: null },
      REQUEST_REVISION: { from: ['AWAITING_ACCEPTANCE'], to: 'REVISION_REQUESTED', permission: null },
    } as const;
    if (typeof action !== 'string' || !Object.hasOwn(transitions, action)) throw new BadRequestException('Unknown milestone action.');
    const next = transitions[action as keyof typeof transitions];
    if (next.permission) {
      if (!(await this.allowed(user, next.permission))) throw new ForbiddenException();
    } else {
      const access = await this.authorize(contract, userId);
      if (access.internal) throw new ForbiddenException('Customer acceptance requires the contract customer.');
    }
    if (milestone.status === next.to) {
      if (next.to === 'ACCEPTED') await this.issueDue(contract);
      return { status: next.to };
    }
    if (!(next.from as readonly string[]).includes(milestone.status)) throw new ConflictException('Milestone is not at the required review step.');
    const projectId = body.projectId ?? milestone.projectId;
    if (typeof projectId !== 'string' || !Types.ObjectId.isValid(projectId)) throw new BadRequestException('Select a project linked to this contract.');
    const project = await this.db.collection('projects').findOne({ _id: new Types.ObjectId(projectId),
      contractId: { $in: [id, contract._id] }, organizationId: { $in: [String(contract.organizationId), contract.organizationId] } });
    if (!project || (milestone.projectId && milestone.projectId !== projectId)) throw new ForbiddenException();
    if (next.permission && user.isPlatformAdmin !== true) {
      const assigned = [project.assignedStaffId, project.assignedTeamLeadId, project.assignedTo, project.createdBy].some(member => String(member) === userId);
      if (!assigned) throw new ForbiddenException('Project assignment is required.');
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length > 500 ||
        (['SUBMIT','REQUEST_REVISION','INTERNAL_REVISION'].includes(action) && !reason)) throw new BadRequestException('Provide evidence or a revision reason (up to 500 characters).');
    const now = new Date();
    const field = `billingMilestones.${sequence - 1}`;
    const updated = { ...milestone, projectId, status: next.to,
      ...(action === 'SUBMIT' ? { evidence: reason, submittedAt: now } : {}),
      ...(action === 'ACCEPT' ? { acceptedAt: now, acceptedBy: userId } : {}),
      ...(action === 'REQUEST_REVISION' ? { revisionReason: reason } : {}),
      ...(action === 'INTERNAL_REVISION' ? { internalReason: reason } : {}),
    };
    const result = await this.db.collection('contracts').updateOne(
      { _id: contract._id, status: contract.status, [`${field}.status`]: milestone.status },
      { $set: { [field]: updated, billingNextCheckAt: now },
        $push: { auditTrail: this.audit(`MILESTONE_${action}`, userId, String(randomUUID()), `Stage ${sequence}: ${milestone.status} → ${next.to}`) } as any },
    );
    if (!result.modifiedCount) throw new ConflictException('Milestone changed. Reload before retrying.');
    if (action === 'ACCEPT') await this.issueDue(await this.getContract(id));
    if (['ACCEPT', 'REQUEST_ACCEPTANCE', 'REQUEST_REVISION'].includes(action)) {
      await this.notifyContract(contract, 'MILESTONE_UPDATED', `milestone:${sequence}:${next.to}:${now.toISOString()}`,
        `Milestone ${sequence} · ${next.to.replace(/_/g, ' ').toLowerCase()}`).catch(() => this.logger.error('Could not notify the contract customer.'));
    }
    return { status: next.to };
  }

  async history(id: string, userId: string, before?: string) {
    const contract = await this.getContract(id);
    const { internal } = await this.authorize(contract, userId);
    const records = await this.db.collection('contract_payment_transactions').find({
      contractId: id, organizationId: contract.organizationId,
      ...(before && Types.ObjectId.isValid(before) ? { _id: { $lt: new Types.ObjectId(before) } } : {}),
    }, { projection: { providerId: 1, invoiceId: 1, receivedAt: 1, status: 1, reference: 1,
      allocatedVnd: 1, ...(internal ? { amountVnd: 1, excessVnd: 1 } : {}) } })
      .sort({ _id: -1 }).limit(50).toArray();
    const invoices = await this.db.collection('invoices').find({
      _id: { $in: records.map(record => record.invoiceId).filter(Boolean) }, contractId: id,
    }, { projection: { invoiceNumber: 1, stageName: 1 } }).toArray();
    const invoicesById = new Map(invoices.map(invoice => [String(invoice._id), invoice]));
    return records.map(record => {
      const invoice = invoicesById.get(String(record.invoiceId));
      return { ...record, invoiceNumber: invoice?.invoiceNumber, stageName: invoice?.stageName };
    });
  }

  async reconcileManually(userId: string, transactionId: string, invoiceId: string, reason: string) {
    const user = await this.actor(userId);
    if (!(await this.allowed(user, PAYMENT_CONFIRM))) throw new ForbiddenException();
    if (typeof transactionId !== 'string' || typeof invoiceId !== 'string' || !Types.ObjectId.isValid(transactionId) ||
      !Types.ObjectId.isValid(invoiceId) || typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new BadRequestException('Select a recorded transaction and invoice, and provide a reason.');
    }
    const result = await this.connection.getClient().withSession(session => session.withTransaction(async () => {
      const transactions = this.db.collection('contract_payment_transactions');
      const tx = await transactions.findOne({ _id: new Types.ObjectId(transactionId) }, { session });
      if (!tx) throw new NotFoundException('Transaction not found.');
      if (String(tx.invoiceId) === invoiceId) return tx.contractId as string;
      if (tx.status !== 'UNMATCHED') throw new ConflictException('Only unallocated bank transactions can be reassigned.');
      const invoices = this.db.collection('invoices');
      const invoice = await invoices.findOne({ _id: new Types.ObjectId(invoiceId), scheduleVersion: { $exists: true },
        status: { $in: ['ISSUED', 'PARTIALLY_PAID'] } }, { session });
      if (!invoice || !Types.ObjectId.isValid(invoice.contractId)) throw new NotFoundException('Open scheduled invoice not found.');
      const contracts = this.db.collection('contracts');
      const contract = await contracts.findOne({ _id: new Types.ObjectId(invoice.contractId) }, { session });
      if (!eligibleContract(contract ?? {}) || String(contract?.organizationId) !== String(invoice.organizationId)) throw new ConflictException('Invoice cannot accept allocation.');
      const usedByLegacy = await invoices.findOne({ scheduleVersion: { $exists: false },
        $or: [{ cassoTransactionId: tx.providerId }, { transactionRef: tx.providerId }] }, { session });
      const usedByPayment = await this.db.collection('payments').findOne({
        cassoTransactionId: { $in: [tx.providerId, Number(tx.providerId)] },
      }, { session });
      if (usedByLegacy || usedByPayment) throw new ConflictException('The provider transaction was already recorded.');
      const amount = allocation(tx.amountVnd, invoice.allocatedVnd, invoice.amountVnd);
      const now = new Date();
      const paid = amount.paidVnd === invoice.amountVnd;
      await invoices.updateOne({ _id: invoice._id }, { $set: { allocatedVnd: amount.paidVnd,
        status: paid ? 'PAID' : 'PARTIALLY_PAID', updatedAt: now, ...(paid ? { paidAt: now } : {}) } }, { session });
      await transactions.updateOne({ _id: tx._id }, { $set: { status: amount.excessVnd ? 'OVERPAID' : 'ALLOCATED',
        invoiceId: invoice._id, contractId: invoice.contractId, organizationId: invoice.organizationId,
        allocatedVnd: amount.allocatedVnd, excessVnd: amount.excessVnd, reconciledBy: userId, reconciledAt: now } }, { session });
      await contracts.updateOne({ _id: contract!._id }, { $push: { auditTrail: this.audit(
        'PAYMENT_MANUALLY_ALLOCATED', userId, transactionId, `${invoice.allocatedVnd} → ${amount.paidVnd} VND. ${reason.trim()}`,
      ) } as any }, { session });
      return invoice.contractId as string;
    }));
    await this.activateIfEligible(result).catch(() => this.logger.error('Manually allocated payment requires activation retry.'));
    return { contractId: result };
  }

  async receivables(userId: string, filters: {
    organizationId?: string; contractId?: string; state?: string; before?: string; dueFrom?: string; dueTo?: string;
    serviceMode?: string; assignedSalesId?: string;
  } = {}) {
    if (!(await this.allowed(await this.actor(userId), PAYMENT_CONFIRM))) throw new ForbiddenException();
    const invoices = this.db.collection('invoices');
    const now = new Date();
    const from = filters.dueFrom ? new Date(filters.dueFrom) : undefined;
    const to = filters.dueTo ? new Date(filters.dueTo) : undefined;
    if ((filters.organizationId && !Types.ObjectId.isValid(filters.organizationId)) ||
        (filters.assignedSalesId && !Types.ObjectId.isValid(filters.assignedSalesId)) ||
        (from && !Number.isFinite(from.valueOf())) || (to && !Number.isFinite(to.valueOf()))) throw new BadRequestException('Invalid receivable filter.');
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(filters.dueTo!)) to.setUTCHours(23, 59, 59, 999);
    const salesId = filters.assignedSalesId;
    const contractFilters = {
      ...(filters.serviceMode ? { serviceMode: filters.serviceMode } : {}),
      ...(salesId ? { $or: [
        { assignedSalesId: { $in: [salesId, new Types.ObjectId(salesId)] } },
        { assignedSalesId: { $exists: false }, createdByUserId: { $in: [salesId, new Types.ObjectId(salesId)] } },
      ] } : {}),
    };
    const contractJoin = Object.keys(contractFilters).length ? [
      { $lookup: {
        from: 'contracts', let: { contract: { $convert: { input: '$contractId', to: 'objectId', onError: null } } },
        pipeline: [{ $match: { ...contractFilters, $expr: { $eq: ['$_id', '$$contract'] } } }, { $project: { _id: 1 } }],
        as: 'filteredContract',
      } },
      { $match: { 'filteredContract.0': { $exists: true } } },
    ] : [];
    const scope = {
      scheduleVersion: { $exists: true }, currency: 'VND', status: { $ne: 'VOID' },
      ...(filters.organizationId && Types.ObjectId.isValid(filters.organizationId) ? { organizationId: { $in: [filters.organizationId, new Types.ObjectId(filters.organizationId)] } } : {}),
      ...(filters.contractId ? { contractId: filters.contractId } : {}),
      ...(from || to ? { dueDate: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {}),
    };
    const pageFilter = { ...scope, ...(filters.before && Types.ObjectId.isValid(filters.before) ? { _id: { $lt: new Types.ObjectId(filters.before) } } : {}),
      ...(filters.state === 'OVERDUE' ? { status: { $in: ['ISSUED', 'PARTIALLY_PAID'] }, $and: [{ dueDate: { $lt: now } }] } :
        filters.state === 'UPCOMING' ? { status: { $in: ['ISSUED', 'PARTIALLY_PAID'] }, $and: [{ dueDate: { $gte: now } }] } :
        ['ISSUED', 'PARTIALLY_PAID', 'PAID'].includes(filters.state ?? '') ? { status: filters.state } : {}),
    };
    const projection = {
      invoiceNumber: 1, contractId: 1, organizationId: 1, organizationName: 1, stageName: 1, amountVnd: 1, allocatedVnd: 1, dueDate: 1, status: 1,
    };
    const rows = await invoices.aggregate([
      { $match: pageFilter }, ...contractJoin, { $sort: { _id: -1 } }, { $limit: 50 }, { $project: projection },
    ]).toArray();
    const decimal = (amount: string | Record<string, unknown>) => ({ $toDecimal: { $toLong: amount } });
    const balance = { $subtract: [decimal('$amountVnd'), decimal('$allocatedVnd')] };
    const totals = await invoices.aggregate([{ $match: scope }, ...contractJoin, { $group: { _id: null,
      billedVnd: { $sum: decimal('$amountVnd') }, collectedVnd: { $sum: decimal('$allocatedVnd') },
      outstandingVnd: { $sum: balance },
      overdueVnd: { $sum: { $cond: [{ $lt: ['$dueDate', now] }, balance, 0] } },
      upcomingVnd: { $sum: { $cond: [{ $gte: ['$dueDate', now] }, balance, 0] } },
    } }]).toArray();
    const obligations = await this.db.collection('contracts').aggregate([
      { $match: {
        'signedBillingTerms.currency': 'VND',
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        ...(filters.contractId ? { _id: Types.ObjectId.isValid(filters.contractId) ? new Types.ObjectId(filters.contractId) : null } : {}),
        ...contractFilters,
        status: { $nin: ['TERMINATED', 'CANCELLED', 'REJECTED'] },
      } },
      { $addFields: { obligationVnd: decimal({ $ifNull: ['$billingCurrentTerms.totalVnd', '$signedBillingTerms.totalVnd'] }) } },
      { $lookup: {
        from: 'invoices', let: { contract: { $toString: '$_id' } },
        pipeline: [
          { $match: { scheduleVersion: { $exists: true }, status: { $ne: 'VOID' },
            $expr: { $eq: ['$contractId', '$$contract'] } } },
          { $group: { _id: null, paidVnd: { $sum: decimal('$allocatedVnd') } } },
        ], as: 'payments',
      } },
      { $addFields: { paidVnd: { $ifNull: [{ $arrayElemAt: ['$payments.paidVnd', 0] }, 0] } } },
      { $group: { _id: null,
        signedValueVnd: { $sum: '$obligationVnd' },
        totalOutstandingVnd: { $sum: { $subtract: ['$obligationVnd', '$paidVnd'] } },
        fullyPaidContracts: { $sum: { $cond: [{ $eq: ['$paidVnd', '$obligationVnd'] }, 1, 0] } },
        partiallyPaidContracts: { $sum: { $cond: [
          { $and: [{ $gt: ['$paidVnd', 0] }, { $lt: ['$paidVnd', '$obligationVnd'] }] }, 1, 0,
        ] } },
      } },
    ]).toArray();
    const metrics = { ...totals[0], ...obligations[0] };
    const signed = BigInt(String(metrics.signedValueVnd ?? 0));
    const outstanding = BigInt(String(metrics.totalOutstandingVnd ?? 0));
    const collectionBasisPoints = signed > 0n ? Number((signed - outstanding) * 10_000n / signed) : 0;
    const [analytics] = await invoices.aggregate([
      { $match: { ...scope, status: { $in: ['ISSUED', 'PARTIALLY_PAID'] } } }, ...contractJoin,
      { $project: { dueDate: 1, invoiceNumber: 1, organizationId: 1, organizationName: 1, stageName: 1, balanceVnd: balance } },
      { $facet: {
        aging: [
          { $match: { dueDate: { $lt: now } } },
          { $project: { balanceVnd: 1, days: { $divide: [{ $subtract: [now, '$dueDate'] }, DAY_MS] } } },
          { $bucket: { groupBy: '$days', boundaries: [0, 31, 61, 91], default: 91, output: { balanceVnd: { $sum: '$balanceVnd' } } } },
          { $project: { balanceVnd: { $toString: '$balanceVnd' } } },
        ],
        upcoming: [
          { $match: { dueDate: { $gte: now } } }, { $sort: { dueDate: 1 } }, { $limit: 10 },
          { $addFields: { balanceVnd: { $toString: '$balanceVnd' } } },
        ],
        organizations: [
          { $group: { _id: '$organizationId', name: { $first: '$organizationName' }, balanceVnd: { $sum: '$balanceVnd' } } },
          { $sort: { balanceVnd: -1 } }, { $limit: 10 }, { $addFields: { balanceVnd: { $toString: '$balanceVnd' } } },
        ],
      } },
    ]).toArray();
    const exceptions = await this.db.collection('contract_payment_transactions')
      .find({ status: { $in: ['UNMATCHED', 'OVERPAID'] } }, { projection: { amountVnd: 1, excessVnd: 1, status: 1, providerId: 1, receivedAt: 1, reference: 1 } })
      .sort({ receivedAt: -1 }).limit(50).toArray();
    return { rows, nextCursor: rows.length === 50 ? String(rows.at(-1)!._id) : null,
      totals: { ...Object.fromEntries(['billedVnd', 'collectedVnd', 'outstandingVnd', 'overdueVnd', 'upcomingVnd',
        'signedValueVnd', 'totalOutstandingVnd', 'fullyPaidContracts', 'partiallyPaidContracts']
        .map(field => [field, String(metrics[field] ?? 0)])), collectionBasisPoints: String(collectionBasisPoints) },
      analytics,
      exceptions, currency: 'VND' };
  }

  async amend(id: string, userId: string, body: Record<string, unknown>) {
    const user = await this.actor(userId);
    const action = body.action;
    const contract = await this.getContract(id);
    if (!eligibleContract(contract) || contract.billingCompletedAt) throw new ConflictException('An open signed billing schedule is required.');
    const current: ContractPaymentSchedule = contract.billingCurrentTerms ?? contract.signedBillingTerms;
    const contracts = this.db.collection('contracts');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const now = new Date();
    if (action === 'PROPOSE') {
      if (!(await this.allowed(user, PAYMENT_CONFIRM))) throw new ForbiddenException();
      if (contract.billingPendingAmendment) throw new ConflictException('An amendment is already pending.');
      if (!reason || reason.length > 500 || !isVnd(body.totalVnd)) throw new BadRequestException('Enter the revised VND total and a reason.');
      const terms = buildPaymentSchedule(body.terms, body.totalVnd, 'VND', contract.effectiveDate,
        contract.endDate, (contract.billingMilestones ?? []).length, current.version + 1);
      if (JSON.stringify(terms.activationStages) !== JSON.stringify(current.activationStages)) {
        throw new BadRequestException('An amendment cannot change the activation payment commitment.');
      }
      const proposal = { id: randomUUID(), version: terms.version, terms, reason, proposedBy: userId,
        proposedAt: now, status: 'PROPOSED', sha256: createHash('sha256').update(JSON.stringify(terms)).digest('hex') };
      const created = await contracts.updateOne({ _id: contract._id, status: contract.status,
        billingPendingAmendment: { $exists: false }, 'billingCurrentTerms.version': contract.billingCurrentTerms?.version ?? { $exists: false },
      }, { $set: { billingPendingAmendment: proposal },
        $push: { auditTrail: this.audit('BILLING_AMENDMENT_PROPOSED', userId, proposal.id, reason) } as any });
      if (!created.modifiedCount) throw new ConflictException('Contract changed before the proposal was saved.');
      return proposal;
    }
    const pending = contract.billingPendingAmendment;
    if (!pending || pending.id !== body.amendmentId) throw new NotFoundException('Amendment not found.');
    if (action === 'APPROVE') {
      if (!(await this.allowed(user, 'sales.contracts.review')) || pending.proposedBy === userId) {
        throw new ForbiddenException('A separate contract reviewer must approve.');
      }
      const result = await contracts.updateOne({ _id: contract._id, 'billingPendingAmendment.id': pending.id,
        'billingPendingAmendment.status': 'PROPOSED' }, { $set: {
        'billingPendingAmendment.status': 'APPROVED', 'billingPendingAmendment.approvedBy': userId, 'billingPendingAmendment.approvedAt': now,
      }, $push: { auditTrail: this.audit('BILLING_AMENDMENT_APPROVED', userId, pending.id, pending.sha256) } as any });
      if (!result.modifiedCount) throw new ConflictException('Amendment is no longer pending review.');
      return { status: 'APPROVED' };
    }
    if (action !== 'ACCEPT') throw new BadRequestException('Unknown amendment action.');
    if (contract.billingSignerUserId !== userId || body.sha256 !== pending.sha256 || body.accepted !== true) {
      throw new ForbiddenException('The original verified signer must consent to the approved revision.');
    }
    await this.connection.getClient().withSession(session => session.withTransaction(async () => {
      const open = await contracts.findOne({ _id: contract._id, 'billingPendingAmendment.id': pending.id,
        'billingPendingAmendment.status': 'APPROVED' }, { session });
      if (!open || !eligibleContract(open) || open.billingCompletedAt) throw new ConflictException('The approved version is no longer available.');
      const protectedStages = await this.db.collection('invoices')
        .find({ contractId: id, scheduleVersion: { $exists: true } }, { session, projection: { stageSequence: 1 } }).toArray();
      const preserve = new Set([...protectedStages.map(row => row.stageSequence), ...current.activationStages]);
      for (const sequence of preserve) {
        if (JSON.stringify(current.stages[sequence - 1]) !== JSON.stringify(pending.terms.stages[sequence - 1])) {
          throw new ConflictException('An issued or activation stage cannot be edited. Revise future unissued stages only.');
        }
      }
      await contracts.updateOne({ _id: contract._id }, { $set: { billingCurrentTerms: pending.terms, billingNextCheckAt: now },
        $unset: { billingPendingAmendment: '' },
        $inc: { billingRevision: 1 },
        $push: { billingAmendments: { ...pending, status: 'EFFECTIVE', acceptedAt: now, acceptedBy: userId },
          auditTrail: this.audit('BILLING_AMENDMENT_EFFECTIVE', userId, pending.id, `Version ${current.version} → ${pending.version}`) } as any,
      }, { session });
    }));
    return { status: 'EFFECTIVE', version: pending.version };
  }

  /**
   * Decides whether the project's workspace may start an operation. A project that names a contract is
   * held to that contract; any other project is covered by the workspace's contracts in force.
   * Reading and downloading existing results never goes through here.
   */
  async assertProjectAction(projectId: string, organizationId: string, action: typeof RESTRICTABLE_ACTIONS[number],
    aiEntitlement?: { contractNumber?: string; managed: boolean }) {
    const denyAi = (state = 'NONE') => {
      if (aiEntitlement) throw new ForbiddenException({
        code: 'AI_CONTRACT_ENTITLEMENT_REQUIRED', message: 'An active project contract must cover this AI operation',
        details: [{ contractState: state }],
      });
    };
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(organizationId)) return denyAi();
    const tenant = tenantFilter(organizationId);
    const project = await this.db.collection('projects').findOne({ _id: new Types.ObjectId(projectId), ...tenant });
    if (!project) return denyAi();
    const managed = aiEntitlement?.managed;
    const covers = (contract: any) => managed === undefined ||
      (managed ? coversManaged(contract.serviceMode) : coversSelfService(contract.serviceMode));

    const pinned = Types.ObjectId.isValid(String(project.contractId ?? ''))
      ? await this.getContract(String(project.contractId), CONTRACT_ENTITLEMENT_PROJECTION)
      : project.contractNumber
        ? await this.db
            .collection('contracts')
            .findOne({ contractNumber: project.contractNumber, ...tenant }, { projection: CONTRACT_ENTITLEMENT_PROJECTION })
        : null;
    if (pinned && String(pinned.organizationId) !== organizationId) throw new ForbiddenException();
    if (!pinned && project.contractNumber) return denyAi();

    const organization = await this.db.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) });
    const contracts = await this.db
      .collection('contracts')
      .find(tenant, { projection: CONTRACT_ENTITLEMENT_PROJECTION })
      .toArray();
    const resolved = selectContract(contracts, organization, { managed });
    if (pinned) {
      const state = contractState(pinned);
      // A renewal is a new agreement. Self-service work pinned to the expired one continues under it;
      // managed work is scoped to its own contract, and a suspended or ended contract never falls through.
      const renewed = state === 'EXPIRED' && project.serviceType !== 'MANAGED' && coversSelfService(pinned.serviceMode)
        ? resolved.effective.find(item => coversSelfService(item.serviceMode)) : undefined;
      if (!renewed) {
        if (state !== 'EFFECTIVE' || (aiEntitlement && !covers(pinned))) {
          denyAi(state);
          // An unsigned or unpaid contract does not take away what the trial workspace already allows.
          if (!(state === 'PENDING_ACTIVATION' && !pinned.billingTerms)) this.denyContractState(state);
          return;
        }
        return this.assertAction(pinned, action);
      }
    }
    if (resolved.effective.length) return this.assertAnyContract(resolved.effective, action);
    denyAi(resolved.state);
    if (['EXPIRED', 'SUSPENDED', 'TERMINATED'].includes(resolved.state) && organization?.status !== 'TRIAL') {
      this.denyContractState(resolved.state);
    }
  }

  private denyContractState(state: string): never {
    throw new ForbiddenException({ code: 'CONTRACT_ACCESS_RESTRICTED',
      message: 'This contract does not currently permit the operation.', details: [{ contractState: state }] });
  }

  private async assertAnyContract(contracts: any[], action: typeof RESTRICTABLE_ACTIONS[number]) {
    let denial: unknown;
    for (const contract of contracts) {
      try {
        await this.assertAction(contract, action);
        return contract;
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
        denial ??= error;
      }
    }
    throw denial;
  }

  async assertAction(contract: any, action: typeof RESTRICTABLE_ACTIONS[number]) {
    if (!contract.billingTerms) return;
    const summary = await this.summarize(contract);
    if (summary.legacy) return;
    if (summary.accessStatus === 'INACTIVE' || (summary.accessStatus === 'RESTRICTED' && summary.restrictedActions?.includes(action))) {
      throw new ForbiddenException({ code: 'CONTRACT_ACCESS_RESTRICTED', message: 'This contract does not currently permit the operation.' });
    }
    if (action === 'DELIVERABLE_RELEASE' && summary.deliveryStages?.some(stage => summary.stages?.[stage - 1]?.balanceVnd !== 0)) {
      throw new ForbiddenException({ code: 'DELIVERY_PAYMENT_REQUIRED', message: 'Pay the agreed delivery stages before publishing a new deliverable.' });
    }
  }

  async assertProjectCreation(organizationId: string, contractId?: string, contractNumber?: string, managed?: boolean) {
    if (!Types.ObjectId.isValid(organizationId)) return;
    const contracts = this.db.collection('contracts');
    const tenant = { organizationId: { $in: [organizationId, new Types.ObjectId(organizationId)] } };
    if (contractId || contractNumber) {
      if (contractId && !Types.ObjectId.isValid(contractId)) throw new BadRequestException('Invalid contract ID.');
      const contract = Types.ObjectId.isValid(contractId ?? '')
        ? await contracts.findOne({ ...tenant, _id: new Types.ObjectId(contractId) }, { projection: CONTRACT_ENTITLEMENT_PROJECTION })
        : await contracts.findOne({ ...tenant, contractNumber }, { projection: CONTRACT_ENTITLEMENT_PROJECTION });
      if (!contract) throw new ForbiddenException('The project contract must belong to the organization.');
      if (contractNumber && contractNumber !== contract.contractNumber) throw new ForbiddenException('Contract reference does not match.');
      if (contract.billingTerms && ((managed && !['WE_CONVERT_FOR_YOU','HYBRID'].includes(contract.serviceMode)) ||
          (!managed && contract.serviceMode === 'WE_CONVERT_FOR_YOU'))) throw new ForbiddenException('The contract does not cover this service.');
      const state = contractState(contract);
      if (!contract.billingTerms && state !== 'EFFECTIVE' && state !== 'PENDING_ACTIVATION') this.denyContractState(state);
      await this.assertAction(contract, 'PROJECT_CREATE');
      return contract.billingTerms ? String(contract._id) : undefined;
    }
    const scoped = await contracts.find(tenant, { projection: CONTRACT_ENTITLEMENT_PROJECTION }).toArray();
    const organization = await this.db.collection('organizations').findOne({ _id: new Types.ObjectId(organizationId) });
    const service = managed === undefined ? {} : { managed };
    const resolved = selectContract(scoped, organization, service);
    if (resolved.effective.length) {
      const contract = await this.assertAnyContract(resolved.effective, 'PROJECT_CREATE');
      return contract.billingTerms ? String(contract._id) : undefined;
    }
    // No contract, or one that has not been activated yet: the workspace's trial rules apply.
    const ended = ['EXPIRED', 'SUSPENDED', 'TERMINATED'].includes(resolved.state);
    const otherService = rankContracts(scoped, organization).some(item => contractState(item) === 'EFFECTIVE');
    if (organization?.status === 'TRIAL' || (!ended && !otherService && !scoped.some(item => item.billingTerms))) return;
    throw new ForbiddenException({ code: 'CONTRACT_ACCESS_RESTRICTED',
      message: 'No eligible contract allows this project to be created.', details: [{ contractState: resolved.state }] });
  }

  private async processNotices(contract: any, now: Date) {
    const summary = await this.summarize(contract, now);
    if (summary.legacy) return;
    await this.notifyContract(contract, 'CONTRACT_SIGNED', 'signed', 'Contract signed');
    if (contract.activationStatus === 'COMPLETED') {
      await this.notifyContract(contract, 'CONTRACT_ACTIVATED', 'activated', 'Contract service activated');
    }
    if (contract.billingCompletedAt) {
      await this.notifyContract(contract, 'CONTRACT_COMPLETED', 'completed', 'Contract obligations completed');
    }
    for (const stage of summary.stages ?? []) {
      if (!stage.invoiceId || !stage.dueAt) continue;
      const daysUntilDue = Math.ceil((stage.dueAt.valueOf() - now.valueOf()) / DAY_MS);
      await this.notifyContract(contract, 'INVOICE_ISSUED', `invoice:${stage.invoiceId}`, `Payment request issued · ${stage.name}`);
      if (stage.balanceVnd > 0 && !stage.overdue && summary.reminderDays?.includes(daysUntilDue)) {
        await this.notifyContract(contract, 'PAYMENT_DUE', `reminder:${stage.invoiceId}:${daysUntilDue}`, `Payment due · ${stage.name}`);
      }
      if (stage.overdue) {
        await this.notifyContract(contract, 'PAYMENT_OVERDUE', `overdue:${stage.invoiceId}`, `Payment overdue · ${stage.name}`);
      }
      if (stage.paidVnd > 0) {
        const type = stage.balanceVnd > 0 ? 'PARTIAL_PAYMENT_RECEIVED' : 'PAYMENT_COMPLETED';
        await this.notifyContract(contract, type, `payment:${stage.invoiceId}:${stage.paidVnd}`,
          stage.balanceVnd > 0 ? `Partial payment received · ${stage.name}` : `Payment completed · ${stage.name}`);
      }
    }
    const last = contract.billingAccessStatus;
    if (last !== summary.accessStatus) {
      const change = await this.db.collection('contracts').updateOne({ _id: contract._id, billingAccessStatus: last ?? { $exists: false } }, {
        $set: { billingAccessStatus: summary.accessStatus },
        $push: { auditTrail: this.audit('BILLING_ACCESS_CHANGED', 'SYSTEM_BILLING', String(contract._id), `${last ?? 'INACTIVE'} → ${summary.accessStatus}`) } as any,
      });
      if (change.modifiedCount && (summary.accessStatus === 'RESTRICTED' || (last === 'RESTRICTED' && summary.accessStatus === 'ACTIVE'))) {
        await this.notifyContract(contract, 'BILLING_ACCESS_CHANGED', `access:${now.toISOString()}`,
          summary.accessStatus === 'RESTRICTED' ? 'Contract service restricted' : 'Contract service restored');
      }
    }
  }

  private async notifyContract(contract: any, type: string, event: string, title: string) {
    const email = contract.signingProcess?.customerSigner?.email;
    if (email) {
      await this.notifications.createForEmails({
        recipientEmails: [email], type, category: 'CONTRACT_BILLING', title,
        message: `${title} · ${contract.contractNumber}`, organizationId: String(contract.organizationId),
        resourceType: 'CONTRACT', resourceId: String(contract._id),
        eventKey: `contract-billing:${contract._id}:${event}`, actionUrl: '/billing/invoices',
      });
      return;
    }
    await this.notifications.createForOrganizationMembers({
      organizationId: String(contract.organizationId), roles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
      type, category: 'CONTRACT_BILLING', title, message: `${title} · ${contract.contractNumber}`,
      resourceType: 'CONTRACT', resourceId: String(contract._id),
      eventKey: `contract-billing:${contract._id}:${event}`, actionUrl: '/billing/invoices',
    });
  }
}
