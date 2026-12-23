import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ConversionJob, ConversionJobDocument } from './conversion-job.schema';
import {
  ConversionExecutionRecord,
  ConversionJobRecord,
  ConversionJobRepository,
  ConversionJobStatus,
  ConversionPriority,
  OperationalJobQuery,
  OperationalStatusCounts,
} from '../domain/conversion-job.types';
import { toValidObjectId } from '../../../shared/utils/object-id.util';

@Injectable()
export class MongoConversionJobRepository implements ConversionJobRepository {
  constructor(@InjectModel(ConversionJob.name) private readonly model: Model<ConversionJob>) {}

  async create(
    input: Omit<ConversionExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<ConversionJobRecord> {
    return this.map(
      await this.model.create({
        ...input,
        organizationId: toValidObjectId(input.organizationId),
        projectId: toValidObjectId(input.projectId),
        createdBy: toValidObjectId(input.createdBy),
      }),
    );
  }

  async createMany(
    inputs: Omit<ConversionExecutionRecord, 'id' | 'createdAt' | 'updatedAt'>[],
  ): Promise<ConversionJobRecord[]> {
    if (!inputs.length) return [];
    const docs = await this.model.insertMany(
      inputs.map((input) => ({
        ...input,
        organizationId: toValidObjectId(input.organizationId),
        projectId: toValidObjectId(input.projectId),
        createdBy: toValidObjectId(input.createdBy),
      })),
    );
    return docs.map((doc) => this.map(doc as unknown as Parameters<typeof this.map>[0]));
  }

  async findById(id: string, organizationId: string): Promise<ConversionJobRecord | null> {
    const jobObjId = toValidObjectId(id);
    const orgObjId = toValidObjectId(organizationId);
    const doc = await this.model.findOne({ _id: jobObjId, organizationId: orgObjId }).exec();
    return doc ? this.map(doc) : null;
  }

  async findByIdAnyOrganization(id: string): Promise<ConversionJobRecord | null> {
    const jobObjId = toValidObjectId(id);
    const doc = await this.model.findById(jobObjId).exec();
    return doc ? this.map(doc) : null;
  }

  async listByProject(projectId: string, organizationId: string): Promise<ConversionJobRecord[]> {
    const projObjId = toValidObjectId(projectId);
    const orgObjId = toValidObjectId(organizationId);
    const docs = await this.model
      .find({ projectId: projObjId, organizationId: orgObjId })
      .sort({ createdAt: -1, _id: -1 })
      .exec();
    return docs.map((doc) => this.map(doc));
  }

  async listByScreen(
    projectId: string,
    screenId: string,
    organizationId: string,
  ): Promise<ConversionJobRecord[]> {
    const projObjId = toValidObjectId(projectId);
    const orgObjId = toValidObjectId(organizationId);

    const clean = screenId ? screenId.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '') : '';
    const escapedName = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRegex = clean
      ? new RegExp(`^${escapedName}(\\.(bms|dspf|cob|cbl|cpy))?$`, 'i')
      : null;

    const screenConditions: Record<string, unknown>[] = [{ screenId }];
    if (clean) screenConditions.push({ screenId: clean });
    if (nameRegex) screenConditions.push({ screenId: nameRegex });
    screenConditions.push({ inputReference: screenId });
    if (clean) screenConditions.push({ inputReference: clean });

    const docs = await this.model
      .find({
        organizationId: orgObjId,
        projectId: projObjId,
        $or: screenConditions,
      })
      .sort({ createdAt: -1, _id: -1 })
      .exec();
    return docs.map((doc) => this.map(doc));
  }

  async findManyAnyOrganization(ids: string[]): Promise<ConversionJobRecord[]> {
    const objectIds = ids
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (!objectIds.length) return [];
    const docs = await this.model.find({ _id: { $in: objectIds } }).exec();
    return docs.map((doc) => this.map(doc));
  }

  async countWaitingDeliveries(organizationId: string, queuedAfter: Date): Promise<number> {
    const [row] = await this.model
      .aggregate<{ count: number }>([
        {
          $match: {
            organizationId: toValidObjectId(organizationId),
            // A running batch still counts: otherwise an organization whose first batch was
            // picked up instantly would get rank 0 again and stay ahead of everyone else.
            status: { $in: [ConversionJobStatus.QUEUED, ConversionJobStatus.PROCESSING] },
            createdAt: { $gt: queuedAfter },
          },
        },
        // Jobs of one batch share a single queue delivery.
        { $group: { _id: { $ifNull: ['$deliveryBatchId', '$_id'] } } },
        { $count: 'count' },
      ])
      .exec();
    return row?.count ?? 0;
  }

  async findActiveScreens(
    projectId: string,
    organizationId: string,
    screenIds: string[],
    updatedAfter: Date,
  ): Promise<Set<string>> {
    if (!screenIds.length) return new Set();
    const clean = (value: string) => value.replace(/\.(bms|dspf|cob|cbl|cpy)$/i, '');
    const keys = [...new Set(screenIds.flatMap((id) => [id, clean(id)]))];
    // Legacy screen aliases may use either casing or a legacy extension.
    const aliases = screenIds.map((id) => clean(id).replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&'));
    const alias = new RegExp('^(?:' + aliases.join('|') + ')(\\.(bms|dspf|cob|cbl|cpy))?$', 'i');
    const rows = await this.model
      .find({
        organizationId: toValidObjectId(organizationId),
        projectId: toValidObjectId(projectId),
        status: { $in: [ConversionJobStatus.QUEUED, ConversionJobStatus.PROCESSING] },
        updatedAt: { $gt: updatedAfter },
        $or: [{ screenId: alias }, { inputReference: { $in: keys } }],
      })
      .select({ screenId: 1, inputReference: 1, _id: 0 })
      .lean()
      .exec();
    const byScreen = new Set(
      rows.flatMap((row) => (row.screenId ? [clean(row.screenId).toLowerCase()] : [])),
    );
    const byInput = new Set(rows.map((row) => row.inputReference));
    return new Set(
      screenIds.filter(
        (id) => byScreen.has(clean(id).toLowerCase()) || byInput.has(id) || byInput.has(clean(id)),
      ),
    );
  }

  async retry(
    id: string,
    organizationId: string,
    options: { priority?: ConversionPriority } = {},
  ): Promise<ConversionJobRecord | null> {
    const jobObjId = toValidObjectId(id);
    const orgObjId = toValidObjectId(organizationId);
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: jobObjId,
          organizationId: orgObjId,
          status: { $in: [ConversionJobStatus.FAILED, ConversionJobStatus.DEAD] },
        },
        {
          $set: {
            status: ConversionJobStatus.QUEUED,
            attemptCount: 0,
            ...(options.priority ? { priority: options.priority } : {}),
          },
          $unset: {
            errorCode: 1,
            errorMessage: 1,
            completedAt: 1,
            startedAt: 1,
            processingToken: 1,
            processingLeaseExpiresAt: 1,
            deliveryBatchId: 1,
          },
          $inc: { executionGeneration: 1 },
        },
        { new: true },
      )
      .exec();
    return doc ? this.map(doc) : null;
  }

  async markProcessing(
    id: string,
    token: string,
    leaseExpiresAt: Date,
    executionGeneration: number,
    deliveryBatchId?: string,
  ): Promise<ConversionExecutionRecord | null> {
    const jobObjId = toValidObjectId(id);
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: jobObjId,
          deliveryBatchId: deliveryBatchId ?? { $exists: false },
          $expr: { $lt: [{ $ifNull: ['$attemptCount', 0] }, { $ifNull: ['$maxAttempts', 3] }] },
          $and: [
            executionGeneration === 0
              ? { $or: [{ executionGeneration: 0 }, { executionGeneration: { $exists: false } }] }
              : { executionGeneration },
            {
              $or: [
                { status: ConversionJobStatus.QUEUED },
                {
                  status: ConversionJobStatus.PROCESSING,
                  processingLeaseExpiresAt: { $lte: new Date() },
                },
              ],
            },
          ],
        },
        {
          $set: {
            status: ConversionJobStatus.PROCESSING,
            startedAt: new Date(),
            processingToken: token,
            processingLeaseExpiresAt: leaseExpiresAt,
          },
          $inc: { attemptCount: 1 },
          $unset: { errorCode: 1, errorMessage: 1, completedAt: 1 },
        },
        { new: true },
      )
      .exec();
    return doc ? this.mapExecution(doc) : null;
  }

  async renewProcessingLease(id: string, token: string, leaseExpiresAt: Date): Promise<boolean> {
    const result = await this.model
      .updateOne(this.processingFilter(id, token), {
        $set: { processingLeaseExpiresAt: leaseExpiresAt },
      })
      .exec();
    return result.modifiedCount === 1;
  }

  async releaseProcessingForRetry(id: string, token: string): Promise<boolean> {
    const result = await this.model
      .updateOne(this.processingFilter(id, token), {
        $set: { status: ConversionJobStatus.QUEUED },
        $unset: { processingToken: 1, processingLeaseExpiresAt: 1 },
      })
      .exec();
    return result.modifiedCount === 1;
  }

  private processingFilter(id: string, token: string): Record<string, unknown> {
    return {
      _id: toValidObjectId(id),
      status: ConversionJobStatus.PROCESSING,
      processingToken: token,
      processingLeaseExpiresAt: { $gt: new Date() },
    };
  }

  async markAbandonedFailed(id: string, executionGeneration: number): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: toValidObjectId(id),
          status: ConversionJobStatus.PROCESSING,
          processingLeaseExpiresAt: { $lte: new Date() },
          ...(executionGeneration === 0
            ? { $or: [{ executionGeneration: 0 }, { executionGeneration: { $exists: false } }] }
            : { executionGeneration }),
        },
        {
          $set: {
            status: ConversionJobStatus.FAILED,
            errorCode: 'CONVERSION_WORKER_STALLED',
            errorMessage: 'Conversion worker stopped before completion; retry is required',
            completedAt: new Date(),
          },
          $unset: { processingToken: 1, processingLeaseExpiresAt: 1 },
        },
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async listDeliveryRecoveryCandidates(
    queuedBefore: Date,
    afterId?: string,
  ): Promise<ConversionExecutionRecord[]> {
    const docs = await this.model
      .find({
        ...(afterId ? { _id: { $gt: toValidObjectId(afterId) } } : {}),
        $or: [
          { status: ConversionJobStatus.QUEUED, updatedAt: { $lte: queuedBefore } },
          {
            status: ConversionJobStatus.PROCESSING,
            processingLeaseExpiresAt: { $lte: new Date() },
          },
        ],
      })
      .sort({ _id: 1 })
      .limit(100)
      .exec();
    return docs.map((doc) => this.mapExecution(doc));
  }

  async markUndeliveredFailed(
    id: string,
    executionGeneration: number,
    queuedBefore: Date,
  ): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: toValidObjectId(id),
          status: ConversionJobStatus.QUEUED,
          updatedAt: { $lte: queuedBefore },
          ...(executionGeneration === 0
            ? { $or: [{ executionGeneration: 0 }, { executionGeneration: { $exists: false } }] }
            : { executionGeneration }),
        },
        {
          $set: {
            status: ConversionJobStatus.FAILED,
            errorCode: 'CONVERSION_QUEUE_DELIVERY_LOST',
            errorMessage: 'Conversion queue delivery was lost; retry is required',
            completedAt: new Date(),
          },
        },
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async markCompleted(
    id: string,
    resultReferenceOrOutput: string | { resultReference: string; toolVersion?: string },
    toolVersion?: string,
    processingToken?: string,
  ): Promise<ConversionJobRecord | null> {
    const jobObjId = toValidObjectId(id);
    const resultRef =
      typeof resultReferenceOrOutput === 'string'
        ? resultReferenceOrOutput
        : resultReferenceOrOutput.resultReference;
    const version =
      typeof resultReferenceOrOutput === 'string'
        ? toolVersion
        : resultReferenceOrOutput.toolVersion;

    const doc = await this.model
      .findOneAndUpdate(
        processingToken
          ? this.processingFilter(id, processingToken)
          : { _id: jobObjId, status: ConversionJobStatus.PROCESSING },
        {
          $set: {
            status: ConversionJobStatus.COMPLETED,
            resultReference: resultRef,
            ...(version !== undefined ? { toolVersion: version } : {}),
            completedAt: new Date(),
          },
          $unset: { processingToken: 1, processingLeaseExpiresAt: 1 },
        },
        { new: true },
      )
      .exec();
    return doc ? this.map(doc) : null;
  }

  async markFailed(
    id: string,
    code: string,
    message: string,
    processingToken?: string,
    executionGeneration?: number,
  ): Promise<boolean> {
    const jobObjId = toValidObjectId(id);
    const result = await this.model
      .updateOne(
        processingToken
          ? this.processingFilter(id, processingToken)
          : {
              _id: jobObjId,
              status: ConversionJobStatus.QUEUED,
              ...(executionGeneration === undefined
                ? {}
                : executionGeneration === 0
                  ? {
                      $or: [
                        { executionGeneration: 0 },
                        { executionGeneration: { $exists: false } },
                      ],
                    }
                  : { executionGeneration }),
            },
        {
          $set: {
            status: ConversionJobStatus.FAILED,
            errorCode: code,
            errorMessage: message,
            completedAt: new Date(),
          },
          $unset: { processingToken: 1, processingLeaseExpiresAt: 1 },
        },
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async updateResultReference(id: string, resultReference: string): Promise<void> {
    const jobObjId = toValidObjectId(id);
    await this.model.updateOne({ _id: jobObjId }, { $set: { resultReference } }).exec();
  }

  async queryOperationalJobs(query: OperationalJobQuery): Promise<{
    items: ConversionJobRecord[];
    total: number;
    counts: OperationalStatusCounts;
  }> {
    const baseFilter: Record<string, unknown> = {};

    if (query.organizationIds !== undefined) {
      if (query.organizationIds.length === 0) {
        return {
          items: [],
          total: 0,
          counts: {
            total: 0,
            queued: 0,
            processing: 0,
            completed: 0,
            failed: 0,
            dead: 0,
            cancelled: 0,
          },
        };
      }
      baseFilter.organizationId = { $in: query.organizationIds.map((id) => toValidObjectId(id)) };
    }

    if (query.projectIds !== undefined) {
      if (query.projectIds.length === 0) {
        return {
          items: [],
          total: 0,
          counts: {
            total: 0,
            queued: 0,
            processing: 0,
            completed: 0,
            failed: 0,
            dead: 0,
            cancelled: 0,
          },
        };
      }
      baseFilter.projectId = { $in: query.projectIds.map((id) => toValidObjectId(id)) };
    }

    if (query.conversionType) {
      baseFilter.conversionType = query.conversionType;
    }

    if (query.from || query.to) {
      const createdAt: Record<string, Date> = {};
      if (query.from) createdAt.$gte = query.from;
      if (query.to) createdAt.$lte = query.to;
      baseFilter.createdAt = createdAt;
    }

    if (query.search?.trim()) {
      const term = query.search.trim();
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const orConditions: Record<string, unknown>[] = [{ screenId: regex }, { errorCode: regex }];
      if (/^[0-9a-fA-F]{24}$/.test(term)) {
        orConditions.push({ _id: toValidObjectId(term) });
      }
      baseFilter.$or = orConditions;
    }

    const itemsFilter: Record<string, unknown> = { ...baseFilter };
    if (query.status) {
      itemsFilter.status = query.status;
    }

    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;

    const [docs, total, grouped] = await Promise.all([
      this.model.find(itemsFilter).sort({ createdAt: -1 }).skip(skip).limit(limit).exec(),
      this.model.countDocuments(itemsFilter).exec(),
      this.model
        .aggregate<{ _id: ConversionJobStatus; count: number }>([
          { $match: baseFilter },
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ])
        .exec(),
    ]);

    const counts: OperationalStatusCounts = {
      total: 0,
      queued: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      dead: 0,
      cancelled: 0,
    };

    for (const row of grouped) {
      counts.total += row.count;
      if (row._id === ConversionJobStatus.QUEUED) counts.queued = row.count;
      else if (row._id === ConversionJobStatus.PROCESSING) counts.processing = row.count;
      else if (row._id === ConversionJobStatus.COMPLETED) counts.completed = row.count;
      else if (row._id === ConversionJobStatus.FAILED) counts.failed = row.count;
      else if (row._id === ConversionJobStatus.DEAD) counts.dead = row.count;
      else if (row._id === ConversionJobStatus.CANCELLED) counts.cancelled = row.count;
    }

    return {
      items: docs.map((doc) => this.map(doc)),
      total,
      counts,
    };
  }

  async findLatestCompletedAt(
    organizationIds?: string[],
    projectIds?: string[],
  ): Promise<Date | null> {
    const filter: Record<string, unknown> = { status: ConversionJobStatus.COMPLETED };
    if (organizationIds !== undefined) {
      if (organizationIds.length === 0) return null;
      filter.organizationId = { $in: organizationIds.map((id) => toValidObjectId(id)) };
    }
    if (projectIds !== undefined) {
      if (projectIds.length === 0) return null;
      filter.projectId = { $in: projectIds.map((id) => toValidObjectId(id)) };
    }
    const latest = await this.model
      .findOne(filter)
      .sort({ completedAt: -1, updatedAt: -1 })
      .select({ completedAt: 1, updatedAt: 1 })
      .exec();
    return latest?.completedAt ?? latest?.updatedAt ?? null;
  }

  private mapExecution(doc: ConversionJobDocument): ConversionExecutionRecord {
    return {
      ...this.map(doc),
      ...(doc.deliveryBatchId ? { deliveryBatchId: doc.deliveryBatchId } : {}),
      ...(doc.sourceSnapshotReference
        ? { sourceSnapshotReference: doc.sourceSnapshotReference }
        : {}),
    };
  }

  private map(doc: ConversionJobDocument): ConversionJobRecord {
    return {
      id: doc.id,
      organizationId: doc.organizationId?.toString() ?? '',
      projectId: doc.projectId?.toString() ?? '',
      screenId: doc.screenId,
      conversionType: doc.conversionType,
      status: doc.status,
      priority: doc.priority,
      attemptCount: doc.attemptCount,
      maxAttempts: doc.maxAttempts,
      executionGeneration: doc.executionGeneration ?? 0,
      inputReference: doc.inputReference,
      resultReference: doc.resultReference,
      errorCode: doc.errorCode,
      errorMessage: doc.errorMessage,
      toolVersion: doc.toolVersion,
      createdBy: doc.createdBy?.toString() ?? '',
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      startedAt: doc.startedAt,
      completedAt: doc.completedAt,
    };
  }
}
