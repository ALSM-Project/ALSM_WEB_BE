import { ConflictException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BankConfigProps, IBankConfigRepository } from '../../domain/billing.repository.interface';
import { BankConfig, BankConfigDocument } from '../bank-config.schema';
import { BankAccountService } from '../../../bank-accounts/application/services/bank-account.service';

@Injectable()
export class MongoBankConfigRepository implements IBankConfigRepository {
  constructor(
    @InjectModel(BankConfig.name)
    private readonly model: Model<BankConfigDocument>,
    @Optional()
    private readonly bankAccountService?: BankAccountService,
  ) {}

  private toDomain(doc: BankConfigDocument): BankConfigProps {
    return {
      id: doc._id.toString(),
      bankId: doc.bankId,
      bankName: doc.bankName,
      accountNumber: doc.accountNumber,
      accountName: doc.accountName,
      isActive: doc.isActive,
      approvedBy: doc.approvedBy,
      approvedAt: doc.approvedAt,
    };
  }

  async getActiveConfig(): Promise<BankConfigProps> {
    const activeBankAccount = await this.bankAccountService?.getActiveReceivingConfig('VND');
    if (activeBankAccount) {
      return activeBankAccount;
    }

    if ((await this.model.countDocuments({ isActive: { $ne: false } }).exec()) > 1) {
      throw new ServiceUnavailableException(
        'Multiple receiving bank configurations require administrator reconciliation.',
      );
    }
    const doc = await this.model.findOne({ isActive: { $ne: false } }).exec();
    if (!doc) {
      throw new ServiceUnavailableException({
        code: 'BANK_CONFIG_NOT_CONFIGURED',
        message: 'An administrator must confirm the receiving bank configuration.',
      });
    }
    return this.toDomain(doc);
  }

  async seedDefaults(_defaultConfig: BankConfigProps): Promise<void> {
    // Never seed or overwrite receiving accounts. An administrator must confirm them.
  }

  async updateConfig(props: Partial<BankConfigProps>): Promise<BankConfigProps> {
    if (await this.model.countDocuments({ isActive: { $ne: false } }).exec() > 1) {
      throw new ConflictException('Multiple receiving bank configurations require administrator reconciliation.');
    }
    const doc = await this.model
      .findOneAndUpdate({ isActive: { $ne: false } }, { $set: props }, { new: true, upsert: true })
      .exec();
    return this.toDomain(doc);
  }
}
