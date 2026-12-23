import { ValidationRunRecord } from './validation-run.types';
import { ValidationExecutionMetadata } from './validation-execution-metadata';

export type CreateValidationRunInput = Omit<ValidationRunRecord, 'id' | 'createdAt' | 'updatedAt'>;

export interface CreateOrGetActiveValidationRunResult {
  run: ValidationRunRecord;
  created: boolean;
}

export interface CompleteValidationRunInput {
  findingCount: number;
  redactionCount: number;
  selectedFileCount: number;
  inputCharacterCount: number;
  truncatedFileCount?: number;
  coverageRatio?: number;
  analyzedRangesCount?: number;
  skippedRangesCount?: number;
}

export interface PersistValidationResultsInput
  extends CompleteValidationRunInput, ValidationExecutionMetadata {
  resultsPersistedAt: Date;
  contentHash?: string;
  reusedFromRunId?: string;
}

export interface ReusableRunMatch {
  provider: string;
  model: string;
  promptVersion: string;
}

export interface FailValidationRunInput {
  failureCode: string;
  failureMessage: string;
  redactionCount?: number;
  selectedFileCount?: number;
  inputCharacterCount?: number;
}

export interface ValidationRunRepository {
  create(input: CreateValidationRunInput): Promise<ValidationRunRecord>;
  createOrGetActiveAiRun(
    input: CreateValidationRunInput,
  ): Promise<CreateOrGetActiveValidationRunResult>;
  findById(
    id: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord | null>;
  listByConversionJob(
    conversionJobId: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord[]>;
  listByProject(
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord[]>;
  markProcessing(
    id: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord | null>;
  markQueuedBeforeProviderExecution(
    id: string, projectId: string, organizationId: string,
    reason?: ValidationRunRecord['waitReason'], eligibleAt?: Date,
  ): Promise<void>;
  confirmDispatch?(run: ValidationRunRecord): Promise<void>;
  leaseDispatchCheck?(): Promise<{
    run: ValidationRunRecord; providerStarted: boolean; failures: number; confirmed?: Date;
  } | null>;
  scheduleDispatchCheck?(run: ValidationRunRecord, failed: boolean): Promise<void>;
  /** Claim the entire adapter execution once; never replay an uncertain provider outcome. */
  claimProviderExecution(id: string, projectId: string, organizationId: string, claimId?: string): Promise<boolean>;
  releaseUnsentProviderExecution?(id: string, projectId: string, organizationId: string, claimId: string): Promise<boolean>;
  /** Latest clean AI_COMPLETED run of the organization that analysed exactly this content. */
  findReusableByContentHash?(
    organizationId: string,
    contentHash: string,
    match: ReusableRunMatch,
  ): Promise<ValidationRunRecord | null>;
  markResultsPersisted(
    id: string,
    projectId: string,
    organizationId: string,
    input: PersistValidationResultsInput,
  ): Promise<boolean>;
  markCompleted(
    id: string,
    projectId: string,
    organizationId: string,
    input: CompleteValidationRunInput,
  ): Promise<boolean>;
  markFailed(
    id: string,
    projectId: string,
    organizationId: string,
    input: FailValidationRunInput,
  ): Promise<void>;
}

export const VALIDATION_RUN_REPOSITORY = Symbol('VALIDATION_RUN_REPOSITORY');
