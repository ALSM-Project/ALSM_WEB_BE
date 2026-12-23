import { ValidationExecutionMetadata } from './validation-execution-metadata';

export enum ValidationRunStatus {
  QUEUED = 'QUEUED',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

export interface ValidationRunRecord extends ValidationExecutionMetadata {
  id: string;
  organizationId: string;
  projectId: string;
  conversionJobId: string;
  screenId?: string;
  targetFilePath?: string;
  requestedBy?: string;
  artifactFingerprint?: string;
  waitReason?: 'AI_QUOTA' | 'TENANT_CAPACITY';
  eligibleAt?: Date;
  stale?: boolean;
  status: ValidationRunStatus;
  ruleValidationEnabled: boolean;
  aiValidationEnabled: boolean;
  findingCount: number;
  provider?: string;
  model?: string;
  promptVersion?: string;
  /** sha256 of the exact content sent to the AI (files + provider + model + prompt version). */
  contentHash?: string;
  /** Set when this run's findings were copied from an earlier run with the same contentHash. */
  reusedFromRunId?: string;
  redactionCount?: number;
  selectedFileCount?: number;
  inputCharacterCount?: number;
  truncatedFileCount?: number;
  coverageRatio?: number;
  analyzedRangesCount?: number;
  skippedRangesCount?: number;
  expectedFindingCount?: number;
  resultsPersistedAt?: Date;
  failureCode?: string;
  failureMessage?: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
