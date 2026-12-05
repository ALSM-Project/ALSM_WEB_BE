import {
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AI_VALIDATOR,
  BMS_AI_VALIDATOR,
  AiValidatorMetadata,
  AiValidatorPort,
} from '../domain/ai-validator.port';
import {
  AiGatewayOperation,
  OrganizationPolicySubject,
  evaluateOrganizationAiPolicy,
} from '../domain/ai-security-policy.types';
import { ConversionType } from '../../projects/domain/project.types';

export interface RuntimeGuardOptions {
  operation?: AiGatewayOperation;
  organization?: OrganizationPolicySubject | null;
  requireOrganizationPolicy?: boolean;
}

@Injectable()
export class AiValidationRuntimeGuard {
  constructor(
    private readonly config: ConfigService,
    @Inject(AI_VALIDATOR) private readonly validator: AiValidatorPort,
    @Inject(BMS_AI_VALIDATOR) private readonly bmsValidator: AiValidatorPort,
  ) {}

  assertAvailable(
    conversionType = ConversionType.COBOL_TO_JAVA,
    options?: RuntimeGuardOptions,
  ): AiValidatorMetadata {
    if (this.config.get<boolean>('AI_VALIDATION_ENABLED') !== true) {
      throw new ServiceUnavailableException({
        code: 'VALIDATION_AI_DISABLED',
        message: 'AI validation is disabled',
      });
    }

    const provider = this.config.get<string>('AI_PROVIDER');
    if (provider !== 'openai' && provider !== 'gemini') {
      throw new ServiceUnavailableException({
        code: 'VALIDATION_AI_PROVIDER_UNSUPPORTED',
        message: 'A supported AI validation provider is not configured',
      });
    }

    if (this.config.get<boolean>('AI_PROVIDER_PRIVACY_APPROVED') !== true) {
      throw new ServiceUnavailableException({
        code: 'VALIDATION_AI_PROVIDER_UNAPPROVED',
        message:
          'External AI provider privacy tier is not approved; deterministic validation only',
      });
    }

    const operation: AiGatewayOperation =
      options?.operation ??
      (conversionType === ConversionType.BMS_DSPF_TO_FRONTEND ||
      conversionType === ConversionType.BMS_DSPF_TO_REACT
        ? 'BMS_VALIDATION'
        : 'COBOL_VALIDATION');

    if (options?.requireOrganizationPolicy || options?.organization !== undefined) {
      const policy = evaluateOrganizationAiPolicy(options.organization, operation);
      if (!policy.allowed) {
        throw new ForbiddenException({
          code: policy.reasonCode ?? 'VALIDATION_ORG_AI_DISABLED',
          message: policy.message ?? 'Organization AI policy blocks external AI processing',
        });
      }
    }

    const metadata = (
      conversionType === ConversionType.BMS_DSPF_TO_FRONTEND ||
      conversionType === ConversionType.BMS_DSPF_TO_REACT
        ? this.bmsValidator
        : this.validator
    ).getMetadata();
    if (metadata.provider !== provider) {
      throw new ServiceUnavailableException({
        code: 'VALIDATION_AI_PROVIDER_UNSUPPORTED',
        message: 'A supported AI validation provider is not configured',
      });
    }
    return metadata;
  }
}
