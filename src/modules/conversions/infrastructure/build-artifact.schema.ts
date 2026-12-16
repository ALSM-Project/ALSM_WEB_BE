import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type BuildArtifactDocument = HydratedDocument<BuildArtifact>;

export type ArtifactType = 'JAVA_JAR' | 'REACT_DIST';

export type BuildArtifactStatus = 'QUEUED' | 'BUILDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

@Schema({ collection: 'build_artifacts', timestamps: true })
export class BuildArtifact {
  @Prop({ required: true, unique: true, index: true })
  artifactId!: string;

  @Prop({ required: true, index: true })
  organizationId!: string;

  @Prop({ required: true, index: true })
  projectId!: string;

  @Prop({ required: true })
  requestedBy!: string;

  @Prop({ required: true, enum: ['JAVA_JAR', 'REACT_DIST'] })
  artifactType!: ArtifactType;

  @Prop({ required: true, index: true })
  fingerprint!: string;

  @Prop({
    required: true,
    enum: ['QUEUED', 'BUILDING', 'COMPLETED', 'FAILED', 'CANCELLED'],
    default: 'QUEUED',
    index: true,
  })
  status!: BuildArtifactStatus;

  @Prop({ required: true })
  sourceSnapshotHash!: string;

  @Prop({ type: [String], default: [] })
  conversionResultRefs!: string[];

  @Prop({ required: true })
  frameworkTarget!: string;

  @Prop({ required: true })
  buildProfile!: string;

  @Prop({ required: true })
  toolchainVersion!: string;

  @Prop({ required: true })
  templateVersion!: string;

  @Prop({ type: Object, default: {} })
  publicBuildConfig!: Record<string, string>;

  @Prop()
  storageKey?: string;

  @Prop()
  checksumSha256?: string;

  @Prop()
  sizeBytes?: number;

  @Prop()
  buildLogs?: string;

  @Prop()
  exitCode?: number;

  @Prop()
  durationMs?: number;

  @Prop()
  failureReason?: string;

  @Prop({ type: [String], default: [] })
  referencedByBundleIds!: string[];

  @Prop()
  lastAccessedAt?: Date;

  @Prop({ required: true })
  expiresAt!: Date;

  @Prop()
  completedAt?: Date;

  createdAt!: Date;
  updatedAt!: Date;
}

export const BuildArtifactSchema = SchemaFactory.createForClass(BuildArtifact);
BuildArtifactSchema.index({ organizationId: 1, projectId: 1, fingerprint: 1 });
BuildArtifactSchema.index({ organizationId: 1, projectId: 1, createdAt: -1 });
BuildArtifactSchema.index({ status: 1, updatedAt: 1 });
