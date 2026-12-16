export type AiProcessingPolicy = 'RULE_BASED_ONLY' | 'EXTERNAL_AI_ALLOWED';

export type AiGatewayOperation = 'COBOL_VALIDATION' | 'BMS_VALIDATION' | 'AI_SUGGESTED_FIX';

export interface OrganizationAiPrivacySettings {
  organizationId: string;
  aiProcessingPolicy: AiProcessingPolicy;
  aiValidationEnabled: boolean;
  aiSuggestedFixEnabled: boolean;
  aiPolicyUpdatedAt?: Date;
  aiPolicyUpdatedBy?: string;
}

export interface OrganizationPolicySubject {
  id: string;
  aiConsent?: import('../../organizations/domain/organization.repository').OrganizationAiConsent;
  status?: 'ACTIVE' | 'SUSPENDED' | 'TRIAL';
  aiPrivacyPolicy?: AiProcessingPolicy;
  aiPolicyUpdatedAt?: Date;
  aiPolicyUpdatedBy?: string;
  limits?: {
    aiValidationEnabled?: boolean;
    aiSuggestedFixEnabled?: boolean;
  };
}

export interface EffectiveOrganizationAiPolicy {
  allowed: boolean;
  reasonCode?:
    | 'VALIDATION_ORG_POLICY_UNAVAILABLE'
    | 'VALIDATION_ORG_AI_DISABLED'
    | 'VALIDATION_ORG_SUGGESTED_FIX_DISABLED';
  message?: string;
  aiProcessingPolicy: AiProcessingPolicy;
  aiValidationEnabled: boolean;
  aiSuggestedFixEnabled: boolean;
}

/**
 * Evaluates whether an organization explicitly permits external AI transmission for an operation.
 * Always fails closed when organization records, policy mode, or entitlement flags are missing.
 */
export function evaluateOrganizationAiPolicy(
  organization: OrganizationPolicySubject | null | undefined,
  operation: AiGatewayOperation,
): EffectiveOrganizationAiPolicy {
  if (!organization) {
    return {
      allowed: false,
      reasonCode: 'VALIDATION_ORG_POLICY_UNAVAILABLE',
      message: 'Organization AI processing policy is unavailable; external AI requests are blocked',
      aiProcessingPolicy: 'RULE_BASED_ONLY',
      aiValidationEnabled: false,
      aiSuggestedFixEnabled: false,
    };
  }

  const aiProcessingPolicy: AiProcessingPolicy =
    organization.aiPrivacyPolicy === 'EXTERNAL_AI_ALLOWED'
      ? 'EXTERNAL_AI_ALLOWED'
      : 'RULE_BASED_ONLY';
  const aiValidationEnabled = organization.limits?.aiValidationEnabled === true;
  const aiSuggestedFixEnabled = organization.limits?.aiSuggestedFixEnabled === true;

  if (aiProcessingPolicy !== 'EXTERNAL_AI_ALLOWED' || !aiValidationEnabled) {
    return {
      allowed: false,
      reasonCode: 'VALIDATION_ORG_AI_DISABLED',
      message:
        'External AI processing is disabled by organization policy; deterministic rule-based mode only',
      aiProcessingPolicy,
      aiValidationEnabled,
      aiSuggestedFixEnabled,
    };
  }

  if (operation === 'AI_SUGGESTED_FIX' && !aiSuggestedFixEnabled) {
    return {
      allowed: false,
      reasonCode: 'VALIDATION_ORG_SUGGESTED_FIX_DISABLED',
      message: 'AI Suggested Fix is disabled by organization policy',
      aiProcessingPolicy,
      aiValidationEnabled,
      aiSuggestedFixEnabled,
    };
  }

  return {
    allowed: true,
    aiProcessingPolicy,
    aiValidationEnabled,
    aiSuggestedFixEnabled,
  };
}
