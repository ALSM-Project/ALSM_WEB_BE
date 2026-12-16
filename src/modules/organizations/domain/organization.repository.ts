import { OrganizationRole, OrganizationType } from './organization.types';
export type OrganizationAiProcessingPolicy = 'RULE_BASED_ONLY' | 'EXTERNAL_AI_ALLOWED';
export interface OrganizationAiConsent {
  policy: OrganizationAiProcessingPolicy;
  validation: boolean;
  suggestedFix: boolean;
  updatedAt: Date;
  updatedBy: string;
}

export interface OrganizationRecord {
  id: string;
  name: string;
  type: OrganizationType;
  serviceMode?: 'ALSM_MANAGED' | 'CUSTOMER_SELF_SERVICE';
  status?: 'ACTIVE' | 'SUSPENDED' | 'TRIAL';
  activeContractNumber?: string;
  aiPrivacyPolicy?: OrganizationAiProcessingPolicy;
  aiConsent?: OrganizationAiConsent;
  aiPolicyUpdatedAt?: Date;
  aiPolicyUpdatedBy?: string;
  limits?: {
    maxScreens?: number;
    maxPrograms?: number;
    maxStorageGb?: number;
    maxProjects?: number;
    maxConversionsPerMonth?: number;
    aiValidationEnabled?: boolean;
    aiSuggestedFixEnabled?: boolean;
    trialScreens?: number;
    trialPrograms?: number;
    trialStorageGb?: number;
  };
  members: { userId: string; role: OrganizationRole }[];
  createdAt: Date;
  updatedAt: Date;
}
export interface OrganizationRepository {
  create(input: Pick<OrganizationRecord, 'name' | 'type' | 'members'>): Promise<OrganizationRecord>;
  findForMember(organizationId: string, userId: string): Promise<OrganizationRecord | null>;
  /** The organization itself, whoever is asking; callers must have their own reason to read it. */
  findById(organizationId: string): Promise<OrganizationRecord | null>;
  findFirstForMember(userId: string): Promise<OrganizationRecord | null>;
  findAll?(): Promise<OrganizationRecord[]>;
  addMember(
    organizationId: string,
    member: { userId: string; role: OrganizationRole },
  ): Promise<void>;
  updateAiPrivacyPolicy?(
    organizationId: string,
    input: {
      aiPrivacyPolicy: OrganizationAiProcessingPolicy;
      aiValidationEnabled: boolean;
      aiSuggestedFixEnabled: boolean;
      updatedBy: string;
      updatedAt: Date;
    },
  ): Promise<OrganizationRecord | null>;
}
export const ORGANIZATION_REPOSITORY = Symbol('ORGANIZATION_REPOSITORY');
