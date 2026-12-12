import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { EnterpriseContractService } from '../src/modules/crm/application/enterprise-contract.service';

describe('Enterprise contract dispatch & customer visibility', () => {
  const customerId = new Types.ObjectId().toHexString();
  const customer = { userId: customerId, email: 'buyer@customer.vn', roles: ['CUSTOMER'] };
  const admin = { userId: new Types.ObjectId().toHexString(), isPlatformAdmin: true, roles: [] };
  const sales = { userId: new Types.ObjectId().toHexString(), roles: ['SALES'] };

  let contractsCol: { findOne: jest.Mock; updateOne: jest.Mock };
  let service: EnterpriseContractService;

  function contract(lifecycleStatus: string, extra: Record<string, unknown> = {}) {
    return {
      _id: new Types.ObjectId(),
      contractNumber: 'ALSM-CTR-2026-TEST',
      lifecycleStatus,
      status: 'DRAFT',
      customer: { contactEmail: customer.email },
      createdByUserId: new Types.ObjectId(sales.userId),
      ...extra,
    };
  }

  beforeEach(() => {
    contractsCol = { findOne: jest.fn(), updateOne: jest.fn().mockResolvedValue({}) };
    const mockConnection = {
      db: {
        collection: (name: string) =>
          name === 'contracts' ? contractsCol : { findOne: jest.fn().mockResolvedValue(null) },
      },
    };
    service = new EnterpriseContractService(mockConnection as never);
  });

  it.each(['DRAFT', 'INTERNAL_REVIEW', 'CHANGES_REQUESTED', 'REJECTED', 'READY_FOR_SIGNATURE'])(
    'hides a %s contract from the customer',
    async (lifecycle) => {
      contractsCol.findOne.mockResolvedValue(contract(lifecycle));
      await expect(service.getContractDetail('ALSM-CTR-2026-TEST', customer)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    },
  );

  it('shows contracts once dispatched, and self-service contracts the customer generated', () => {
    const visible = (doc: unknown) =>
      (service as unknown as { isVisibleToCustomer: (d: unknown, u: unknown) => boolean })
        .isVisibleToCustomer(doc, customer);
    expect(visible(contract('SENT_TO_CUSTOMER'))).toBe(true);
    expect(visible(contract('CUSTOMER_VIEWED'))).toBe(true);
    expect(visible(contract('COMPLETED'))).toBe(true);
    expect(
      visible(contract('READY_FOR_SIGNATURE', { createdByUserId: new Types.ObjectId(customerId) })),
    ).toBe(true);
  });

  it('filters undispatched contracts out of the customer contract list', async () => {
    const filter = await (
      service as unknown as { buildTenancyFilter: (p: unknown) => Promise<any> }
    ).buildTenancyFilter({ userId: customerId, userEmail: customer.email });
    const visibility = filter.$and[1].$or;
    expect(visibility[0]).toEqual({
      lifecycleStatus: {
        $nin: ['DRAFT', 'INTERNAL_REVIEW', 'CHANGES_REQUESTED', 'REJECTED', 'READY_FOR_SIGNATURE'],
      },
    });
    expect(visibility).toContainEqual({ createdByUserId: customerId });
  });

  it('refuses a customer signature before the contract is sent', async () => {
    contractsCol.findOne.mockResolvedValue(contract('INTERNAL_REVIEW'));
    await expect(
      service.signContract(
        new Types.ObjectId().toHexString(),
        {
          signerRole: 'CUSTOMER',
          signerName: 'Buyer',
          signerTitle: 'CEO',
          signerEmail: customer.email,
        } as never,
        '127.0.0.1',
        customer,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(contractsCol.updateOne).not.toHaveBeenCalled();
  });

  describe('submitForReview', () => {
    let review: jest.SpyInstance;
    let send: jest.SpyInstance;

    beforeEach(() => {
      contractsCol.findOne.mockResolvedValue(contract('DRAFT'));
      jest
        .spyOn(service as unknown as { assertContractLegalReadiness: () => void }, 'assertContractLegalReadiness')
        .mockImplementation(() => undefined);
      review = jest.spyOn(service, 'reviewContract').mockResolvedValue({} as never);
      send = jest.spyOn(service, 'sendToCustomer').mockResolvedValue({} as never);
      jest.spyOn(service, 'getContractDetail').mockResolvedValue({} as never);
    });

    it('approves and sends straight to the customer when a Platform Admin submits', async () => {
      const id = new Types.ObjectId().toHexString();
      await service.submitForReview(id, admin.userId, admin);
      expect(review).toHaveBeenCalledWith(
        id,
        expect.objectContaining({ action: 'APPROVE' }),
        admin.userId,
        admin,
      );
      expect(send).toHaveBeenCalledWith(id, admin.userId, admin);
      expect(review.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    });

    it('keeps Sales-created contracts in the review queue', async () => {
      await service.submitForReview(new Types.ObjectId().toHexString(), sales.userId, sales);
      expect(contractsCol.updateOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          $set: expect.objectContaining({ lifecycleStatus: 'INTERNAL_REVIEW' }),
        }),
      );
      expect(review).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });
  });
});
