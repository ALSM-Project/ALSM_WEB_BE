import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  AiFixSuggestionRepository,
  CreateAiFixSuggestionInput,
} from '../domain/ai-fix-suggestion.repository';
import {
  AiFixSuggestionRecord,
  AiFixSuggestionStatus,
  SuggestionBuildReport,
  SuggestionValidationReport,
} from '../domain/ai-fix-suggestion.types';
import { AiFixSuggestion, AiFixSuggestionDocument } from './ai-fix-suggestion.schema';

@Injectable()
export class MongoAiFixSuggestionRepository implements AiFixSuggestionRepository {
  constructor(
    @InjectModel(AiFixSuggestion.name)
    private readonly model: Model<AiFixSuggestion>,
  ) {}

  async create(input: CreateAiFixSuggestionInput): Promise<AiFixSuggestionRecord> {
    const doc = await this.model.create(input);
    return this.map(doc);
  }

  async findById(
    id: string,
    projectId: string,
    organizationId: string,
  ): Promise<AiFixSuggestionRecord | null> {
    const doc = await this.model
      .findOne({ _id: id, projectId, organizationId })
      .exec();
    return doc ? this.map(doc) : null;
  }

  async listByFinding(
    findingId: string,
    validationRunId: string,
    projectId: string,
    organizationId: string,
  ): Promise<AiFixSuggestionRecord[]> {
    const docs = await this.model
      .find({ findingId, validationRunId, projectId, organizationId })
      .sort({ createdAt: -1 })
      .exec();
    return docs.map((d) => this.map(d));
  }

  async updateValidationOutcome(input: {
    id: string;
    projectId: string;
    organizationId: string;
    status: 'VALIDATED' | 'VALIDATION_FAILED' | 'STALE';
    validationReport?: SuggestionValidationReport;
    buildReport?: SuggestionBuildReport;
  }): Promise<AiFixSuggestionRecord | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: input.id, projectId: input.projectId, organizationId: input.organizationId },
        {
          $set: {
            status: input.status,
            ...(input.validationReport ? { validationReport: input.validationReport } : {}),
            ...(input.buildReport ? { buildReport: input.buildReport } : {}),
          },
        },
        { new: true },
      )
      .exec();
    return doc ? this.map(doc) : null;
  }

  async markApplied(input: {
    id: string;
    projectId: string;
    organizationId: string;
    appliedBy: string;
    appliedAt: Date;
    previousResultReference: string;
    appliedResultReference: string;
  }): Promise<AiFixSuggestionRecord | null> {
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: input.id,
          projectId: input.projectId,
          organizationId: input.organizationId,
          status: 'VALIDATED',
        },
        {
          $set: {
            status: 'APPROVED_APPLIED',
            appliedBy: input.appliedBy,
            appliedAt: input.appliedAt,
            previousResultReference: input.previousResultReference,
            appliedResultReference: input.appliedResultReference,
          },
        },
        { new: true },
      )
      .exec();
    return doc ? this.map(doc) : null;
  }

  async markRejected(input: {
    id: string;
    projectId: string;
    organizationId: string;
    reviewedBy: string;
    reviewedAt: Date;
  }): Promise<AiFixSuggestionRecord | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: input.id, projectId: input.projectId, organizationId: input.organizationId },
        {
          $set: {
            status: 'REJECTED',
            reviewedBy: input.reviewedBy,
            reviewedAt: input.reviewedAt,
          },
        },
        { new: true },
      )
      .exec();
    return doc ? this.map(doc) : null;
  }

  async markStatus(
    id: string,
    projectId: string,
    organizationId: string,
    status: AiFixSuggestionStatus,
  ): Promise<AiFixSuggestionRecord | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: id, projectId, organizationId },
        { $set: { status } },
        { new: true },
      )
      .exec();
    return doc ? this.map(doc) : null;
  }

  async deleteExpired(now = new Date()): Promise<number> {
    const result = await this.model.deleteMany({ expiresAt: { $lte: now } }).exec();
    return result.deletedCount ?? 0;
  }

  private map(doc: AiFixSuggestionDocument): AiFixSuggestionRecord {
    return {
      id: doc.id,
      organizationId: doc.organizationId,
      projectId: doc.projectId,
      conversionJobId: doc.conversionJobId,
      validationRunId: doc.validationRunId,
      findingId: doc.findingId,
      targetFilePath: doc.targetFilePath,
      artifactSha256: doc.artifactSha256,
      originalContent: doc.originalContent,
      proposedContent: doc.proposedContent,
      originalSnippet: doc.originalSnippet,
      proposedSnippet: doc.proposedSnippet,
      explanation: doc.explanation,
      patchSummary: doc.patchSummary,
      provider: doc.provider,
      model: doc.model,
      redactionCount: doc.redactionCount,
      minimizedSourceChars: doc.minimizedSourceChars,
      minimizedTargetChars: doc.minimizedTargetChars,
      originalTargetChars: doc.originalTargetChars,
      status: doc.status,
      validationReport: doc.validationReport,
      buildReport: doc.buildReport,
      previousResultReference: doc.previousResultReference,
      appliedResultReference: doc.appliedResultReference,
      createdBy: doc.createdBy,
      reviewedBy: doc.reviewedBy,
      reviewedAt: doc.reviewedAt,
      appliedBy: doc.appliedBy,
      appliedAt: doc.appliedAt,
      expiresAt: doc.expiresAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
