import { ConflictException } from '@nestjs/common';

export interface InvoiceFinancialInput {
  amountVnd?: number;
  amount?: number;
  subtotalVnd?: number;
  taxAmountVnd?: number;
  totalAmountVnd?: number;
  vatRate?: number;
  currency?: string;
}

/** Read-only projection. Historical invoices are never rewritten or re-taxed. */
export function invoiceFinancials(input: InvoiceFinancialInput) {
  const total = input.totalAmountVnd ?? input.amountVnd ?? input.amount;
  const values = [
    total,
    input.amountVnd,
    input.amount,
    input.subtotalVnd,
    input.taxAmountVnd,
  ].filter((v) => v !== undefined);
  const invalid = values.some((v) => !Number.isSafeInteger(v) || v! < 0);
  const explicit = input.subtotalVnd !== undefined && input.taxAmountVnd !== undefined;
  if (
    total === undefined ||
    invalid ||
    (explicit && input.subtotalVnd! + input.taxAmountVnd! !== total) ||
    [input.amountVnd, input.amount].some((v) => v !== undefined && v !== total)
  ) {
    throw new ConflictException({
      code: 'INVOICE_FINANCIAL_REVIEW_REQUIRED',
      message: 'Stored invoice totals require an approved correction; no values were changed.',
    });
  }
  return {
    amountVnd: total,
    totalAmountVnd: total,
    subtotalVnd: explicit ? input.subtotalVnd : undefined,
    taxAmountVnd: explicit ? input.taxAmountVnd : undefined,
    vatRate: explicit ? input.vatRate : undefined,
    currency: input.currency || 'VND',
    financialDataStatus: explicit
      ? ('EXPLICIT_BREAKDOWN' as const)
      : ('LEGACY_TOTAL_ONLY' as const),
  };
}

/** Only approved commercial fields may become a new invoice; no inferred VAT. */
export function contractInvoiceFinancials(contract: {
  totalValue?: number;
  currency?: string;
  commercialTerms?: {
    subtotal?: number;
    vatAmount?: number;
    vatRate?: number;
    totalValue?: number;
    currency?: string;
  };
}) {
  const terms = contract.commercialTerms;
  return invoiceFinancials({
    totalAmountVnd: terms?.totalValue ?? contract.totalValue,
    subtotalVnd: terms?.subtotal,
    taxAmountVnd: terms?.vatAmount,
    vatRate: terms?.vatRate,
    currency: terms?.currency ?? contract.currency,
  });
}
