import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import {
  BANK_CONFIG_REPOSITORY,
  BankConfigProps,
  IBankConfigRepository,
} from '../domain/billing.repository.interface';
import { generateCleanBankQrDataUrl } from '../../../shared/utils/bank-qr.helper';
import { BankAccountService } from '../../bank-accounts/application/services/bank-account.service';

export function isApprovedBankConfig(
  bank?: Partial<BankConfigProps> | null,
): bank is BankConfigProps {
  return Boolean(
    bank &&
      bank.isActive !== false &&
      bank.approvedAt &&
      bank.approvedBy &&
      typeof bank.bankId === 'string' &&
      /^\d{6}$/.test(bank.bankId) &&
      typeof bank.accountNumber === 'string' &&
      /^\d{4,34}$/.test(bank.accountNumber) &&
      bank.bankName &&
      bank.accountName,
  );
}

/**
 * Resolves the active administrator-approved VND receiving account from
 * `bank_configs` and/or the default active `bank_accounts` record.
 */
export async function resolveApprovedBankConfig(
  banks: IBankConfigRepository,
  bankAccounts?: Pick<BankAccountService, 'getApprovedDefaultReceivingConfig'>,
): Promise<BankConfigProps | null> {
  let configBank: BankConfigProps | null = null;
  try {
    const candidate = await banks.getActiveConfig();
    if (isApprovedBankConfig(candidate)) {
      configBank = candidate;
    }
  } catch (error) {
    if (!(error instanceof ServiceUnavailableException)) {
      throw error;
    }
  }

  const defaultAccount = bankAccounts?.getApprovedDefaultReceivingConfig
    ? await bankAccounts.getApprovedDefaultReceivingConfig('VND')
    : null;
  const approvedDefault = isApprovedBankConfig(defaultAccount) ? defaultAccount : null;

  if (configBank && approvedDefault) {
    const configTime = new Date(configBank.approvedAt as Date | string).getTime();
    const accountTime = new Date(approvedDefault.approvedAt as Date | string).getTime();
    return accountTime >= configTime ? approvedDefault : configBank;
  }

  return approvedDefault || configBank;
}

@Injectable()
export class InvoicePaymentService {
  constructor(
    @Inject(BANK_CONFIG_REPOSITORY) private readonly banks: IBankConfigRepository,
    @Optional() private readonly bankAccounts?: BankAccountService,
  ) {}

  async details(total: number, currency: string, referenceCode: string) {
    if (currency !== 'VND') {
      return {
        status: 'UNAVAILABLE' as const,
        message: 'Receiving bank configuration requires administrator confirmation.',
        referenceCode,
        amountVnd: total,
        currency,
      };
    }

    const bank = await resolveApprovedBankConfig(this.banks, this.bankAccounts);
    if (!isApprovedBankConfig(bank)) {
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
