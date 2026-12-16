import { Types } from 'mongoose';
import { ContractPaymentReminderJob } from '../src/modules/crm/application/contract-payment-reminder.job';

describe('ContractPaymentReminderJob', () => {
  const contractId = new Types.ObjectId();
  const customerUserId = new Types.ObjectId();

  const makeDeps = (paidInvoice: any = null) => {
    const contractsCol = {
      find: jest.fn(),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    };
    const invoicesCol = {
      findOne: jest.fn().mockResolvedValue(paidInvoice),
    };
    const connection = {
      db: {
        collection: jest.fn((name: string) => {
          if (name === 'contracts') return contractsCol;
          if (name === 'invoices') return invoicesCol;
          return {};
        }),
      },
    };
    const notifications = {
      createForUsers: jest.fn().mockResolvedValue(1),
      createForEmails: jest.fn().mockResolvedValue(1),
    };
    const mailService = {
      sendPaymentDueReminderEmail: jest.fn().mockResolvedValue(true),
    };

    const job = new ContractPaymentReminderJob(
      connection as never,
      notifications as never,
      mailService as never,
    );

    return { job, contractsCol, invoicesCol, notifications, mailService };
  };

  it('sends in-app and email reminders on matching reminderDays for SIGNED trigger', async () => {
    const { job, contractsCol, notifications, mailService } = makeDeps();
    const contract = {
      _id: contractId,
      contractNumber: 'ALSM-CTR-2026-R001',
      status: 'SIGNED',
      signedDate: '2026-12-16',
      totalValue: 11000,
      customerUserId,
      customer: {
        companyName: 'Client Workspace',
        representativeName: 'Nguyen Xuan Cuong',
        contactEmail: 'cuong@fpt.edu.vn',
      },
      signingProcess: {
        customerSigningStatus: 'SIGNED',
        customerSigner: {
          email: 'cuong@fpt.edu.vn',
          signedAt: '2026-12-16T08:00:00.000Z',
        },
      },
      billingTerms: {
        mode: 'INSTALLMENT',
        reminderDays: [3, 0],
        stages: [
          { sequence: 1, name: 'Initial payment', trigger: 'SIGNED', days: 3, basisPoints: 5000 },
          { sequence: 2, name: 'Final payment', trigger: 'SIGNED', days: 10, basisPoints: 5000 },
        ],
      },
    };

    // On 2026-12-16: Stage 1 is 3 days until due (matches 3); Stage 2 is 10 days (no match)
    const countDay0 = await job.processContractReminders(contract, new Date('2026-12-16T10:00:00.000Z'));
    expect(countDay0).toBe(1);
    expect(notifications.createForUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserIds: [customerUserId.toHexString()],
        type: 'PAYMENT_DUE',
        resourceType: 'CONTRACT',
        resourceId: contractId.toHexString(),
        eventKey: `contract-payment-reminder:${contractId.toHexString()}:1:3:2026-12-19`,
      }),
    );
    expect(contractsCol.updateOne).toHaveBeenCalledWith(
      { _id: contractId, sentPaymentReminders: { $ne: '1:3:2026-12-19' } },
      { $addToSet: { sentPaymentReminders: '1:3:2026-12-19' } },
    );
    expect(mailService.sendPaymentDueReminderEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'cuong@fpt.edu.vn',
        contractNumber: 'ALSM-CTR-2026-R001',
        stageName: 'Initial payment',
        amountVnd: 5500,
        dueDate: '2026-12-19',
        daysUntilDue: 3,
      }),
    );

    jest.clearAllMocks();
    // On 2026-12-17: Stage 1 is 2 days until due (does not match [3, 0])
    const countDay1 = await job.processContractReminders(contract, new Date('2026-12-17T10:00:00.000Z'));
    expect(countDay1).toBe(0);
    expect(notifications.createForUsers).not.toHaveBeenCalled();

    // On 2026-12-19: Stage 1 is 0 days until due (matches 0)
    const countDueDay = await job.processContractReminders(contract, new Date('2026-12-19T10:00:00.000Z'));
    expect(countDueDay).toBe(1);
    expect(notifications.createForUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Đến hạn thanh toán hôm nay · Initial payment',
        eventKey: `contract-payment-reminder:${contractId.toHexString()}:1:0:2026-12-19`,
      }),
    );
  });

  it('supports FIXED_DATE trigger and skips paid invoices', async () => {
    const { job, notifications } = makeDeps();
    const contract = {
      _id: contractId,
      contractNumber: 'ALSM-CTR-2026-R002',
      status: 'SIGNED',
      totalValue: 20000,
      customer: { contactEmail: 'buyer@company.vn' },
      signingProcess: { customerSigningStatus: 'SIGNED' },
      billingTerms: {
        mode: 'INSTALLMENT',
        reminderDays: [7, 3, 0],
        stages: [
          { sequence: 1, name: 'Milestone 1', trigger: 'FIXED_DATE', paymentDate: '2026-12-23', basisPoints: 10000 },
        ],
      },
    };

    const count = await job.processContractReminders(contract, new Date('2026-12-16T09:00:00.000Z'));
    expect(count).toBe(1);
    expect(notifications.createForEmails).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientEmails: ['buyer@company.vn'],
        title: 'Nhắc thanh toán (còn 7 ngày) · Milestone 1',
      }),
    );

    const paidDeps = makeDeps({ _id: new Types.ObjectId(), status: 'PAID' });
    const paidCount = await paidDeps.job.processContractReminders(contract, new Date('2026-12-16T09:00:00.000Z'));
    expect(paidCount).toBe(0);
    expect(paidDeps.notifications.createForEmails).not.toHaveBeenCalled();
  });
});
