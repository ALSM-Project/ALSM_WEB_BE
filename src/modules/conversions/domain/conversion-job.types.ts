import { ConversionType } from '../../projects/domain/project.types';
export enum ConversionJobStatus {
  QUEUED = 'QUEUED',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  DEAD = 'DEAD',
  CANCELLED = 'CANCELLED',
}
export enum ConversionPriority {
  HIGH = 'HIGH',
  NORMAL = 'NORMAL',
  LOW = 'LOW',
}
export interface ConversionJobRecord {
  id: string;
  organizationId: string;
  projectId: string;
  screenId?: string;
  conversionType: ConversionType;
  status: ConversionJobStatus;
  priority: ConversionPriority;
  attemptCount: number;
  maxAttempts: number;
  /** New manual retries get a distinct execution identity; missing legacy values mean zero. */
  executionGeneration?: number;
  inputReference?: string;
  resultReference?: string;
  errorCode?: string;
  errorMessage?: string;
  toolVersion?: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
}
export interface ConversionExecutionRecord extends ConversionJobRecord {
  deliveryBatchId?: string;
  sourceSnapshotReference?: string;
}

export interface ConversionDelivery {
  conversionJobId: string;
  executionGeneration?: number;
}

export const COBOL_BATCH_SOURCE = Symbol('COBOL_BATCH_SOURCE');
export interface CobolBatchSourcePort {
  batchSize(): number | undefined;
  capture(organizationId: string, projectId: string): Promise<string | undefined>;
}
export interface OperationalJobQuery {
  organizationIds?: string[];
  projectIds?: string[];
  status?: ConversionJobStatus;
  conversionType?: ConversionType;
  from?: Date;
  to?: Date;
  search?: string;
  page?: number;
  limit?: number;
}

export interface OperationalStatusCounts {
  total: number;
  queued: number;
  processing: number;
  completed: number;
  failed: number;
  dead: number;
  cancelled: number;
}

export interface ConversionQueueHealth {
  workerEnabled: boolean;
  queueConnected: boolean;
  workerAvailable: boolean;
  workerCount: number;
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  checkedAt: string;
}

export interface ConversionJobRepository {
  create(
    input: Omit<ConversionExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<ConversionJobRecord>;
  findById(id: string, organizationId: string): Promise<ConversionJobRecord | null>;
  findByIdAnyOrganization(id: string): Promise<ConversionJobRecord | null>;
  listByProject(projectId: string, organizationId: string): Promise<ConversionJobRecord[]>;
  listByScreen(
    projectId: string,
    screenId: string,
    organizationId: string,
  ): Promise<ConversionJobRecord[]>;
  findActiveScreens?(
    projectId: string,
    organizationId: string,
    screenIds: string[],
    updatedAfter: Date,
  ): Promise<Set<string>>;
  queryOperationalJobs?(query: OperationalJobQuery): Promise<{
    items: ConversionJobRecord[];
    total: number;
    counts: OperationalStatusCounts;
  }>;
  findLatestCompletedAt?(organizationIds?: string[], projectIds?: string[]): Promise<Date | null>;
  /** FAILED/DEAD -> QUEUED with attempts reset; `priority` also moves it up the queue. */
  retry(
    id: string,
    organizationId: string,
    options?: { priority?: ConversionPriority },
  ): Promise<ConversionJobRecord | null>;
  markProcessing(
    id: string,
    token: string,
    leaseExpiresAt: Date,
    executionGeneration: number,
    deliveryBatchId?: string,
  ): Promise<ConversionExecutionRecord | null>;
  renewProcessingLease(id: string, token: string, leaseExpiresAt: Date): Promise<boolean>;
  releaseProcessingForRetry(id: string, token: string): Promise<boolean>;
  markAbandonedFailed(id: string, executionGeneration: number): Promise<boolean>;
  listDeliveryRecoveryCandidates(
    queuedBefore: Date,
    afterId?: string,
  ): Promise<ConversionExecutionRecord[]>;
  markUndeliveredFailed(
    id: string,
    executionGeneration: number,
    queuedBefore: Date,
  ): Promise<boolean>;
  markCompleted(
    id: string,
    resultReferenceOrOutput: string | { resultReference: string; toolVersion?: string },
    toolVersion?: string,
    processingToken?: string,
  ): Promise<ConversionJobRecord | null>;
  markFailed(
    id: string,
    code: string,
    message: string,
    processingToken?: string,
    executionGeneration?: number,
  ): Promise<boolean>;
  /** Points an already-completed job at a new result location — used when the generated
   * output is amended in place after completion (e.g. a manual method-mapping rename),
   * rather than through a fresh conversion run. */
  updateResultReference(id: string, resultReference: string): Promise<void>;
}
export const CONVERSION_JOB_REPOSITORY = Symbol('CONVERSION_JOB_REPOSITORY');
export interface ConversionQueuePort {
  deliveryState(
    conversionJobId: string,
    executionGeneration: number,
    deliveryBatchId?: string,
  ): Promise<'pending' | 'terminal' | 'missing'>;
  enqueue(
    conversionJobId: string,
    priority: ConversionPriority,
    executionGeneration?: number,
  ): Promise<void>;
  enqueueBatch?(
    id: string,
    priority: ConversionPriority,
    deliveries: ConversionDelivery[],
  ): Promise<void>;
  getHealth?(): Promise<ConversionQueueHealth>;
}
export const CONVERSION_QUEUE = Symbol('CONVERSION_QUEUE');
export interface ConversionEngineInput {
  conversionJobId: string;
  organizationId: string;
  projectId: string;
  screenId?: string;
  inputReference?: string;
  sourceSnapshotReference?: string;
  conversionType: ConversionType;
}
export interface ConversionEngineOutput {
  resultReference: string;
  toolVersion?: string;
}
export interface ConversionEnginePort {
  execute(input: ConversionEngineInput): Promise<ConversionEngineOutput>;
  executeBatch?(
    inputs: ConversionEngineInput[],
  ): Promise<Map<string, ConversionEngineOutput | Error>>;
}
export const CONVERSION_ENGINE = Symbol('CONVERSION_ENGINE');
