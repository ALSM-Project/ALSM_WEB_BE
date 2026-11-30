import { ServiceUnavailableException } from '@nestjs/common';
import * as PDFKit from 'pdfkit';
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { invoiceFinancials, InvoiceFinancialInput } from '../domain/invoice-financials';

const PDFDocument = (PDFKit as unknown as { default?: typeof PDFKit }).default || PDFKit;
export interface InvoicePdfData extends InvoiceFinancialInput {
  invoiceNumber: string;
  planName: string;
  planTier: string;
  amountVnd: number;
  status: string;
  billingPeriodStart: Date | string;
  billingPeriodEnd: Date | string;
  paidAt?: Date | string | null;
  paymentMethod?: string | null;
  organizationName?: string;
  customerName?: string;
  customerEmail?: string;
  paymentDetails?: {
    status?: string;
    bankName?: string;
    accountNumber?: string;
    accountName?: string;
    referenceCode?: string;
    message?: string;
  };
}

/** Unicode and PDF structure are encoded by PDFKit, never raw PDF text operators. */
export async function generateInvoicePdfBuffer(data: InvoicePdfData): Promise<Buffer> {
  const candidates = [process.env.CONTRACT_PDF_FONT_PATH, resolve('fonts/times.ttf')].filter(
    Boolean,
  ) as string[];
  const font = candidates.find((p) => {
    try {
      accessSync(p, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!font)
    throw new ServiceUnavailableException({
      code: 'INVOICE_PDF_FONT_UNAVAILABLE',
      message: 'A readable Unicode invoice font is required.',
    });
  const money = invoiceFinancials(data);
  const formatMoney = (n: number) =>
    new Intl.NumberFormat('vi-VN').format(n) + ' ' + money.currency;
  const date = (value?: Date | string | null) =>
    value ? new Date(value).toISOString().slice(0, 10) : 'N/A';
  return new Promise((done, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, pdfVersion: '1.4' });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.once('error', reject);
    doc.once('end', () => done(Buffer.concat(chunks)));
    doc.font(font);
    doc.info.Title = 'Invoice ' + data.invoiceNumber;
    doc.fontSize(18).text('ALSM SOFTWARE - INVOICE & RECEIPT');
    doc.moveDown().fontSize(11);
    const row = (label: string, value: string) => doc.text(label + ': ' + value, { width: 495 });
    row('Invoice Number', data.invoiceNumber);
    row('Status', data.status);
    row('Billing Period', date(data.billingPeriodStart) + ' to ' + date(data.billingPeriodEnd));
    row('Payment Method', data.paymentMethod || 'Not recorded');
    if (data.paidAt) row('Paid On', date(data.paidAt));
    doc.moveDown();
    row('Organisation', data.organizationName || 'Not recorded');
    row('Customer', data.customerName || 'Not recorded');
    row('Email', data.customerEmail || 'Not recorded');
    doc.moveDown();
    row('Service', data.planName + ' (' + data.planTier + ')');
    if (money.subtotalVnd !== undefined && money.taxAmountVnd !== undefined) {
      row('Subtotal', formatMoney(money.subtotalVnd));
      row('VAT', formatMoney(money.taxAmountVnd));
    } else row('Tax breakdown', 'Not recorded on the historical invoice');
    row('TOTAL DUE', formatMoney(money.totalAmountVnd));
    doc.moveDown();
    const bank = data.paymentDetails;
    if (bank?.status === 'READY') {
      row('Beneficiary Bank', bank.bankName || '');
      row('Account Number', bank.accountNumber || '');
      row('Account Name', bank.accountName || '');
      row('Payment Reference', bank.referenceCode || '');
    } else
      row(
        'Payment instructions',
        bank?.message || 'Receiving bank configuration pending administrator confirmation.',
      );
    doc.end();
  });
}
