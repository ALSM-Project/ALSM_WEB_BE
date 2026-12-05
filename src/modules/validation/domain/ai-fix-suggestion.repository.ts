import {
  AiFixSuggestionRecord,
  AiFixSuggestionStatus,
  SuggestionBuildReport,
  SuggestionValidationReport,
} from './ai-fix-suggestion.types';

export type CreateAiFixSuggestionInput = Omit<
  AiFixSuggestionRecord,
  'id' | 'createdAt' | 'updatedAt'
>;

export interface AiFixSuggestionRepository {
  create(input: CreateAiFixSuggestionInput): Promise<AiFixSuggestionRecord>;
  findById(
    id: string,
    projectId: string,
    organizationId: string,
  ): Promise<AiFixSuggestionRecord | null>;
  listByFinding(
    findingId: string,
    validationRunId: string,
    projectId: string,
    organizationId: string,
  ): Promise<AiFixSuggestionRecord[]>;
  updateValidationOutcome(input: {
    id: string;
    projectId: string;
    organizationId: string;
    status: 'VALIDATED' | 'VALIDATION_FAILED' | 'STALE';
    validationReport?: SuggestionValidationReport;
    buildReport?: SuggestionBuildReport;
  }): Promise<AiFixSuggestionRecord | null>;
  markApplied(input: {
    id: string;
    projectId: string;
    organizationId: string;
    appliedBy: string;
    appliedAt: Date;
    previousResultReference: string;
    appliedResultReference: string;
  }): Promise<AiFixSuggestionRecord | null>;
  markRejected(input: {
    id: string;
    projectId: string;
    organizationId: string;
    reviewedBy: string;
    reviewedAt: Date;
  }): Promise<AiFixSuggestionRecord | null>;
  markStatus(
    id: string,
    projectId: string,
    organizationId: string,
    status: AiFixSuggestionStatus,
  ): Promise<AiFixSuggestionRecord | null>;
  deleteExpired?(now?: Date): Promise<number>;
}

export const AI_FIX_SUGGESTION_REPOSITORY = Symbol('AI_FIX_SUGGESTION_REPOSITORY');
