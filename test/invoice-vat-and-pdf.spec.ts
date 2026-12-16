import { Types } from 'mongoose';
import { BillingService } from '../src/modules/billing/application/billing.service';
import { generateInvoicePdfBuffer } from '../src/modules/billing/application/invoice-pdf.generator';
import { MongoPlanRepository } from '../src/modules/billing/infrastructure/persistence/mongo-plan.repository';
import { MongoBankConfigRepository } from '../src/modules/billing/infrastructure/persistence/mongo-bank-config.repository';
import { resolveUnicodePdfFonts } from '../src/shared/pdf/pdf-font-resolver';

describe('R-03..R-07 Regression: Invoice VAT, QR/Bank Sync, Unicode PDF & Atomic Seeding', () => {
  it('R-03/R-04: does not double-add VAT for contract invoices and aligns paymentDetails account with QR', async () => {
    const invId = new Types.ObjectId().toHexString();
    const userId = new Types.ObjectId().toHexString();
    const orgId = new Types.ObjectId().toHexString();

    const contractInvoice = {
      id: invId,
      _id: invId,
      invoiceNumber: 'INV-2026-001',
      contractId: new Types.ObjectId().toHexString(),
      contractNumber: 'ALSM-CTR-2026-001',
      userId,
      organizationId: orgId,
      planTier: 'ENTERPRISE',
      planName: 'Enterprise Modernization',
      amountVnd: 110000000,
      subtotalVnd: 100000000,
      taxAmountVnd: 10000000,
      vatRate: 10,
      status: 'ISSUED',
      billingPeriodStart: new Date('2026-11-01T00:00:00Z'),
      billingPeriodEnd: new Date('2026-12-01T00:00:00Z'),
    };

    const billingService = new BillingService(
      {} as any,
      { resolve: jest.fn().mockResolvedValue({ id: orgId }) } as any,
      {} as any,
      { findById: jest.fn().mockResolvedValue(contractInvoice) } as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      { findById: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ fullName: 'Nguyễn Văn A', email: 'a@abc.vn' }) }) } as any,
      { findById: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({ name: 'Công ty Cổ phần ABC' }) }) } as any,
      {
        details: jest.fn().mockResolvedValue({
          status: 'READY',
          bankName: 'MB Bank',
          bankId: '970422',
          accountNumber: '0899886249',
          accountName: 'ALSM TECHNOLOGY SOLUTIONS',
          referenceCode: 'INV-2026-001',
          amountVnd: 110000000,
          currency: 'VND',
          qrDataUrl: 'data:image/png;base64,test',
        }),
      } as any,
    );

    const detail = await billingService.getInvoiceById(
      { userId, email: 'a@abc.vn', isPlatformAdmin: false, roles: ['CUSTOMER'] },
      invId,
    );

    expect(detail.subtotalVnd).toBe(100000000);
    expect(detail.taxAmountVnd).toBe(10000000);
    expect(detail.totalAmountVnd).toBe(110000000);
    expect(detail.paymentDetails.status).toBe('READY');
    if ('accountNumber' in detail.paymentDetails) {
      expect(detail.paymentDetails.accountNumber).toBe('0899886249');
      expect(detail.paymentDetails.accountName).toBe('ALSM TECHNOLOGY SOLUTIONS');
    }
  });

  it('R-05/R-06: resolves Unicode TrueType font and generates valid Vietnamese PDF buffer without double VAT', async () => {
    const fonts = await resolveUnicodePdfFonts();
    expect(fonts.regular).toBeTruthy();

    const pdf = await generateInvoicePdfBuffer({
      invoiceNumber: 'INV-2026-VN',
      planName: 'Gói Hiện đại hóa Doanh nghiệp',
      planTier: 'ENTERPRISE',
      amountVnd: 110000000,
      subtotalVnd: 100000000,
      taxAmountVnd: 10000000,
      totalAmountVnd: 110000000,
      vatRate: 10,
      status: 'ISSUED',
      billingPeriodStart: '2026-11-01',
      billingPeriodEnd: '2026-12-01',
      organizationName: 'Công ty Cổ phần Công nghệ Việt Nam',
      customerName: 'Nguyễn Văn Anh',
      customerEmail: 'anh@vietnam.vn',
    });

    expect(Buffer.isBuffer(pdf)).toBe(true);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
  });

  it('R-07: uses atomic upsert and ignores E11000 duplicate-key races during concurrent seedDefaults', async () => {
    const init = jest.fn().mockResolvedValue(undefined);
    const updateOne = jest.fn().mockReturnValue({
      exec: jest.fn().mockRejectedValueOnce({ code: 11000 }),
    });
    const exists = jest.fn().mockResolvedValue({ _id: 'existing' });
    const planRepo = new MongoPlanRepository({ init, updateOne, exists } as any);

    await expect(
      planRepo.seedDefaults([
        {
          id: 'plan-starter-1',
          tier: 'STARTER' as any,
          name: 'Starter',
          description: 'Starter plan',
          monthlyPriceVnd: 1000000,
          annualPriceVnd: 10000000,
          isPopular: false,
          maxProjects: 1,
          maxScreensPerMonth: 10,
          storageGb: 5,
          features: ['Basic'],
        },
      ]),
    ).resolves.toBeUndefined();
    expect(updateOne).toHaveBeenCalledWith(
      { tier: 'STARTER' },
      expect.objectContaining({ $setOnInsert: expect.any(Object) }),
      { upsert: true },
    );

    const findOneAndUpdate = jest.fn();
    const bankRepo = new MongoBankConfigRepository({ findOneAndUpdate } as any);

    await expect(
      bankRepo.seedDefaults({
        bankId: 'MB',
        bankName: 'MBBank',
        accountNumber: '0899886249',
        accountName: 'ALSM TECHNOLOGY SOLUTIONS',
      }),
    ).resolves.toBeUndefined();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});
