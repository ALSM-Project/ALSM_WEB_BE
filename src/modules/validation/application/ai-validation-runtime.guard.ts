import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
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
import { AiOutboundAccountingService, approvedAiProfile } from '../infrastructure/ai-outbound-accounting.service';
import { isAiDevAccessRelaxed } from '../domain/ai-dev-access';

export interface RuntimeGuardOptions {
  operation?: AiGatewayOperation;
  organization?: OrganizationPolicySubject | null;
  requireOrganizationPolicy?: boolean;
}

@Injectable()
export class AiValidationRuntimeGuard {
  private readonly logger = new Logger(AiValidationRuntimeGuard.name);

  constructor(
    private readonly config: ConfigService,
    @Inject(AI_VALIDATOR) private readonly validator: AiValidatorPort,
    @Inject(BMS_AI_VALIDATOR) private readonly bmsValidator: AiValidatorPort,
    @Optional() private readonly outbound?: AiOutboundAccountingService,
  ) {}

  assertAvailable(
    conversionType = ConversionType.COBOL_TO_JAVA,
    options?: RuntimeGuardOptions,
  ): AiValidatorMetadata {
    const configEnabled = this.config?.get<boolean | string>('AI_VALIDATION_ENABLED');
    const rawEnabled = configEnabled ?? process.env.AI_VALIDATION_ENABLED;
    if (rawEnabled !== true && String(rawEnabled).trim().toLowerCase() !== 'true') {
      this.logger.warn(
        `AI validation blocked as disabled: config=${String(configEnabled)} (${typeof configEnabled}), env=${String(process.env.AI_VALIDATION_ENABLED)}`,
      );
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

    const rawPrivacy = this.config.get<boolean | string>('AI_PROVIDER_PRIVACY_APPROVED');
    if (rawPrivacy !== true && rawPrivacy !== 'true') {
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

    const relaxed = isAiDevAccessRelaxed((key) => this.config.get(key));
    if (!relaxed && (options?.requireOrganizationPolicy || options?.organization !== undefined)) {
      const policy = evaluateOrganizationAiPolicy(options.organization, operation);
      if (!policy.allowed) {
        throw new ForbiddenException({
          code: policy.reasonCode ?? 'VALIDATION_ORG_AI_DISABLED',
          message: policy.message ?? 'Organization AI policy blocks external AI processing',
        });
      }
      // Application wiring requires customer consent in addition to the
      // independently administered platform entitlement.
      if (this.outbound && ['TRIAL', 'SUSPENDED'].includes(options.organization?.status ?? '')) {
        throw new ForbiddenException({
          code: options.organization?.status === 'TRIAL' ? 'AI_ORGANIZATION_TRIAL' : 'AI_ORGANIZATION_SUSPENDED',
          message: 'AI validation requires an active organization',
        });
      }
      if (this.outbound && (options.organization?.aiConsent?.policy !== 'EXTERNAL_AI_ALLOWED' ||
          options.organization.aiConsent.validation !== true ||
          (operation === 'AI_SUGGESTED_FIX' && options.organization.aiConsent.suggestedFix !== true))) {
        throw new ForbiddenException({
          code: 'AI_ORGANIZATION_CONSENT_REQUIRED',
          message: 'The organization has not authorized external AI for this operation',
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
    if (this.outbound) approvedAiProfile(this.config, metadata.provider, metadata.model);
    return metadata;
  }
}
