import { model } from 'mongoose';
import { ProviderCompanyProfileSchema } from '../src/modules/admin/infrastructure/provider-company-profile.schema';
import { DEFAULT_ALSM_PROVIDER_PROFILE, ProviderCompanyProfileService } from '../src/modules/admin/application/provider-company-profile.service';
import { PaymentService } from '../src/modules/billing/application/payment.service';

describe('Receiving-account authority', () => {
  const Profile = model('QaProviderWithoutBank', ProviderCompanyProfileSchema);

  it('can create a legal profile without inventing a receiving bank', async () => {
    const document = new Profile(DEFAULT_ALSM_PROVIDER_PROFILE);
    await expect(document.validate()).resolves.toBeUndefined();
    expect(document.bankName).toBe('');
    expect(document.bankAccountNumber).toBe('');
    expect(document.bankAccountHolder).toBe('');
  });

  it('preserves archived bank fields when a legal-profile update omits them', async () => {
    const existing = new Profile({ ...DEFAULT_ALSM_PROVIDER_PROFILE, bankName: 'SYNTHETIC BANK', bankAccountNumber: '0000001234', bankAccountHolder: 'SYNTHETIC BENEFICIARY' });
    const profiles = {
      findOne: () => ({ sort: async () => existing }),
      updateMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockImplementation(async (props) => { const document = new Profile(props); await document.validate(); return document; }),
    };
    const service = new ProviderCompanyProfileService(profiles as never, { append: jest.fn() } as never);
    const result = await service.updateProfile({ ...DEFAULT_ALSM_PROVIDER_PROFILE, bankName: undefined, bankAccountNumber: undefined, bankAccountHolder: undefined } as never);
    expect(result.bankAccountNumber).toBe(existing.bankAccountNumber);
    expect(result.bankAccountHolder).toBe(existing.bankAccountHolder);
    expect(result.version).toBe(2);
  });

  it('never treats a test description or missing provider key as authenticated payment evidence', () => {
    const config = { get: jest.fn().mockReturnValue(undefined) };
    const service = new PaymentService({} as never, {} as never, {} as never, config as never, {} as never);
    expect(service.validateCassoWebhook(undefined, undefined, true)).toBe(false);
    config.get.mockReturnValue('SYNTHETIC-ONLY');
    expect(service.validateCassoWebhook('Apikey WRONG', undefined, true)).toBe(false);
    expect(service.validateCassoWebhook('Apikey SYNTHETIC-ONLY')).toBe(true);
  });
});
