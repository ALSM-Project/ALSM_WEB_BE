import { Types } from 'mongoose';
import { allocation } from '../src/modules/crm/application/contract-billing.service';
import { EnterpriseContractService } from '../src/modules/crm/application/enterprise-contract.service';

/**
 * Regression for 859f0b1: createContract stored the raw request instead of the built schedule, so
 * stages had no sequence, amount or version. Invoices were issued without an amount, bank
 * transfers stayed unmatched and the paid contract was never activated.
 */
describe('createContract stores the built payment schedule', () => {
  const create = async (billingTerms?: Record<string, unknown>, totalValue = 100_000) => {
    const insertOne = jest.fn().mockResolvedValue({ insertedId: new Types.ObjectId() });
    const organizationId = new Types.ObjectId();
    const collections: Record<string, unknown> = {
      contracts: { findOne: jest.fn(), insertOne },
      organizations: { findOne: jest.fn().mockResolvedValue({ _id: organizationId, name: 'QA workspace' }) },
    };
    const empty = { findOne: jest.fn().mockResolvedValue(null) };
    const service = new EnterpriseContractService({
      db: { collection: (name: string) => collections[name] ?? empty },
    } as never);
    jest
      .spyOn(service as unknown as { mapFullContract: (doc: unknown) => unknown }, 'mapFullContract')
      .mockImplementation((doc) => doc);
    await service.createContract(
      {
        title: 'QA contract',
        serviceMode: 'SELF_SERVICE_CONVERSION',
        contractType: 'ENTERPRISE_HYBRID_MSA',
        organizationId: organizationId.toHexString(),
        planTier: 'ENTERPRISE',
        effectiveDate: '2026-12-01',
        endDate: '2027-12-01',
        customer: {
          companyName: 'QA',
          taxId: '0101234567',
          businessAddress: 'Ha Noi',
          representativeName: 'QA',
          representativeTitle: 'Director',
          contactEmail: 'qa@example.test',
        },
        scope: { screensQuota: 3, programsQuota: 2, storageGb: 5 },
        commercialTerms: { totalValue, currency: 'VND', discountPercent: 0, vatRate: 10 },
        ...(billingTerms ? { billingTerms } : {}),
      } as never,
      new Types.ObjectId().toHexString(),
    );
    return insertOne.mock.calls[0][0];
  };
  const signed = { name: 'Initial', trigger: 'SIGNED', days: 3 };
  const fixed = { name: 'Final', trigger: 'FIXED_DATE', paymentDate: '2027-01-16' };

  it.each([
    ['one-time', { mode: 'ONE_TIME', stages: [{ ...signed, basisPoints: 10000 }] }, 100_000, [110_000]],
    [
      'percentage instalments with rounding',
      {
        mode: 'INSTALLMENT',
        stages: [
          { ...signed, basisPoints: 3333 },
          { name: 'Second', trigger: 'RELATIVE_DATE', days: 10, basisPoints: 3333 },
          { ...fixed, basisPoints: 3334 },
        ],
      },
      100_001,
      [36_663, 36_663, 36_675],
    ],
    [
      'fixed-amount instalments',
      { mode: 'INSTALLMENT', stages: [{ ...signed, amountVnd: 40_000 }, { ...fixed, amountVnd: 70_000 }] },
      100_000,
      [40_000, 70_000],
    ],
  ])('%s', async (_name, terms, subtotal, amounts) => {
    const contract = await create(terms, subtotal);
    const { stages, totalVnd, version, activationStages } = contract.billingTerms;
    expect(stages.map((stage: { amountVnd: number }) => stage.amountVnd)).toEqual(amounts);
    expect(stages.map((stage: { sequence: number }) => stage.sequence)).toEqual(amounts.map((_, index) => index + 1));
    expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(totalVnd);
    expect(totalVnd).toBe(contract.totalValue);
    expect(version).toBe(1);
    expect(activationStages).toEqual([1]);
    // What the Casso reconciliation does with the issued invoice of the first stage.
    expect(allocation(stages[0].amountVnd, 0, stages[0].amountVnd)).toEqual({
      allocatedVnd: amounts[0],
      excessVnd: 0,
      paidVnd: amounts[0],
    });
  });

  it('keeps contracts without payment terms on the legacy one-time flow', async () => {
    const contract = await create();
    expect(contract).not.toHaveProperty('billingTerms');
    expect(contract.totalValue).toBe(110_000);
  });
});
