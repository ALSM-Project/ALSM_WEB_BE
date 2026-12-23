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
  /** Stores many jobs with one database call; a bulk conversion of hundreds of programs depends on it. */
  createMany?(
    inputs: Omit<ConversionExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>[],
  ): Promise<ConversionJobRecord[]>;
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
  findManyAnyOrganization?(ids: string[]): Promise<ConversionJobRecord[]>;
  /** Queue deliveries (a batch counts once) of the organization still queued or running. */
  countWaitingDeliveries?(organizationId: string, queuedAfter: Date): Promise<number>;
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
    options?: ConversionEnqueueOptions,
  ): Promise<void>;
  enqueueBatch?(
    id: string,
    priority: ConversionPriority,
    deliveries: ConversionDelivery[],
    options?: ConversionEnqueueOptions,
  ): Promise<void>;
  getHealth?(): Promise<ConversionQueueHealth>;
  /** Running deliveries, then waiting ones in the exact order the queue will serve them. */
  listLiveOrder?(limit: number): Promise<LiveQueueDelivery[]>;
}
export interface LiveQueueDelivery {
  deliveryId: string;
  state: 'RUNNING' | 'WAITING';
  conversionJobIds: string[];
  tier: ConversionPriority | 'UNKNOWN';
  fairnessRank: number;
  queuePriority: number;
  enqueuedAt: string | null;
  startedAt: string | null;
}
export const CONVERSION_QUEUE = Symbol('CONVERSION_QUEUE');
/**
 * fairnessRank: how many deliveries of the same organization are already waiting. Within a
 * priority tier the queue serves rank 0 of every organization before anyone's rank 1, so a
 * large submission cannot hold back other organizations (round-robin between tenants).
 */
export interface ConversionEnqueueOptions {
  fairnessRank?: number;
  /** Only used to label the queue log line. */
  organizationId?: string;
}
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
