import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Screen, ScreenDocument } from './screen.schema';
import {
  BulkScreenUpsertInput,
  BulkScreenUpsertResult,
  ScreenDependencyDiagnostics,
  ScreenRecord,
  ScreenRepository,
  ScreenStatus,
} from '../domain/screen.types';

@Injectable()
export class MongoScreenRepository implements ScreenRepository {
  constructor(@InjectModel(Screen.name) private readonly model: Model<Screen>) {}

  async create(input: Omit<ScreenRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<ScreenRecord> {
    const normalizedName = input.normalizedName || input.name.trim().toLowerCase();
    return this.map(
      await this.model.create({
        ...input,
        normalizedName,
        organizationId: new Types.ObjectId(input.organizationId),
        projectId: new Types.ObjectId(input.projectId),
        createdBy: new Types.ObjectId(input.createdBy),
      }),
    );
  }

  async bulkUpsertForUpload(inputs: BulkScreenUpsertInput[]): Promise<BulkScreenUpsertResult> {
    if (inputs.length === 0) {
      return { screens: [], createdCount: 0, failedNames: [] };
    }
    const projectId = new Types.ObjectId(inputs[0].projectId);
    const organizationId = new Types.ObjectId(inputs[0].organizationId);
    const normalizedNames = inputs.map((i) => i.name.trim().toLowerCase());

    const ops = inputs.map((item) => {
      const norm = item.name.trim().toLowerCase();
      return {
        updateOne: {
          filter: {
            projectId: new Types.ObjectId(item.projectId),
            normalizedName: norm,
          },
          update: {
            $setOnInsert: {
              organizationId: new Types.ObjectId(item.organizationId),
              projectId: new Types.ObjectId(item.projectId),
              name: item.name,
              normalizedName: norm,
              sourceType: item.sourceType,
              status: ScreenStatus.READY,
              inputReference: item.inputReference,
              sizeBytes: item.sizeBytes,
              createdBy: new Types.ObjectId(item.createdBy),
              ...(item.clientFileId ? { clientFileId: item.clientFileId } : {}),
              ...(item.uploadSessionId ? { uploadSessionId: item.uploadSessionId } : {}),
            },
          },
          upsert: true,
        },
      };
    });

    let createdCount = 0;
    const failedNames: { name: string; reason: string }[] = [];
    try {
      const result = await this.model.bulkWrite(ops, { ordered: false });
      createdCount = result.upsertedCount ?? 0;
    } catch (error: any) {
      createdCount = error?.result?.nUpserted ?? error?.result?.upsertedCount ?? 0;
      const writeErrors = Array.isArray(error?.writeErrors) ? error.writeErrors : [];
      for (const we of writeErrors) {
        const idx = typeof we?.index === 'number' ? we.index : -1;
        const failedItem = idx >= 0 ? inputs[idx] : undefined;
        // Duplicate key (11000) under concurrent upload means the record already exists; ignore it.
        if (we?.code !== 11000 && failedItem) {
          failedNames.push({
            name: failedItem.name,
            reason: we?.errmsg || 'Database write failed',
          });
        }
      }
      if (writeErrors.length === 0) {
        throw error;
      }
    }

    const docs = await this.model
      .find({
        projectId,
        organizationId,
        normalizedName: { $in: normalizedNames },
      })
      .exec();

    return {
      screens: docs.map((doc) => this.map(doc)),
      createdCount,
      failedNames,
    };
  }

  async findById(id: string, organizationId?: string): Promise<ScreenRecord | null> {
    const filter: any = { _id: id }; if (organizationId) filter.organizationId = organizationId; const doc = await this.model.findOne(filter).exec();
    return doc ? this.map(doc) : null;
  }

  async findByProjectIds(
    ids: string[],
    projectId: string,
    organizationId: string,
  ): Promise<ScreenRecord[]> {
    const valid = ids.filter((id) => /^[a-f\d]{24}$/i.test(id));
    if (!valid.length) return [];
    const docs = await this.model.find({ _id: { $in: valid }, projectId, organizationId }).exec();
    return docs.map((doc) => this.map(doc));
  }

  async listByProject(projectId: string, organizationId: string): Promise<ScreenRecord[]> {
    return (
      await this.model.find({ projectId, organizationId }).sort({ createdAt: -1 }).exec()
    ).map((doc) => this.map(doc));
  }

  async listNamesByProject(projectId: string, organizationId: string): Promise<Array<{ id: string; name: string }>> {
    const docs = await this.model.find({ projectId, organizationId }).select('name').lean().exec();
    return docs.map((doc) => ({ id: String(doc._id), name: doc.name }));
  }

  async listSummaryByProject(
    projectId: string,
    organizationId: string,
    updatedAfter?: Date,
  ): Promise<ScreenRecord[]> {
    // The list view needs only the identifying fields. Dependency diagnostics are read per
    // screen (copybook-dependencies); sending them for every program made large projects slow.
    const docs = await this.model
      .find({ projectId, organizationId, ...(updatedAfter ? { updatedAt: { $gt: updatedAfter } } : {}) })
      .select('organizationId projectId name sourceType status inputReference sizeBytes createdBy createdAt updatedAt dependencyStatus')
      .sort({ createdAt: -1 })
      .lean()
      .exec();
    return docs.map((doc) => ({
      id: String(doc._id),
      organizationId: doc.organizationId?.toString() ?? '',
      projectId: doc.projectId?.toString() ?? '',
      name: doc.name,
      sourceType: doc.sourceType,
      status: doc.status,
      inputReference: doc.inputReference,
      sizeBytes: doc.sizeBytes,
      createdBy: doc.createdBy?.toString() ?? '',
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      dependencyStatus: doc.dependencyStatus,
    }) as ScreenRecord);
  }

  async updateStatus(id: string, organizationId: string, status: ScreenStatus): Promise<void> {
    await this.model.updateOne({ _id: id, organizationId }, { $set: { status } }).exec();
  }

  async listStuckProcessing(updatedBefore: Date, afterId?: string, limit = 100): Promise<ScreenRecord[]> {
    const docs = await this.model
      .find({
        status: ScreenStatus.PROCESSING,
        updatedAt: { $lte: updatedBefore },
        ...(afterId && Types.ObjectId.isValid(afterId) ? { _id: { $gt: afterId } } : {}),
      })
      .sort({ _id: 1 })
      .limit(limit)
      .exec();
    return docs.map((doc) => this.map(doc));
  }

  async updateDependencyDiagnostics(
    id: string,
    organizationId: string,
    diagnostics: ScreenDependencyDiagnostics,
  ): Promise<void> {
    await this.model
      .updateOne(
        { _id: id, organizationId },
        {
          $set: {
            dependencyStatus: diagnostics.status,
            dependencies: diagnostics.dependencies,
            dependencyAnalyzedAt: diagnostics.analyzedAt,
          },
        },
      )
      .exec();
  }

  async bulkUpdateDependencyDiagnostics(
    updates: Array<{ id: string; organizationId: string; diagnostics: ScreenDependencyDiagnostics }>,
  ): Promise<void> {
    if (updates.length === 0) return;
    const ops = updates.map((item) => ({
      updateOne: {
        filter: { _id: item.id, organizationId: item.organizationId },
        update: {
          $set: {
            dependencyStatus: item.diagnostics.status,
            dependencies: item.diagnostics.dependencies,
            dependencyAnalyzedAt: item.diagnostics.analyzedAt,
          },
        },
      },
    }));
    await this.model.bulkWrite(ops, { ordered: false });
  }

  async delete(id: string): Promise<void> {
    let screen: ScreenDocument | null = null;
    if (Types.ObjectId.isValid(id)) {
      screen = await this.model.findById(id).exec();
    }
    if (!screen) {
      screen = await this.model.findOne({ $or: [{ name: id }, { inputReference: id }] }).exec();
    }
    if (screen) {
      await this.model
        .deleteMany({
          $or: [
            { _id: screen._id },
            { name: screen.name },
            { inputReference: screen.inputReference },
          ],
        })
        .exec();
    } else {
      const deleteConditions: Record<string, unknown>[] = [{ name: id }, { inputReference: id }];
      if (Types.ObjectId.isValid(id)) {
        deleteConditions.push({ _id: id });
      }
      await this.model.deleteMany({ $or: deleteConditions }).exec();
    }
  }

  private map(doc: ScreenDocument): ScreenRecord {
    return {
      id: doc.id,
      organizationId: doc.organizationId?.toString() ?? '',
      projectId: doc.projectId?.toString() ?? '',
      name: doc.name,
      sourceType: doc.sourceType,
      status: doc.status,
      inputReference: doc.inputReference,
      sizeBytes: doc.sizeBytes,
      createdBy: doc.createdBy?.toString() ?? '',
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      dependencyStatus: doc.dependencyStatus,
      dependencies: doc.dependencies,
      dependencyAnalyzedAt: doc.dependencyAnalyzedAt,
    };
  }
}
