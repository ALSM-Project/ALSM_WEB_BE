import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import {
  AiFixSuggestionStatus,
  SuggestionBuildReport,
  SuggestionValidationReport,
} from '../domain/ai-fix-suggestion.types';

@Schema({ collection: 'ai_fix_suggestions', timestamps: true })
export class AiFixSuggestion {
  @Prop({ required: true, index: true }) organizationId!: string;
  @Prop({ required: true, index: true }) projectId!: string;
  @Prop({ required: true }) conversionJobId!: string;
  @Prop({ required: true, index: true }) validationRunId!: string;
  @Prop({ required: true, index: true }) findingId!: string;
  @Prop({ required: true }) targetFilePath!: string;
  @Prop({ required: true }) artifactSha256!: string;
  @Prop({ required: true }) originalContent!: string;
  @Prop({ required: true }) proposedContent!: string;
  @Prop({ required: true }) originalSnippet!: string;
  @Prop({ required: true }) proposedSnippet!: string;
  @Prop({ required: true }) explanation!: string;
  @Prop({ required: true }) patchSummary!: string;
  @Prop({ required: true }) provider!: string;
  @Prop({ required: true }) model!: string;
  @Prop({ required: true }) redactionCount!: number;
  @Prop({ required: true }) minimizedSourceChars!: number;
  @Prop({ required: true }) minimizedTargetChars!: number;
  @Prop({ required: true }) originalTargetChars!: number;
  @Prop({
    required: true,
    enum: [
      'PENDING_REVIEW',
      'VALIDATED',
      'VALIDATION_FAILED',
      'APPROVED_APPLIED',
      'REJECTED',
      'STALE',
    ],
  })
  status!: AiFixSuggestionStatus;
  @Prop({ type: Object }) validationReport?: SuggestionValidationReport;
  @Prop({ type: Object }) buildReport?: SuggestionBuildReport;
  @Prop() previousResultReference?: string;
  @Prop() appliedResultReference?: string;
  @Prop({ required: true }) createdBy!: string;
  @Prop() reviewedBy?: string;
  @Prop() reviewedAt?: Date;
  @Prop() appliedBy?: string;
  @Prop() appliedAt?: Date;
  @Prop({ required: true }) expiresAt!: Date;
  createdAt!: Date;
  updatedAt!: Date;
}

export type AiFixSuggestionDocument = HydratedDocument<AiFixSuggestion>;
export const AiFixSuggestionSchema = SchemaFactory.createForClass(AiFixSuggestion);
AiFixSuggestionSchema.index({
  organizationId: 1,
  projectId: 1,
  validationRunId: 1,
  findingId: 1,
  createdAt: -1,
});
AiFixSuggestionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
