import { ConfigService } from '@nestjs/config';
import { AiValidationRuntimeGuard } from '../src/modules/validation/application/ai-validation-runtime.guard';
import { AiValidatorPort } from '../src/modules/validation/domain/ai-validator.port';
import { ConversionType } from '../src/modules/projects/domain/project.types';

describe('AiValidationRuntimeGuard', () => {
  const validator = { getMetadata: jest.fn() };
  const bmsValidator = { getMetadata: jest.fn() };
  beforeEach(() => jest.clearAllMocks());

  it('reads BMS metadata from its own port without consulting the COBOL provider', () => {
    const metadata = {
      provider: 'openai',
      model: 'bms-model',
      promptVersion: 'semantic-bms-react-v1',
    };
    bmsValidator.getMetadata.mockReturnValue(metadata);
    const guard = new AiValidationRuntimeGuard(
      configuration(true, 'openai'),
      validator as unknown as AiValidatorPort,
      bmsValidator as unknown as AiValidatorPort,
    );
    expect(guard.assertAvailable(ConversionType.BMS_DSPF_TO_FRONTEND)).toEqual(metadata);
    expect(validator.getMetadata).not.toHaveBeenCalled();
  });

  it('rejects disabled execution before consulting the fake adapter', () => {
    const guard = new AiValidationRuntimeGuard(
      configuration(false, 'openai'),
      validator as unknown as AiValidatorPort,
      bmsValidator as unknown as AiValidatorPort,
    );

    expect(() => guard.assertAvailable()).toThrow('AI validation is disabled');
    expect(validator.getMetadata).not.toHaveBeenCalled();
  });

  it('rejects an enabled fake or unsupported provider', () => {
    const guard = new AiValidationRuntimeGuard(
      configuration(true, 'fake'),
      validator as unknown as AiValidatorPort,
      bmsValidator as unknown as AiValidatorPort,
    );

    expect(() => guard.assertAvailable()).toThrow(
      'A supported AI validation provider is not configured',
    );
    expect(validator.getMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ['openai', 'gemini'],
    ['gemini', 'openai'],
    ['gemini', 'fake'],
  ])('rejects configured %s when resolved metadata reports %s', (configured, resolved) => {
    validator.getMetadata.mockReturnValue({
      provider: resolved,
      model: 'test-model',
      promptVersion: 'semantic-cobol-java-v1',
    });
    const guard = new AiValidationRuntimeGuard(
      configuration(true, configured),
      validator as unknown as AiValidatorPort,
      bmsValidator as unknown as AiValidatorPort,
    );

    expect(() => guard.assertAvailable()).toThrow(
      'A supported AI validation provider is not configured',
    );
  });

  it('rejects unapproved provider privacy tier fail-closed', () => {
    const guard = new AiValidationRuntimeGuard(
      configuration(true, 'openai', false),
      validator as unknown as AiValidatorPort,
      bmsValidator as unknown as AiValidatorPort,
    );
    expect(() => guard.assertAvailable()).toThrow(
      'External AI provider privacy tier is not approved',
    );
  });

  it.each(['openai', 'gemini'])('allows matching real provider metadata for %s', (provider) => {
    const metadata = { provider, model: 'test-model', promptVersion: 'semantic-cobol-java-v1' };
    validator.getMetadata.mockReturnValue(metadata);
    const guard = new AiValidationRuntimeGuard(
      configuration(true, provider),
      validator as unknown as AiValidatorPort,
      bmsValidator as unknown as AiValidatorPort,
    );
    expect(guard.assertAvailable()).toEqual(metadata);
  });
});

function configuration(
  enabled: boolean,
  provider: string,
  privacyApproved = true,
): ConfigService {
  const values: Record<string, unknown> = {
    AI_VALIDATION_ENABLED: enabled,
    AI_PROVIDER: provider,
    AI_PROVIDER_PRIVACY_APPROVED: privacyApproved,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}
