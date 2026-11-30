import * as PDFDocModule from 'pdfkit';
import { resolveUnicodePdfFonts } from '../../../shared/pdf/pdf-font-resolver';

const PDFDocument = (PDFDocModule as unknown as { default?: typeof PDFDocModule }).default ?? PDFDocModule;

export interface InvoicePdfData {
  invoiceNumber: string;
  planName: string;
  planTier: string;
  amountVnd: number;
  subtotalVnd?: number;
  taxAmountVnd?: number;
  totalAmountVnd?: number;
  taxRate?: number;
  vatRate?: number;
  status: string;
  billingPeriodStart: Date | string;
  billingPeriodEnd: Date | string;
  paidAt?: Date | string | null;
  paymentMethod?: string | null;
  organizationName?: string;
  customerName?: string;
  customerEmail?: string;
  paymentDetails?: {
    bankName?: string;
    accountNumber?: string;
    accountName?: string;
    referenceCode?: string;
  };
}

export async function generateInvoicePdfBuffer(data: InvoicePdfData): Promise<Buffer> {
  const formatMoney = (amount: number) => `${new Intl.NumberFormat('vi-VN').format(amount)} VND`;

  const formatDate = (date?: Date | string | null) => {
    if (!date) return 'N/A';
    try {
      const d = typeof date === 'string' ? new Date(date) : date;
      return d.toISOString().split('T')[0];
    } catch {
      return String(date);
    }
  };

  const orgName = data.organizationName || 'ALSM Enterprise Client';
  const custName = data.customerName || 'Enterprise Administrator';
  const custEmail = data.customerEmail || 'enterprise@company.com';
  const invNumber = data.invoiceNumber;
  const planName = data.planName || 'Enterprise Modernization';
  const planTier = data.planTier || 'ENTERPRISE';
  const status = (data.status || 'ISSUED').toUpperCase();
  const period = `${formatDate(data.billingPeriodStart)} to ${formatDate(data.billingPeriodEnd)}`;
  const payMethod = data.paymentMethod || 'Bank Wire / QR Payment';

  const vatRatePercent =
    typeof data.vatRate === 'number'
      ? data.vatRate
      : typeof data.taxRate === 'number'
        ? Math.round(data.taxRate * 100)
        : 10;

  const total =
    typeof data.totalAmountVnd === 'number'
      ? data.totalAmountVnd
      : data.amountVnd;
  const subtotal =
    typeof data.subtotalVnd === 'number'
      ? data.subtotalVnd
      : Math.round(total / (1 + vatRatePercent / 100));
  const vat =
    typeof data.taxAmountVnd === 'number'
      ? data.taxAmountVnd
      : Math.max(0, total - subtotal);

  const bankName = data.paymentDetails?.bankName || 'MB Bank (Military Commercial Joint Stock Bank)';
  const accountNumber = data.paymentDetails?.accountNumber || '0899886249';
  const accountName = data.paymentDetails?.accountName || 'ALSM TECHNOLOGY SOLUTIONS';
  const referenceCode = data.paymentDetails?.referenceCode || `ALSM ${invNumber}`;

  const fonts = await resolveUnicodePdfFonts();

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, pdfVersion: '1.4' });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font(fonts.bold).fontSize(18).text('ALSM SOFTWARE - ENTERPRISE MODERNIZATION');
    doc
      .font(fonts.regular)
      .fontSize(10)
      .fillColor('#475569')
      .text('Application Legacy Screen Modernization Platform | https://alsm.io');
    doc.moveDown(0.5);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.8);

    const headerY = doc.y;
    doc.font(fonts.bold).fontSize(15).fillColor('#0f172a').text('HÓA ĐƠN & BIÊN NHẬN / OFFICIAL INVOICE', 50, headerY);
    doc.font(fonts.bold).fontSize(11).text(`Trạng thái: [ ${status} ]`, 370, headerY + 3, { align: 'right', width: 175 });
    doc.moveDown(1);

    doc.font(fonts.regular).fontSize(10).fillColor('#1e293b');
    doc.text(`Số hóa đơn (Invoice No.): ${invNumber}`);
    doc.text(`Ngày phát hành (Issue Date): ${formatDate(data.billingPeriodStart)}`);
    doc.text(`Kỳ thanh toán (Billing Period): ${period}`);
    doc.text(`Phương thức (Payment Method): ${payMethod}`);
    if (data.paidAt) {
      doc.text(`Ngày thanh toán (Paid On): ${formatDate(data.paidAt)}`);
    }

    doc.moveDown(0.6);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#94a3b8').stroke();
    doc.moveDown(0.6);

    doc.font(fonts.bold).fontSize(11).text('THÔNG TIN KHÁCH HÀNG / BILL TO:');
    doc.font(fonts.regular).fontSize(10);
    doc.text(`Tổ chức / Đơn vị: ${orgName}`);
    doc.text(`Người đại diện: ${custName} <${custEmail}>`);

    doc.moveDown(0.6);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#94a3b8').stroke();
    doc.moveDown(0.6);

    const tableTop = doc.y;
    doc.font(fonts.bold).fontSize(10);
    doc.text('STT', 50, tableTop, { width: 35 });
    doc.text('MÔ TẢ DỊCH VỤ / DESCRIPTION', 90, tableTop, { width: 250 });
    doc.text('SL', 350, tableTop, { width: 40, align: 'right' });
    doc.text('THÀNH TIỀN (VND)', 400, tableTop, { width: 145, align: 'right' });
    doc.moveDown(0.4);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.5);

    const rowY = doc.y;
    doc.font(fonts.regular).fontSize(10);
    doc.text('1', 50, rowY, { width: 35 });
    doc.text(`${planName} (${planTier}) Modernization License`, 90, rowY, { width: 250 });
    doc.text('1', 350, rowY, { width: 40, align: 'right' });
    doc.text(formatMoney(subtotal), 400, rowY, { width: 145, align: 'right' });
    doc.moveDown(1.2);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.8);

    const sumX = 310;
    doc.font(fonts.regular).fontSize(10);
    doc.text('Tạm tính (Subtotal):', sumX, doc.y, { width: 120 });
    doc.text(formatMoney(subtotal), 430, doc.y - 12, { width: 115, align: 'right' });
    doc.moveDown(0.4);
    doc.text(`Thuế GTGT (VAT ${vatRatePercent}%):`, sumX, doc.y, { width: 120 });
    doc.text(formatMoney(vat), 430, doc.y - 12, { width: 115, align: 'right' });
    doc.moveDown(0.4);
    doc.moveTo(sumX, doc.y).lineTo(545, doc.y).strokeColor('#64748b').stroke();
    doc.moveDown(0.4);
    doc.font(fonts.bold).fontSize(12);
    doc.text('TỔNG CỘNG (TOTAL):', sumX, doc.y, { width: 130 });
    doc.text(formatMoney(total), 430, doc.y - 14, { width: 115, align: 'right' });

    doc.moveDown(1.5);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.6);

    doc.font(fonts.bold).fontSize(10).text('THÔNG TIN CHUYỂN KHOẢN / BANKING DETAILS:');
    doc.font(fonts.regular).fontSize(9.5);
    doc.text(`Ngân hàng (Beneficiary Bank): ${bankName}`);
    doc.text(`Số tài khoản (Account Number): ${accountNumber}`);
    doc.text(`Chủ tài khoản (Account Name): ${accountName}`);
    doc.text(`Nội dung chuyển khoản (Reference): ${referenceCode}`);

    doc.moveDown(2);
    doc.font(fonts.italic).fontSize(8.5).fillColor('#64748b');
    doc.text('Hóa đơn điện tử được tạo tự động bởi hệ thống ALSM Enterprise Modernization Platform.');
    doc.text('Liên hệ hỗ trợ: billing@alsm.io | support@alsm.io');

    doc.end();
  });
}
