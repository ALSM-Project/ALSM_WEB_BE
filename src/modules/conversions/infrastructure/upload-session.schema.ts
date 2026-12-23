import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { ConversionType } from '../../projects/domain/project.types';

export type UploadSessionStatus =
  'INITIATED' | 'UPLOADING' | 'PROCESSING' | 'FINALIZED' | 'PARTIAL_FAILED' | 'CANCELLED';

export type UploadSessionFileStatus =
  | 'QUEUED'
  | 'UPLOADED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'UPLOAD_FAILED'
  | 'PARSE_FAILED'
  | 'CANCELLED';

export interface UploadSessionManifestEntry {
  clientFileId: string;
  fileName: string;
  relativePath?: string;
  sizeBytes: number;
  status: UploadSessionFileStatus;
  batchId?: string;
  screenId?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface UploadSessionBatchEntry {
  batchId: string;
  idempotencyKey: string;
  status: 'COMPLETED' | 'FAILED';
  inputReference?: string;
  /** Original multipart names, which may include ZIP archives. */
  uploadedFileNames?: string[];
  fileNames: string[];
  receivedAt: Date;
  responseSnapshot?: unknown;
}

export type UploadSessionDocument = HydratedDocument<UploadSession>;

@Schema({ collection: 'upload_sessions', timestamps: true })
export class UploadSession {
  @Prop({ required: true, unique: true, index: true })
  sessionId!: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, required: true, index: true })
  organizationId!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, required: true, index: true })
  projectId!: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, required: true })
  createdBy!: Types.ObjectId;

  @Prop({ enum: ConversionType, required: true })
  conversionType!: ConversionType;

  @Prop({
    type: String,
    enum: ['INITIATED', 'UPLOADING', 'PROCESSING', 'FINALIZED', 'PARTIAL_FAILED', 'CANCELLED'],
    default: 'INITIATED',
  })
  status!: UploadSessionStatus;

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  manifest!: UploadSessionManifestEntry[];

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  batches!: UploadSessionBatchEntry[];

  @Prop()
  finalizedAt?: Date;

  @Prop()
  lastError?: string;

  @Prop({ required: true, index: { expireAfterSeconds: 0 } })
  expiresAt!: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const UploadSessionSchema = SchemaFactory.createForClass(UploadSession);
UploadSessionSchema.index({ projectId: 1, sessionId: 1 });
UploadSessionSchema.index({ status: 1, updatedAt: 1 });
