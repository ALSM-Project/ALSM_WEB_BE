import { ConflictException } from '@nestjs/common';
import {
  invoiceFinancials,
  contractInvoiceFinancials,
} from '../src/modules/billing/domain/invoice-financials';
import { BillingPresenter } from '../src/modules/billing/presentation/response/billing.presenter';
import { InvoicePaymentService } from '../src/modules/billing/application/invoice-payment.service';
import { generateEmvcoQrPayload } from '../src/shared/utils/bank-qr.helper';
import { generateInvoicePdfBuffer } from '../src/modules/billing/application/invoice-pdf.generator';

describe('Issued invoice financial integrity', () => {
  const invoice = {
    amountVnd: 110000,
    totalAmountVnd: 110000,
    subtotalVnd: 100000,
    taxAmountVnd: 10000,
    vatRate: 10,
    currency: 'VND',
  };
  it('preserves the approved breakdown through list and detail presenters without double VAT', () => {
    for (const result of [
      invoiceFinancials(invoice),
      BillingPresenter.toInvoiceResponse(invoice),
      BillingPresenter.toInvoiceDetailResponse(invoice),
    ]) {
      expect(result).toMatchObject({
        amountVnd: 110000,
        subtotalVnd: 100000,
        taxAmountVnd: 10000,
        totalAmountVnd: 110000,
        currency: 'VND',
      });
    }
    expect(invoice).toEqual({
      amountVnd: 110000,
      totalAmountVnd: 110000,
      subtotalVnd: 100000,
      taxAmountVnd: 10000,
      vatRate: 10,
      currency: 'VND',
    });
  });
  it('preserves a legacy gross total without inventing tax or changing the record', () => {
    const legacy = Object.freeze({ amountVnd: 110000 });
    expect(invoiceFinancials(legacy)).toMatchObject({
      totalAmountVnd: 110000,
      financialDataStatus: 'LEGACY_TOTAL_ONLY',
    });
    expect(invoiceFinancials(legacy).taxAmountVnd).toBeUndefined();
  });
  it.each([
    { ...invoice, totalAmountVnd: 121000 },
    { ...invoice, amount: 121000 },
    { ...invoice, taxAmountVnd: 20000 },
    { ...invoice, amountVnd: -1 },
  ])('requires explicit correction of inconsistent historical totals', (data) => {
    const before = JSON.stringify(data);
    expect(() => invoiceFinancials(data)).toThrow(ConflictException);
    expect(JSON.stringify(data)).toBe(before);
  });
  it('keeps an approved zero VAT and currency on new invoices', () => {
    expect(
      contractInvoiceFinancials({
        commercialTerms: {
          subtotal: 100000,
          vatAmount: 0,
          vatRate: 0,
          totalValue: 100000,
          currency: 'VND',
        },
      }),
    ).toMatchObject({ subtotalVnd: 100000, taxAmountVnd: 0, vatRate: 0, totalAmountVnd: 100000 });
  });
  const bank = {
    id: 'fixture',
    bankId: '970422',
    bankName: 'SYNTHETIC BANK',
    accountNumber: '0000001234',
    accountName: 'SYNTHETIC BENEFICIARY',
    isActive: true,
    approvedBy: 'synthetic-admin',
    approvedAt: new Date(),
  };
  it('never enables receiving money from an unconfirmed bank config', async () => {
    const svc = new InvoicePaymentService({
      getActiveConfig: jest.fn().mockResolvedValue({ ...bank, approvedAt: undefined }),
      updateConfig: jest.fn(),
      seedDefaults: jest.fn(),
    });
    const result = await svc.details(110000, 'VND', 'QA-INVOICE');
    expect(result.status).toBe('UNAVAILABLE');
    expect(result).not.toHaveProperty('qrDataUrl');
    expect(result).not.toHaveProperty('accountNumber');
  });
  it('uses the same approved bank and gross amount for payment data and EMV payload', async () => {
    const svc = new InvoicePaymentService({
      getActiveConfig: jest.fn().mockResolvedValue(bank),
      updateConfig: jest.fn(),
      seedDefaults: jest.fn(),
    });
    const result = await svc.details(110000, 'VND', 'QA-INVOICE');
    expect(result).toMatchObject({
      status: 'READY',
      amountVnd: 110000,
      accountNumber: bank.accountNumber,
      bankId: bank.bankId,
    });
    expect(result.status === 'READY' && result.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    const payload = generateEmvcoQrPayload({
      bankBin: bank.bankId,
      accountNumber: bank.accountNumber,
      amount: 110000,
      message: 'QA-INVOICE',
    });
    expect(payload).toContain('5406110000');
    expect(payload).toContain('0110' + bank.accountNumber);
    expect(() => generateEmvcoQrPayload({ bankBin: '', accountNumber: '' })).toThrow();
  });
  it('resolves the admin-configured default receiving bank account when legacy bank_configs is unconfirmed', async () => {
    const svc = new InvoicePaymentService(
      {
        getActiveConfig: jest.fn().mockResolvedValue({ ...bank, bankId: 'MB', approvedAt: undefined, approvedBy: undefined }),
        updateConfig: jest.fn(),
        seedDefaults: jest.fn(),
      },
      {
        getApprovedDefaultReceivingConfig: jest.fn().mockResolvedValue(bank),
      } as never,
    );
    const result = await svc.details(11000, 'VND', 'INV-2026-D24C');
    expect(result).toMatchObject({
      status: 'READY',
      bankName: bank.bankName,
      bankId: bank.bankId,
      accountNumber: bank.accountNumber,
      accountName: bank.accountName,
      amountVnd: 11000,
      referenceCode: 'INV-2026-D24C',
    });
    expect(result.status === 'READY' && result.qrDataUrl).toMatch(/^data:image\/png;base64,/);
  });
  it('embeds a Unicode font and produces a complete PDF document', async () => {
    const pdf = await generateInvoicePdfBuffer({
      ...invoice,
      invoiceNumber: 'QA-ONLY',
      planName: 'Kiểm thử',
      planTier: 'ENTERPRISE',
      status: 'PENDING',
      billingPeriodStart: '2026-11-30',
      billingPeriodEnd: '2026-12-30',
      customerName: 'Trần Giả Lập',
      organizationName: 'CÔNG TY GIẢ LẬP KIỂM THỬ',
    });
    expect(pdf.subarray(0, 8).toString()).toBe('%PDF-1.4');
    expect(pdf.toString('latin1')).toContain('/ToUnicode');
    expect(pdf.toString('latin1')).toMatch(/%%EOF\s*$/);
  });
});
