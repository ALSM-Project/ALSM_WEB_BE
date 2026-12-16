export type AiFixSuggestionStatus =
  | 'PENDING_REVIEW'
  | 'VALIDATED'
  | 'VALIDATION_FAILED'
  | 'APPROVED_APPLIED'
  | 'REJECTED'
  | 'STALE';

export interface SuggestionValidationReport {
  passed: boolean;
  issueCount: number;
  diagnostics: string[];
  checkedAt: Date;
}

export interface SuggestionBuildReport {
  passed: boolean;
  compiler: string;
  diagnostics: string[];
  checkedAt: Date;
}

export interface AiFixSuggestionRecord {
  id: string;
  organizationId: string;
  projectId: string;
  conversionJobId: string;
  validationRunId: string;
  findingId: string;
  targetFilePath: string;
  artifactSha256: string;
  originalContent: string;
  proposedContent: string;
  originalSnippet: string;
  proposedSnippet: string;
  explanation: string;
  patchSummary: string;
  provider: string;
  model: string;
  redactionCount: number;
  minimizedSourceChars: number;
  minimizedTargetChars: number;
  originalTargetChars: number;
  status: AiFixSuggestionStatus;
  validationReport?: SuggestionValidationReport;
  buildReport?: SuggestionBuildReport;
  previousResultReference?: string;
  appliedResultReference?: string;
  createdBy: string;
  reviewedBy?: string;
  reviewedAt?: Date;
  appliedBy?: string;
  appliedAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
