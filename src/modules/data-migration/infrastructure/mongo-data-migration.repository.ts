import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  DataMigrationDatasetRecord,
  DataMigrationDatasetRepository,
  DataMigrationDatasetStatus,
  DataMigrationJobRecord,
  DataMigrationJobRepository,
  DataMigrationJobStatus,
  DatasetMappingConfig,
  DatasetTransformArtifactSummary,
  ReconciliationReport,
  ValidationSummary,
} from '../domain/data-migration.types';
import {
  DataMigrationDatasetDocument,
  DataMigrationJobDocument,
  DataMigrationProjectStateDocument,
} from './data-migration.schema';

@Injectable()
export class MongoDataMigrationDatasetRepository implements DataMigrationDatasetRepository {
  constructor(
    @InjectModel(DataMigrationDatasetDocument.name)
    private readonly model: Model<DataMigrationDatasetDocument>,
    @InjectModel(DataMigrationProjectStateDocument.name)
    private readonly stateModel: Model<DataMigrationProjectStateDocument>,
  ) {}

  private toRecord(doc: DataMigrationDatasetDocument): DataMigrationDatasetRecord {
    const validation = doc.validation as unknown as ValidationSummary | undefined;
    const legacyValueMessage = /^(?:Expected integer value, got|Invalid numeric characters in value|Invalid (?:calendar date|date format) "|Duplicate primary key "|Skipped duplicate primary key "|Value .* exceeds PostgreSQL INTEGER range)/i;
    const safeValidation = validation && {
      ...validation,
      issues: (validation.issues ?? []).map((issue) => legacyValueMessage.test(issue.message)
        ? { ...issue, message: issue.code.replace(/_/g, ' ').toLowerCase(), maskedValue: '[masked]' }
        : issue),
    };
    return {
      id: doc._id.toString(),
      organizationId: doc.organizationId.toString(),
      projectId: doc.projectId.toString(),
      fileName: doc.fileName,
      originalRelativePath: doc.originalRelativePath,
      extension: doc.extension,
      storageRelativePath: doc.storageRelativePath,
      sizeBytes: doc.sizeBytes,
      sha256: doc.sha256,
      status: doc.status,
      detectedFormat: doc.detectedFormat,
      detectedLineLength: doc.detectedLineLength,
      estimatedRecordCount: doc.estimatedRecordCount,
      mapping: doc.mapping as unknown as DatasetMappingConfig | undefined,
      validation: safeValidation,
      transformArtifact: doc.transformArtifact as unknown as DatasetTransformArtifactSummary | undefined,
      errorCode: doc.errorCode,
      errorMessage: doc.errorMessage,
      uploadedBy: doc.uploadedBy,
      skippedByUserId: doc.skippedByUserId,
      skippedAt: doc.skippedAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async create(
    input: Omit<DataMigrationDatasetRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<DataMigrationDatasetRecord> {
    const doc = await this.model.create({
      ...input,
      organizationId: new Types.ObjectId(input.organizationId),
      projectId: new Types.ObjectId(input.projectId),
    });
    return this.toRecord(doc);
  }

  async findById(id: string, organizationId: string): Promise<DataMigrationDatasetRecord | null> {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(organizationId)) return null;
    const doc = await this.model
      .findOne({ _id: new Types.ObjectId(id), organizationId: new Types.ObjectId(organizationId) })
      .exec();
    return doc ? this.toRecord(doc) : null;
  }

  async listByProject(projectId: string, organizationId: string): Promise<DataMigrationDatasetRecord[]> {
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(organizationId)) return [];
    const docs = await this.model
      .find({
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organizationId),
      })
      .sort({ createdAt: -1, _id: -1 })
      .exec();
    return docs.map((d) => this.toRecord(d));
  }

  async updateById(
    id: string,
    organizationId: string,
    patch: Partial<Omit<DataMigrationDatasetRecord, 'id' | 'organizationId' | 'projectId' | 'createdAt'>>,
  ): Promise<DataMigrationDatasetRecord | null> {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(organizationId)) return null;
    const doc = await this.model
      .findOneAndUpdate(
        { _id: new Types.ObjectId(id), organizationId: new Types.ObjectId(organizationId) },
        { $set: patch },
        { new: true },
      )
      .exec();
    return doc ? this.toRecord(doc) : null;
  }

  async deleteById(id: string, organizationId: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(organizationId)) return false;
    const res = await this.model
      .deleteOne({ _id: new Types.ObjectId(id), organizationId: new Types.ObjectId(organizationId) })
      .exec();
    return (res.deletedCount ?? 0) > 0;
  }

  async getProjectState(projectId: string, organizationId: string): Promise<{
    skipped: boolean;
    skippedByUserId?: string;
    skippedAt?: Date;
    manifestRelativePath?: string;
    lastReconciliationReport?: ReconciliationReport;
  }> {
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(organizationId)) {
      return { skipped: false };
    }
    const doc = await this.stateModel
      .findOne({
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organizationId),
      })
      .exec();
    if (!doc) return { skipped: false };
    return {
      skipped: Boolean(doc.skipped),
      skippedByUserId: doc.skippedByUserId,
      skippedAt: doc.skippedAt,
      manifestRelativePath: doc.manifestRelativePath,
      lastReconciliationReport: doc.lastReconciliationReport as unknown as ReconciliationReport | undefined,
    };
  }

  async upsertProjectState(
    projectId: string,
    organizationId: string,
    patch: {
      skipped?: boolean;
      skippedByUserId?: string;
      skippedAt?: Date;
      manifestRelativePath?: string;
      lastReconciliationReport?: ReconciliationReport;
    },
  ): Promise<void> {
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(organizationId)) return;
    await this.stateModel
      .updateOne(
        {
          projectId: new Types.ObjectId(projectId),
          organizationId: new Types.ObjectId(organizationId),
        },
        { $set: patch },
        { upsert: true },
      )
      .exec();
  }
}

@Injectable()
export class MongoDataMigrationJobRepository implements DataMigrationJobRepository {
  constructor(
    @InjectModel(DataMigrationJobDocument.name)
    private readonly model: Model<DataMigrationJobDocument>,
  ) {}

  private toRecord(doc: DataMigrationJobDocument): DataMigrationJobRecord {
    return {
      id: doc._id.toString(),
      organizationId: doc.organizationId.toString(),
      projectId: doc.projectId.toString(),
      datasetIds: doc.datasetIds ?? [],
      status: doc.status as DataMigrationJobStatus,
      executionGeneration: doc.executionGeneration ?? 0,
      attemptCount: doc.attemptCount ?? 0,
      maxAttempts: doc.maxAttempts ?? 3,
      progressPct: doc.progressPct ?? 0,
      sourceRecordCount: doc.sourceRecordCount ?? 0,
      preparedRecordCount: doc.preparedRecordCount ?? 0,
      rejectedRecordCount: doc.rejectedRecordCount ?? 0,
      duplicatePolicy: doc.duplicatePolicy,
      duplicatePolicyOverride: doc.duplicatePolicyOverride,
      manifestRelativePath: doc.manifestRelativePath,
      errorCode: doc.errorCode,
      errorMessage: doc.errorMessage,
      triggeredBy: doc.triggeredBy,
      startedAt: doc.startedAt,
      completedAt: doc.completedAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  async create(
    input: Omit<DataMigrationJobRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<DataMigrationJobRecord> {
    const doc = await this.model.create({
      ...input,
      organizationId: new Types.ObjectId(input.organizationId),
      projectId: new Types.ObjectId(input.projectId),
    });
    return this.toRecord(doc);
  }

  async findById(id: string, organizationId: string): Promise<DataMigrationJobRecord | null> {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(organizationId)) return null;
    const doc = await this.model
      .findOne({ _id: new Types.ObjectId(id), organizationId: new Types.ObjectId(organizationId) })
      .exec();
    return doc ? this.toRecord(doc) : null;
  }

  async findByIdAnyOrganization(id: string): Promise<DataMigrationJobRecord | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await this.model.findById(id).exec();
    return doc ? this.toRecord(doc) : null;
  }

  async listByProject(projectId: string, organizationId: string): Promise<DataMigrationJobRecord[]> {
    if (!Types.ObjectId.isValid(projectId) || !Types.ObjectId.isValid(organizationId)) return [];
    const docs = await this.model
      .find({
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organizationId),
      })
      .sort({ createdAt: -1, _id: -1 })
      .exec();
    return docs.map((d) => this.toRecord(d));
  }

  async queryOperationalJobs(query: {
    organizationIds?: string[];
    projectIds?: string[];
    status?: DataMigrationJobStatus;
    limit?: number;
  }): Promise<DataMigrationJobRecord[]> {
    const filter: Record<string, unknown> = {};
    if (query.organizationIds && query.organizationIds.length > 0) {
      filter.organizationId = {
        $in: query.organizationIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)),
      };
    }
    if (query.projectIds && query.projectIds.length > 0) {
      filter.projectId = {
        $in: query.projectIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)),
      };
    }
    if (query.status) filter.status = query.status;
    const docs = await this.model
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(Math.min(100, Math.max(1, query.limit ?? 50)))
      .exec();
    return docs.map((d) => this.toRecord(d));
  }

  async markProcessing(
    id: string,
    workerToken: string,
    leaseExpiresAt: Date,
    executionGeneration = 0,
  ): Promise<DataMigrationJobRecord | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const now = new Date();
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(id),
          executionGeneration,
          $or: [
            { status: DataMigrationJobStatus.QUEUED },
            { status: DataMigrationJobStatus.PROCESSING, leaseExpiresAt: { $lt: now } },
          ],
        },
        {
          $set: {
            status: DataMigrationJobStatus.PROCESSING,
            workerToken,
            leaseExpiresAt,
            startedAt: now,
          },
          $inc: { attemptCount: 1 },
        },
        { new: true },
      )
      .exec();
    return doc ? this.toRecord(doc) : null;
  }

  async updateProgress(id: string, workerToken: string, progressPct: number): Promise<void> {
    if (!Types.ObjectId.isValid(id)) return;
    await this.model
      .updateOne(
        { _id: new Types.ObjectId(id), workerToken, status: DataMigrationJobStatus.PROCESSING },
        {
          $set: {
            progressPct,
            leaseExpiresAt: new Date(Date.now() + 60000),
          },
        },
      )
      .exec();
  }

  async markCompleted(
    id: string,
    workerToken: string,
    result: {
      status: DataMigrationJobStatus.COMPLETED | DataMigrationJobStatus.COMPLETED_WITH_REJECTIONS;
      sourceRecordCount: number;
      preparedRecordCount: number;
      rejectedRecordCount: number;
      manifestRelativePath: string;
    },
  ): Promise<DataMigrationJobRecord | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await this.model
      .findOneAndUpdate(
        { _id: new Types.ObjectId(id), workerToken, status: DataMigrationJobStatus.PROCESSING },
        {
          $set: {
            status: result.status,
            progressPct: 100,
            sourceRecordCount: result.sourceRecordCount,
            preparedRecordCount: result.preparedRecordCount,
            rejectedRecordCount: result.rejectedRecordCount,
            manifestRelativePath: result.manifestRelativePath,
            completedAt: new Date(),
          },
          $unset: { workerToken: '', leaseExpiresAt: '' },
        },
        { new: true },
      )
      .exec();
    return doc ? this.toRecord(doc) : null;
  }

  async markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    workerToken?: string,
    executionGeneration?: number,
  ): Promise<DataMigrationJobRecord | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const filter: Record<string, unknown> = { _id: new Types.ObjectId(id) };
    if (workerToken) filter.workerToken = workerToken;
    if (executionGeneration !== undefined) filter.executionGeneration = executionGeneration;
    const doc = await this.model
      .findOneAndUpdate(
        filter,
        {
          $set: {
            status: DataMigrationJobStatus.FAILED,
            errorCode,
            errorMessage,
            completedAt: new Date(),
          },
          $unset: { workerToken: '', leaseExpiresAt: '' },
        },
        { new: true },
      )
      .exec();
    return doc ? this.toRecord(doc) : null;
  }

  async cancel(id: string, organizationId: string): Promise<DataMigrationJobRecord | null> {
    if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(organizationId)) return null;
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(id),
          organizationId: new Types.ObjectId(organizationId),
          status: { $in: [DataMigrationJobStatus.QUEUED, DataMigrationJobStatus.PROCESSING] },
        },
        {
          $set: {
            status: DataMigrationJobStatus.CANCELLED,
            completedAt: new Date(),
          },
          $unset: { workerToken: '', leaseExpiresAt: '' },
        },
        { new: true },
      )
      .exec();
    return doc ? this.toRecord(doc) : null;
  }
}
