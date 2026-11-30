import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  BANK_CONFIG_REPOSITORY,
  IBankConfigRepository,
} from '../domain/billing.repository.interface';
import { generateCleanBankQrDataUrl } from '../../../shared/utils/bank-qr.helper';

@Injectable()
export class InvoicePaymentService {
  constructor(@Inject(BANK_CONFIG_REPOSITORY) private readonly banks: IBankConfigRepository) {}

  async details(total: number, currency: string, referenceCode: string) {
    let bank;
    try {
      bank = await this.banks.getActiveConfig();
    } catch (error) {
      if (!(error instanceof ServiceUnavailableException)) throw error;
      return {
        status: 'UNAVAILABLE' as const,
        message: 'Receiving bank configuration requires administrator confirmation.',
        referenceCode,
        amountVnd: total,
        currency,
      };
    }
    if (
      currency !== 'VND' ||
      !bank.approvedAt ||
      !bank.approvedBy ||
      !/^\d{6}$/.test(bank.bankId) ||
      !/^\d{4,34}$/.test(bank.accountNumber) ||
      !bank.bankName ||
      !bank.accountName
    ) {
      return {
        status: 'UNAVAILABLE' as const,
        message: 'Receiving bank configuration requires administrator confirmation.',
        referenceCode,
        amountVnd: total,
        currency,
      };
    }
    return {
      status: 'READY' as const,
      bankName: bank.bankName,
      bankId: bank.bankId,
      accountNumber: bank.accountNumber,
      accountName: bank.accountName,
      referenceCode,
      amountVnd: total,
      currency,
      qrDataUrl: await generateCleanBankQrDataUrl({
        bankBin: bank.bankId,
        accountNumber: bank.accountNumber,
        accountName: bank.accountName,
        amount: total,
        message: referenceCode,
      }),
    };
  }
}
