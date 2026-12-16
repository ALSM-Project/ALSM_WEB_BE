import { ConflictException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { ConversionJob } from '../../conversions/infrastructure/conversion-job.schema';
import { AiFixSuggestionRecord } from '../domain/ai-fix-suggestion.types';
import { ValidationFindingStatus } from '../domain/validation-finding.types';
import { AiFixSuggestion } from './ai-fix-suggestion.schema';
import { ValidationFinding } from './validation-finding.schema';

@Injectable()
export class AiArtifactMutationService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  async apply(suggestion: AiFixSuggestionRecord, userId: string, expected: string, next: string, reviewNote: string) {
    const scope = { projectId: suggestion.projectId, organizationId: suggestion.organizationId };
    await this.connection.transaction(async (session) => {
      const now = new Date();
      const changed = await this.connection.model<AiFixSuggestion>(AiFixSuggestion.name).updateOne(
        { ...scope, _id: suggestion.id, status: 'VALIDATED', expiresAt: { $gt: now } },
        { $set: { status: 'APPROVED_APPLIED', appliedBy: userId, appliedAt: now,
          previousResultReference: expected, appliedResultReference: next } },
        { session },
      );
      if (!changed.modifiedCount) throw this.conflict();
      const pointer = await this.connection.model<ConversionJob>(ConversionJob.name).updateOne(
        { ...scope, _id: suggestion.conversionJobId, resultReference: expected },
        { $set: { resultReference: next } }, { session },
      );
      if (!pointer.modifiedCount) throw this.conflict();
      const finding = await this.connection.model<ValidationFinding>(ValidationFinding.name).updateOne(
        { ...scope, _id: suggestion.findingId, validationRunId: suggestion.validationRunId,
          status: ValidationFindingStatus.PENDING },
        { $set: { status: ValidationFindingStatus.RESOLVED, reviewedBy: userId, reviewedAt: now, reviewNote } },
        { session },
      );
      if (!finding.modifiedCount) throw this.conflict();
    });
  }

  async rollback(suggestion: AiFixSuggestionRecord) {
    const scope = { projectId: suggestion.projectId, organizationId: suggestion.organizationId };
    await this.connection.transaction(async (session) => {
      const pointer = await this.connection.model<ConversionJob>(ConversionJob.name).updateOne(
        { ...scope, _id: suggestion.conversionJobId, resultReference: suggestion.appliedResultReference },
        { $set: { resultReference: suggestion.previousResultReference } }, { session },
      );
      if (!pointer.modifiedCount) throw this.conflict();
      const changed = await this.connection.model<AiFixSuggestion>(AiFixSuggestion.name).updateOne(
        { ...scope, _id: suggestion.id, status: 'APPROVED_APPLIED' },
        { $set: { status: 'STALE' } }, { session },
      );
      if (!changed.modifiedCount) throw this.conflict();
      await this.connection.model<ValidationFinding>(ValidationFinding.name).updateOne(
        { ...scope, _id: suggestion.findingId, validationRunId: suggestion.validationRunId,
          status: ValidationFindingStatus.RESOLVED, reviewedBy: suggestion.appliedBy, reviewedAt: suggestion.appliedAt },
        { $set: { status: ValidationFindingStatus.PENDING }, $unset: { reviewedBy: 1, reviewedAt: 1, reviewNote: 1 } },
        { session },
      );
    });
  }

  private conflict(): ConflictException {
    return new ConflictException({ code: 'AI_SUGGESTION_CONFLICT',
      message: 'The deliverable or review changed. Refresh and review the current version.' });
  }
}
