import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema } from 'mongoose';

export type AiRemediationRunDocument = HydratedDocument<AiRemediationRun>;

@Schema({ collection: 'ai_remediation_runs', timestamps: true })
export class AiRemediationRun {
  @Prop({ required: true, unique: true, index: true })
  runId!: string;

  @Prop({ required: true, index: true })
  organizationId!: string;

  @Prop({ required: true, index: true })
  projectId!: string;

  @Prop({ required: true, index: true })
  screenId!: string;

  @Prop({ required: true })
  createdBy!: string;

  @Prop({ required: true, index: true })
  status!: string;

  @Prop()
  diagnosticErrorCode?: string;

  @Prop()
  diagnosticErrorMessage?: string;

  @Prop()
  sourceHash?: string;

  @Prop()
  remediatedFileReference?: string;

  @Prop()
  provider?: string;

  @Prop()
  model?: string;

  @Prop()
  deterministicApplied?: boolean;

  @Prop()
  parserVerified?: boolean;

  @Prop()
  requiresReview?: boolean;

  @Prop({ type: [String], default: undefined })
  semanticWarnings?: string[];

  @Prop()
  summary?: string;

  @Prop({ type: [MongooseSchema.Types.Mixed], default: undefined })
  patches?: Array<{
    search: string;
    replace: string;
    explanation?: string;
    semanticImpact?: string;
  }>;

  @Prop()
  conversionJobId?: string;

  @Prop()
  errorCode?: string;

  @Prop()
  errorMessage?: string;

  @Prop()
  attempts?: number;

  @Prop()
  approvedBy?: string;

  @Prop()
  approvedAt?: Date;

  @Prop({ type: MongooseSchema.Types.Mixed })
  timingsMs?: Record<string, number>;

  createdAt!: Date;
  updatedAt!: Date;
}

export const AiRemediationRunSchema = SchemaFactory.createForClass(AiRemediationRun);
AiRemediationRunSchema.index({ organizationId: 1, projectId: 1, screenId: 1, createdAt: -1 });
AiRemediationRunSchema.index({ status: 1, updatedAt: 1 });
