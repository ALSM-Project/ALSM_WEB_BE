import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { createHash } from 'crypto';
import {
  CompleteValidationRunInput,
  CreateOrGetActiveValidationRunResult,
  CreateValidationRunInput,
  FailValidationRunInput,
  PersistValidationResultsInput,
  ValidationRunRepository,
} from '../domain/validation-run.repository';
import { ValidationRunRecord, ValidationRunStatus } from '../domain/validation-run.types';
import { ValidationRun, ValidationRunDocument } from './validation-run.schema';

@Injectable()
export class MongoValidationRunRepository implements ValidationRunRepository {
  constructor(@InjectModel(ValidationRun.name) private readonly model: Model<ValidationRun>) {}

  async create(input: CreateValidationRunInput): Promise<ValidationRunRecord> {
    const document = await this.model.create({
      ...input,
      organizationId: new Types.ObjectId(input.organizationId),
      projectId: new Types.ObjectId(input.projectId),
      conversionJobId: new Types.ObjectId(input.conversionJobId),
    });
    return this.map(document);
  }

  async createOrGetActiveAiRun(
    input: CreateValidationRunInput,
  ): Promise<CreateOrGetActiveValidationRunResult> {
    const activeExecutionKey = this.activeExecutionKey(input);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const document = await this.model.create({
          ...input,
          organizationId: new Types.ObjectId(input.organizationId),
          projectId: new Types.ObjectId(input.projectId),
          conversionJobId: new Types.ObjectId(input.conversionJobId),
          activeExecutionKey,
          ...(this.isDispatchRecoveryEnabled() ? { dispatchCheckAt: new Date() } : {}),
        });
        return { run: this.map(document), created: true };
      } catch (error) {
        if (!this.isDuplicateKey(error)) throw error;
        const existing = await this.model
          .findOne({
            activeExecutionKey,
            organizationId: input.organizationId,
            projectId: input.projectId,
            conversionJobId: input.conversionJobId,
            status: {
              $in: [ValidationRunStatus.QUEUED, ValidationRunStatus.PROCESSING],
            },
          })
          .exec();
        if (existing) return { run: this.map(existing), created: false };
      }
    }

    throw new Error('Unable to claim an active AI validation run');
  }

  async findById(
    id: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord | null> {
    const document = await this.model.findOne({ _id: id, projectId, organizationId }).exec();
    return document ? this.map(document) : null;
  }

  async listByConversionJob(
    conversionJobId: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord[]> {
    const documents = await this.model
      .find({ conversionJobId, projectId, organizationId })
      .sort({ createdAt: -1 })
      .exec();
    return documents.map((document) => this.map(document));
  }

  async findReusableByContentHash(
    organizationId: string,
    contentHash: string,
    match: { provider: string; model: string; promptVersion: string },
  ): Promise<ValidationRunRecord | null> {
    const document = await this.model
      .findOne({
        organizationId,
        contentHash,
        status: ValidationRunStatus.COMPLETED,
        aiValidationEnabled: true,
        executionOutcome: 'AI_COMPLETED',
        provider: match.provider,
        model: match.model,
        promptVersion: match.promptVersion,
        resultsPersistedAt: { $exists: true },
        reusedFromRunId: { $exists: false },
      })
      .sort({ createdAt: -1 })
      .exec();
    return document ? this.map(document) : null;
  }

  async listByProject(
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord[]> {
    const documents = await this.model
      .find({ projectId, organizationId })
      .sort({ createdAt: -1 })
      .exec();
    return documents.map((document) => this.map(document));
  }

  async markProcessing(
    id: string,
    projectId: string,
    organizationId: string,
  ): Promise<ValidationRunRecord | null> {
    const document = await this.model
      .findOneAndUpdate(
        {
          _id: id,
          projectId,
          organizationId,
          status: ValidationRunStatus.QUEUED,
        },
        {
          $set: {
            status: ValidationRunStatus.PROCESSING,
            startedAt: new Date(),
            completedAt: undefined,
            failureCode: undefined,
            failureMessage: undefined,
          },
          $unset: { waitReason: 1, eligibleAt: 1 },
        },
        { new: true },
      )
      .exec();
    return document ? this.map(document) : null;
  }

  async markQueuedBeforeProviderExecution(
    id: string,
    projectId: string,
    organizationId: string,
    reason?: ValidationRunRecord['waitReason'],
    eligibleAt?: Date,
  ): Promise<void> {
    await this.model.updateOne(
      {
        _id: id,
        projectId,
        organizationId,
        status: { $in: [ValidationRunStatus.QUEUED, ValidationRunStatus.PROCESSING] },
        providerExecutionStartedAt: { $exists: false },
        resultsPersistedAt: { $exists: false },
      },
      { $set: { status: ValidationRunStatus.QUEUED, waitReason: reason, eligibleAt }, $unset: { startedAt: 1 } },
    ).exec();
  }

  async confirmDispatch(run: ValidationRunRecord): Promise<void> {
    if (!this.isDispatchRecoveryEnabled()) return;
    await this.model.updateOne(
      { _id: run.id, organizationId: run.organizationId, projectId: run.projectId, activeExecutionKey: { $exists: true } },
      { $set: { dispatchConfirmedAt: new Date(), dispatchCheckAt: new Date(Date.now() + 30_000), dispatchFailures: 0 } },
    ).exec();
  }

  async leaseDispatchCheck() {
    const now = new Date();
    const document = await this.model.findOneAndUpdate(
      { dispatchCheckAt: { $lte: now }, activeExecutionKey: { $exists: true } },
      { $set: { dispatchCheckAt: new Date(now.getTime() + 90_000) } },
      { new: true, sort: { dispatchCheckAt: 1 } },
    ).exec();
    return document && {
      run: this.map(document), providerStarted: Boolean(document.providerExecutionStartedAt),
      failures: document.dispatchFailures ?? 0, confirmed: document.dispatchConfirmedAt,
    };
  }

  async scheduleDispatchCheck(run: ValidationRunRecord, failed: boolean): Promise<void> {
    if (!this.isDispatchRecoveryEnabled()) return;
    await this.model.updateOne(
      { _id: run.id, organizationId: run.organizationId, projectId: run.projectId, activeExecutionKey: { $exists: true } },
      {
        $set: { dispatchCheckAt: new Date(Date.now() + 30_000), ...(failed ? {} : { dispatchFailures: 0 }) },
        ...(failed ? { $inc: { dispatchFailures: 1 } } : {}),
      },
    ).exec();
  }

  async claimProviderExecution(
    id: string,
    projectId: string,
    organizationId: string,
    claimId?: string,
  ): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: id,
          projectId,
          organizationId,
          status: ValidationRunStatus.PROCESSING,
          providerExecutionStartedAt: { $exists: false },
          resultsPersistedAt: { $exists: false },
        },
        { $set: { providerExecutionStartedAt: new Date(), ...(claimId ? { providerExecutionClaimId: claimId } : {}) } },
        { writeConcern: { w: 'majority', j: true } },
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async releaseUnsentProviderExecution(
    id: string, projectId: string, organizationId: string, claimId: string,
  ): Promise<boolean> {
    const result = await this.model.updateOne({
      _id: id, projectId, organizationId, providerExecutionClaimId: claimId,
      status: ValidationRunStatus.PROCESSING, resultsPersistedAt: { $exists: false },
    }, {
      $unset: { providerExecutionStartedAt: 1, providerExecutionClaimId: 1 },
    }, { writeConcern: { w: 'majority', j: true } }).exec();
    return result.modifiedCount === 1;
  }

  async markResultsPersisted(
    id: string,
    projectId: string,
    organizationId: string,
    input: PersistValidationResultsInput,
  ): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: id,
          projectId,
          organizationId,
          status: ValidationRunStatus.PROCESSING,
        },
        {
          $set: {
            findingCount: input.findingCount,
            expectedFindingCount: input.findingCount,
            redactionCount: input.redactionCount,
            selectedFileCount: input.selectedFileCount,
            inputCharacterCount: input.inputCharacterCount,
            ...(input.truncatedFileCount ? { truncatedFileCount: input.truncatedFileCount } : {}),
            resultsPersistedAt: input.resultsPersistedAt,
            ...(input.contentHash ? { contentHash: input.contentHash } : {}),
            ...(input.reusedFromRunId ? { reusedFromRunId: input.reusedFromRunId } : {}),
            ...(input.coverageRatio !== undefined ? { coverageRatio: input.coverageRatio } : {}),
            ...(input.analyzedRangesCount !== undefined ? { analyzedRangesCount: input.analyzedRangesCount } : {}),
            ...(input.skippedRangesCount !== undefined ? { skippedRangesCount: input.skippedRangesCount } : {}),
            executionOutcome: input.executionOutcome,
            resultProvider: input.resultProvider,
            resultModel: input.resultModel,
            modelVersion: input.modelVersion,
            providerFailureCode: input.providerFailureCode,
            providerFailureDetail: input.providerFailureDetail,
          },
        },
      )
      .exec();
    return result.matchedCount > 0;
  }

  async markCompleted(
    id: string,
    projectId: string,
    organizationId: string,
    input: CompleteValidationRunInput,
  ): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: id,
          projectId,
          organizationId,
          status: ValidationRunStatus.PROCESSING,
          resultsPersistedAt: { $exists: true },
        },
        {
          $set: {
            status: ValidationRunStatus.COMPLETED,
            findingCount: input.findingCount,
            redactionCount: input.redactionCount,
            selectedFileCount: input.selectedFileCount,
            inputCharacterCount: input.inputCharacterCount,
            failureCode: undefined,
            failureMessage: undefined,
            completedAt: new Date(),
          },
          $unset: { activeExecutionKey: 1, dispatchCheckAt: 1, waitReason: 1, eligibleAt: 1 },
        },
      )
      .exec();
    return result.matchedCount > 0;
  }

  async markFailed(
    id: string,
    projectId: string,
    organizationId: string,
    input: FailValidationRunInput,
  ): Promise<void> {
    await this.model
      .updateOne(
        {
          _id: id,
          projectId,
          organizationId,
          status: { $in: [ValidationRunStatus.QUEUED, ValidationRunStatus.PROCESSING] },
        },
        {
          $set: {
            status: ValidationRunStatus.FAILED,
            failureCode: input.failureCode,
            failureMessage: input.failureMessage,
            redactionCount: input.redactionCount,
            selectedFileCount: input.selectedFileCount,
            inputCharacterCount: input.inputCharacterCount,
            completedAt: new Date(),
          },
          $unset: { activeExecutionKey: 1, dispatchCheckAt: 1, waitReason: 1, eligibleAt: 1 },
        },
      )
      .exec();
  }

  private activeExecutionKey(input: CreateValidationRunInput): string {
    return createHash('sha256')
      .update(JSON.stringify([input.organizationId, input.projectId, input.conversionJobId,
        input.targetFilePath ?? '', input.artifactFingerprint ?? '', input.provider, input.model, input.promptVersion]))
      .digest('hex');
  }

  private isDispatchRecoveryEnabled(): boolean {
    return String(process.env.VALIDATION_DISPATCH_RECOVERY_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  }

  private isDuplicateKey(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 11_000;
  }

  private map(document: ValidationRunDocument): ValidationRunRecord {
    return {
      id: document.id,
      organizationId: document.organizationId.toString(),
      projectId: document.projectId.toString(),
      conversionJobId: document.conversionJobId.toString(),
      screenId: document.screenId,
      targetFilePath: document.targetFilePath,
      requestedBy: document.requestedBy,
      artifactFingerprint: document.artifactFingerprint,
      waitReason: document.waitReason,
      eligibleAt: document.eligibleAt,
      status: document.status,
      ruleValidationEnabled: document.ruleValidationEnabled,
      aiValidationEnabled: document.aiValidationEnabled,
      findingCount: document.findingCount,
      provider: document.provider,
      model: document.model,
      promptVersion: document.promptVersion,
      contentHash: document.contentHash,
      reusedFromRunId: document.reusedFromRunId,
      executionOutcome: document.executionOutcome,
      resultProvider: document.resultProvider,
      resultModel: document.resultModel,
      modelVersion: document.modelVersion,
      providerFailureCode: document.providerFailureCode,
      providerFailureDetail: document.providerFailureDetail,
      redactionCount: document.redactionCount,
      selectedFileCount: document.selectedFileCount,
      inputCharacterCount: document.inputCharacterCount,
      truncatedFileCount: document.truncatedFileCount,
      coverageRatio: document.coverageRatio,
      analyzedRangesCount: document.analyzedRangesCount,
      skippedRangesCount: document.skippedRangesCount,
      expectedFindingCount: document.expectedFindingCount,
      resultsPersistedAt: document.resultsPersistedAt,
      failureCode: document.failureCode,
      failureMessage: document.failureMessage,
      startedAt: document.startedAt,
      completedAt: document.completedAt,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    };
  }
}
