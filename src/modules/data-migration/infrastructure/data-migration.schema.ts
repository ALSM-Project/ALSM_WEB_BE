import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongoSchema, Types } from 'mongoose';
import {
  DataMigrationDatasetStatus,
  DuplicatePolicy,
  RecordFormatMode,
} from '../domain/data-migration.types';

@Schema({ collection: 'data_migration_datasets', timestamps: true })
export class DataMigrationDatasetDocument extends Document {
  @Prop({ type: MongoSchema.Types.ObjectId, required: true, index: true })
  organizationId!: Types.ObjectId;

  @Prop({ type: MongoSchema.Types.ObjectId, required: true, index: true })
  projectId!: Types.ObjectId;

  @Prop({ required: true })
  fileName!: string;

  @Prop()
  originalRelativePath?: string;

  @Prop({ required: true })
  extension!: string;

  @Prop({ required: true })
  storageRelativePath!: string;

  @Prop({ required: true })
  sizeBytes!: number;

  @Prop({ required: true })
  sha256!: string;

  @Prop({
    required: true,
    enum: Object.values(DataMigrationDatasetStatus),
    default: DataMigrationDatasetStatus.UPLOADED,
  })
  status!: DataMigrationDatasetStatus;

  @Prop({ required: true, default: 'AUTO' })
  detectedFormat!: RecordFormatMode;

  @Prop()
  detectedLineLength?: number;

  @Prop({ required: true, default: 0 })
  estimatedRecordCount!: number;

  @Prop({ type: MongoSchema.Types.Mixed })
  mapping?: Record<string, unknown>;

  @Prop({ type: MongoSchema.Types.Mixed })
  validation?: Record<string, unknown>;

  @Prop({ type: MongoSchema.Types.Mixed })
  transformArtifact?: Record<string, unknown>;

  @Prop()
  errorCode?: string;

  @Prop()
  errorMessage?: string;

  @Prop({ required: true })
  uploadedBy!: string;

  @Prop()
  skippedByUserId?: string;

  @Prop()
  skippedAt?: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const DataMigrationDatasetSchema = SchemaFactory.createForClass(DataMigrationDatasetDocument);
DataMigrationDatasetSchema.index({ organizationId: 1, projectId: 1, fileName: 1 });
DataMigrationDatasetSchema.index({ projectId: 1, status: 1 });

@Schema({ collection: 'data_migration_jobs', timestamps: true })
export class DataMigrationJobDocument extends Document {
  @Prop({ type: MongoSchema.Types.ObjectId, required: true, index: true })
  organizationId!: Types.ObjectId;

  @Prop({ type: MongoSchema.Types.ObjectId, required: true, index: true })
  projectId!: Types.ObjectId;

  @Prop({ type: [String], default: [] })
  datasetIds!: string[];

  @Prop({ required: true, default: 'QUEUED', index: true })
  status!: string;

  @Prop({ required: true, default: 0 })
  executionGeneration!: number;

  @Prop({ required: true, default: 0 })
  attemptCount!: number;

  @Prop({ required: true, default: 3 })
  maxAttempts!: number;

  @Prop({ required: true, default: 0 })
  progressPct!: number;

  @Prop({ required: true, default: 0 })
  sourceRecordCount!: number;

  @Prop({ required: true, default: 0 })
  preparedRecordCount!: number;

  @Prop({ required: true, default: 0 })
  rejectedRecordCount!: number;

  @Prop({ required: true, default: 'REJECT_ON_CONFLICT' })
  duplicatePolicy!: DuplicatePolicy;

  @Prop()
  duplicatePolicyOverride?: DuplicatePolicy;

  @Prop()
  manifestRelativePath?: string;

  @Prop()
  errorCode?: string;

  @Prop()
  errorMessage?: string;

  @Prop({ required: true })
  triggeredBy!: string;

  @Prop()
  workerToken?: string;

  @Prop()
  leaseExpiresAt?: Date;

  @Prop()
  startedAt?: Date;

  @Prop()
  completedAt?: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const DataMigrationJobSchema = SchemaFactory.createForClass(DataMigrationJobDocument);
DataMigrationJobSchema.index({ organizationId: 1, projectId: 1, createdAt: -1 });

@Schema({ collection: 'data_migration_project_states', timestamps: true })
export class DataMigrationProjectStateDocument extends Document {
  @Prop({ type: MongoSchema.Types.ObjectId, required: true })
  organizationId!: Types.ObjectId;

  @Prop({ type: MongoSchema.Types.ObjectId, required: true, unique: true })
  projectId!: Types.ObjectId;

  @Prop({ default: false })
  skipped!: boolean;

  @Prop()
  skippedByUserId?: string;

  @Prop()
  skippedAt?: Date;

  @Prop()
  manifestRelativePath?: string;

  @Prop({ type: MongoSchema.Types.Mixed })
  lastReconciliationReport?: Record<string, unknown>;
}

export const DataMigrationProjectStateSchema = SchemaFactory.createForClass(
  DataMigrationProjectStateDocument,
);
DataMigrationProjectStateSchema.index({ organizationId: 1, projectId: 1 }, { unique: true });
