export enum DataMigrationDatasetStatus {
  UPLOADED = 'UPLOADED',
  PENDING_MAPPING = 'PENDING_MAPPING',
  MAPPED = 'MAPPED',
  VALIDATING = 'VALIDATING',
  VALIDATED = 'VALIDATED',
  QUEUED = 'QUEUED',
  PROCESSING = 'PROCESSING',
  DATA_PREPARED = 'DATA_PREPARED',
  COMPLETED_WITH_REJECTIONS = 'COMPLETED_WITH_REJECTIONS',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

export enum DataMigrationJobStatus {
  QUEUED = 'QUEUED',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  COMPLETED_WITH_REJECTIONS = 'COMPLETED_WITH_REJECTIONS',
  FAILED = 'FAILED',
  DEAD = 'DEAD',
  CANCELLED = 'CANCELLED',
}

export type DuplicatePolicy = 'REJECT_ON_CONFLICT' | 'SKIP_DUPLICATES' | 'UPSERT';
export type RecordFormatMode = 'AUTO' | 'FIXED_WIDTH_LINE' | 'FIXED_WIDTH_CONTINUOUS' | 'CSV';
export type MappingConfidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNMAPPED';

export interface CobolFieldLayout {
  name: string;
  normalizedColumnHint: string;
  level: number;
  pic: string;
  usage: 'DISPLAY' | 'COMP' | 'COMP-3' | 'BINARY' | 'PACKED-DECIMAL' | 'OTHER';
  byteOffset: number;
  byteLength: number;
  signed: boolean;
  signSeparate: boolean;
  signPosition?: 'LEADING' | 'TRAILING';
  decimalScale: number;
  numeric: boolean;
  isFiller: boolean;
  sensitive: boolean;
  unsupportedReason?: string;
}

export interface CopybookLayout {
  id: string;
  name: string;
  sourceFile: string;
  recordName: string;
  recordLength: number;
  minMeaningfulLength: number;
  ddHints: string[];
  recordKeyFields?: string[];
  fields: CobolFieldLayout[];
  unsupportedFeatures: string[];
  fingerprint: string;
}

export interface TargetColumnSchema {
  name: string;
  sqlType: string;
  nullable: boolean;
  defaultExpr?: string;
  isPrimaryKey: boolean;
  maxLength?: number;
  precision?: number;
  scale?: number;
}

export interface TargetTableSchema {
  tableName: string;
  ddNames: string[];
  cobolCopybookHint: string;
  primaryKeyColumns: string[];
  columns: TargetColumnSchema[];
  dependencies: string[];
  fingerprint: string;
}

export interface FieldMappingRule {
  sourceFieldName: string;
  sourceByteOffset?: number;
  sourceByteLength?: number;
  sourcePic?: string;
  targetColumnName: string;
  targetSqlType: string;
  transform: 'STRING_TRIM' | 'STRING_RAW' | 'DECIMAL' | 'INTEGER' | 'DATE_ISO' | 'TIMESTAMP' | 'CONSTANT_DEFAULT';
  trimPadding: boolean;
  sensitive: boolean;
  nullable: boolean;
}

export interface DatasetMappingConfig {
  copybookId: string;
  copybookName: string;
  copybookFingerprint: string;
  targetTableName: string;
  targetSchemaFingerprint: string;
  confidence: MappingConfidence;
  stale: boolean;
  staleReason?: string;
  formatMode: RecordFormatMode;
  allowTrimmedTrailingFiller: boolean;
  duplicatePolicy: DuplicatePolicy;
  fieldMappings: FieldMappingRule[];
  confirmedByUserId?: string;
  confirmedAt?: Date;
}

export interface ValidationIssue {
  rowNumber: number;
  fieldName?: string;
  targetColumn?: string;
  code: string;
  message: string;
  maskedValue?: string;
  constraint?: string;
}

export interface ValidationSummary {
  validatedAt: Date;
  totalRecords: number;
  validRecords: number;
  invalidRecords: number;
  duplicateKeyCount: number;
  truncationRiskCount: number;
  encodingStatus: 'UTF8_ASCII_OK' | 'UNSUPPORTED_BINARY_OR_EBCDIC' | 'MIXED_CONTROL_BYTES';
  passed: boolean;
  issues: ValidationIssue[];
  truncatedIssueCount: number;
}

export interface MaskedPreviewRow {
  rowNumber: number;
  rawMaskedSnippet: string;
  parsedColumns: Record<string, string | null>;
  issues: string[];
}

export interface DatasetTransformArtifactSummary {
  preparedCsvRelativePath: string;
  rejectedCsvRelativePath?: string;
  reportRelativePath: string;
  sourceRowNumbersRelativePath?: string;
  sha256: string;
  preparedBytes: number;
  sourceRecords: number;
  preparedRecords: number;
  rejectedRecords: number;
  skippedDuplicateRecords: number;
  conflictMode: DuplicatePolicy;
  transformedAt: Date;
  rejectionSamples?: Array<ValidationIssue & { suggestedResolution: string }>;
}

export interface DataMigrationDatasetRecord {
  id: string;
  organizationId: string;
  projectId: string;
  fileName: string;
  originalRelativePath?: string;
  extension: string;
  storageRelativePath: string;
  sizeBytes: number;
  sha256: string;
  status: DataMigrationDatasetStatus;
  detectedFormat: RecordFormatMode;
  detectedLineLength?: number;
  estimatedRecordCount: number;
  mapping?: DatasetMappingConfig;
  validation?: ValidationSummary;
  transformArtifact?: DatasetTransformArtifactSummary;
  errorCode?: string;
  errorMessage?: string;
  uploadedBy: string;
  skippedByUserId?: string;
  skippedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface DataMigrationJobRecord {
  id: string;
  organizationId: string;
  projectId: string;
  datasetIds: string[];
  status: DataMigrationJobStatus;
  executionGeneration: number;
  attemptCount: number;
  maxAttempts: number;
  progressPct: number;
  sourceRecordCount: number;
  preparedRecordCount: number;
  rejectedRecordCount: number;
  duplicatePolicy: DuplicatePolicy;
  duplicatePolicyOverride?: DuplicatePolicy;
  manifestRelativePath?: string;
  errorCode?: string;
  errorMessage?: string;
  triggeredBy: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ImportManifestTableEntry {
  tableName: string;
  datasetId: string;
  sourceFileName: string;
  csvRelativePath: string;
  sha256: string;
  primaryKeyColumns: string[];
  columns: string[];
  sourceRecords: number;
  preparedRecords: number;
  rejectedRecords: number;
  conflictMode: DuplicatePolicy;
}

export interface ImportManifest {
  version: string;
  projectId: string;
  projectName: string;
  generatedAt: string;
  importOrder: string[];
  tables: ImportManifestTableEntry[];
}

export interface ReconciliationTableResult {
  tableName: string;
  expectedPreparedRows: number;
  actualPostgresRows: number;
  rejectedRows: number;
  primaryKeyMin?: string | null;
  primaryKeyMax?: string | null;
  numericTotals?: Record<string, { csvSum: string; postgresSum: string; matched: boolean }>;
  status: 'MATCHED' | 'MISMATCH' | 'MISSING_TABLE' | 'ERROR';
  notes?: string;
}

export interface ReconciliationReport {
  projectId: string;
  reconciledAt: string;
  overallStatus: 'PASSED' | 'FAILED';
  tables: ReconciliationTableResult[];
}

export interface DataMigrationDatasetRepository {
  create(
    input: Omit<DataMigrationDatasetRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<DataMigrationDatasetRecord>;
  findById(id: string, organizationId: string): Promise<DataMigrationDatasetRecord | null>;
  listByProject(projectId: string, organizationId: string): Promise<DataMigrationDatasetRecord[]>;
  updateById(
    id: string,
    organizationId: string,
    patch: Partial<Omit<DataMigrationDatasetRecord, 'id' | 'organizationId' | 'projectId' | 'createdAt'>>,
  ): Promise<DataMigrationDatasetRecord | null>;
  deleteById(id: string, organizationId: string): Promise<boolean>;
}

export interface DataMigrationJobRepository {
  create(
    input: Omit<DataMigrationJobRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<DataMigrationJobRecord>;
  findById(id: string, organizationId: string): Promise<DataMigrationJobRecord | null>;
  findByIdAnyOrganization(id: string): Promise<DataMigrationJobRecord | null>;
  listByProject(projectId: string, organizationId: string): Promise<DataMigrationJobRecord[]>;
  queryOperationalJobs(query: {
    organizationIds?: string[];
    projectIds?: string[];
    status?: DataMigrationJobStatus;
    limit?: number;
  }): Promise<DataMigrationJobRecord[]>;
  markProcessing(
    id: string,
    workerToken: string,
    leaseExpiresAt: Date,
    executionGeneration?: number,
  ): Promise<DataMigrationJobRecord | null>;
  updateProgress(
    id: string,
    workerToken: string,
    progressPct: number,
  ): Promise<void>;
  markCompleted(
    id: string,
    workerToken: string,
    result: {
      status: DataMigrationJobStatus.COMPLETED | DataMigrationJobStatus.COMPLETED_WITH_REJECTIONS;
      sourceRecordCount: number;
      preparedRecordCount: number;
      rejectedRecordCount: number;
      manifestRelativePath: string;
    },
  ): Promise<DataMigrationJobRecord | null>;
  markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    workerToken?: string,
    executionGeneration?: number,
  ): Promise<DataMigrationJobRecord | null>;
  cancel(id: string, organizationId: string): Promise<DataMigrationJobRecord | null>;
}

export interface DataMigrationQueueHealth {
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

export interface DataMigrationQueuePort {
  enqueue(jobId: string, executionGeneration?: number): Promise<void>;
  getHealth(): Promise<DataMigrationQueueHealth>;
}

export const DATA_MIGRATION_DATASET_REPOSITORY = Symbol('DATA_MIGRATION_DATASET_REPOSITORY');
export const DATA_MIGRATION_JOB_REPOSITORY = Symbol('DATA_MIGRATION_JOB_REPOSITORY');
export const DATA_MIGRATION_QUEUE = Symbol('DATA_MIGRATION_QUEUE');
