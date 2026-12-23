import { ContractBillingService } from '../../crm/application/contract-billing.service';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Model, Types } from 'mongoose';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ProjectService } from '../../projects/application/project.service';
import { ConversionType } from '../../projects/domain/project.types';
import { ScreenService } from '../../screens/application/screen.service';
import { ScreenRecord } from '../../screens/domain/screen.types';
import { mapFilesConcurrently } from '../../../shared/utils/map-files-concurrently';
import { analyzeBundle } from '../domain/copybook-dependency-resolver';
import { getConversionUploadLimits } from '../../../config/conversion-limits';
import {
  UploadSession,
  UploadSessionBatchEntry,
  UploadSessionDocument,
  UploadSessionFileStatus,
  UploadSessionManifestEntry,
  UploadSessionStatus,
} from '../infrastructure/upload-session.schema';

export interface CreateUploadSessionFileInput {
  clientFileId: string;
  fileName: string;
  relativePath?: string;
  sizeBytes: number;
}

export interface UploadSessionSummary {
  totalFiles: number;
  transferred: number;
  queued: number;
  processing: number;
  ready: number;
  failed: number;
  cancelled: number;
  transferCompleted: boolean;
  processingCompleted: boolean;
  transferPercent: number;
  processingPercent: number;
}

export interface UploadSessionView {
  sessionId: string;
  maxFilesPerRequest: number;
  projectId: string;
  organizationId: string;
  conversionType: ConversionType;
  status: UploadSessionStatus;
  summary: UploadSessionSummary;
  manifest: UploadSessionManifestEntry[];
  batches: Array<{
    batchId: string;
    idempotencyKey: string;
    status: 'COMPLETED' | 'FAILED';
    fileNames: string[];
    receivedAt: Date;
  }>;
  finalizedAt?: Date;
  lastError?: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadProcessingDispatcher {
  enqueueFinalize(sessionId: string, projectId: string, organizationId: string, userId: string): Promise<boolean>;
}

export const UPLOAD_PROCESSING_DISPATCHER = Symbol('UPLOAD_PROCESSING_DISPATCHER');

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class UploadSessionService {
  private readonly logger = new Logger(UploadSessionService.name);

  constructor(
    @InjectModel(UploadSession.name) private readonly sessionModel: Model<UploadSessionDocument>,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    private readonly projects: ProjectService,
    private readonly screenService: ScreenService,
    @Optional() @Inject(UPLOAD_PROCESSING_DISPATCHER) private readonly dispatcher?: UploadProcessingDispatcher,
    @Optional() private readonly contractBilling?: ContractBillingService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async createSession(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    files: CreateUploadSessionFileInput[],
  ): Promise<UploadSessionView> {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestException({
        code: 'EMPTY_UPLOAD_MANIFEST',
        message: 'Upload session requires at least one file in manifest',
      });
    }
    const { maxFilesPerSession } = getConversionUploadLimits(this.config);
    if (files.length > maxFilesPerSession) {
      throw new BadRequestException({
        code: 'MAX_UPLOAD_FILES_PER_SESSION_EXCEEDED',
        message: `Select up to ${maxFilesPerSession} files per upload session. You selected ${files.length}.`,
        details: { maxFiles: maxFilesPerSession },
      });
    }
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    await this.contractBilling?.assertProjectAction(projectId, organization.id, 'SOURCE_UPLOAD');

    const sessionId = randomUUID();
    const manifest: UploadSessionManifestEntry[] = files.map((f) => ({
      clientFileId: f.clientFileId,
      fileName: path.basename(f.fileName),
      relativePath: f.relativePath,
      sizeBytes: Number.isFinite(f.sizeBytes) ? Math.max(0, f.sizeBytes) : 0,
      status: 'QUEUED',
    }));

    const doc = await this.sessionModel.create({
      sessionId,
      organizationId: new Types.ObjectId(organization.id),
      projectId: new Types.ObjectId(project.id),
      createdBy: new Types.ObjectId(userId),
      conversionType: project.conversionType,
      status: 'INITIATED',
      manifest,
      batches: [],
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    });

    return this.toView(doc);
  }

  async getSession(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    sessionId: string,
  ): Promise<UploadSessionView> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const doc = await this.sessionModel
      .findOne({ sessionId, projectId: new Types.ObjectId(projectId), organizationId: new Types.ObjectId(organization.id) })
      .exec();
    if (!doc) {
      throw new NotFoundException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'Upload session was not found',
      });
    }
    return this.toView(doc);
  }

  async getActiveSession(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<UploadSessionView | null> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const activeDoc = await this.sessionModel
      .findOne({
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organization.id),
        status: { $in: ['INITIATED', 'UPLOADING', 'PROCESSING'] },
      })
      .sort({ updatedAt: -1 })
      .exec();
    if (activeDoc) {
      return this.toView(activeDoc);
    }
    const recentThreshold = new Date(Date.now() - 10 * 60 * 1000);
    const recentDoc = await this.sessionModel
      .findOne({
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organization.id),
        status: { $in: ['FINALIZED', 'PARTIAL_FAILED'] },
        updatedAt: { $gte: recentThreshold },
      })
      .sort({ updatedAt: -1 })
      .exec();
    return recentDoc ? this.toView(recentDoc) : null;
  }

  async findBatchResponse<T>(
    sessionId: string,
    projectId: string,
    idempotencyKey: string,
  ): Promise<T | null> {
    const doc = await this.sessionModel
      .findOne(
        {
          sessionId,
          projectId: new Types.ObjectId(projectId),
          'batches.idempotencyKey': idempotencyKey,
        },
        { batches: { $elemMatch: { idempotencyKey } } },
      )
      .lean()
      .exec();
    const matched = doc?.batches?.[0];
    if (!matched || matched.status !== 'COMPLETED') return null;
    return matched.responseSnapshot ? (matched.responseSnapshot as T) : null;
  }

  private async updateSessionWithCas(
    filter: Record<string, unknown>,
    mutator: (doc: UploadSessionDocument) => Record<string, unknown> | null,
    maxRetries = 6,
  ): Promise<UploadSessionDocument | null> {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const doc = await this.sessionModel.findOne(filter).exec();
      if (!doc) return null;

      const patch = mutator(doc);
      if (patch === null) return doc;

      const expectedVersion = typeof doc.__v === 'number' ? doc.__v : 0;
      const updated = await this.sessionModel
        .findOneAndUpdate(
          { _id: doc._id, __v: expectedVersion },
          {
            ...patch,
            $inc: { __v: 1 },
          },
          { new: true },
        )
        .exec();

      if (updated) return updated;

      if (attempt < maxRetries - 1) {
        const delayMs = 10 * (attempt + 1) + Math.floor(Math.random() * 15);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw new ConflictException({
      code: 'UPLOAD_SESSION_CONCURRENCY_CONFLICT',
      message: 'Upload session was modified concurrently; please retry.',
    });
  }

  async recordBatchSuccess(
    sessionId: string,
    projectId: string,
    batch: UploadSessionBatchEntry,
    screenIdByName: Map<string, string>,
    fileStatus: UploadSessionFileStatus = 'UPLOADED',
  ): Promise<void> {
    const projectObjId = new Types.ObjectId(projectId);
    const uploadedFileNames = batch.uploadedFileNames ?? batch.fileNames;

    // Fast-path atomic partial update for deferred async batches (no screenId mapping needed yet):
    // avoids downloading or rewriting the full 1,000-entry manifest and eliminates CAS contention
    // across concurrent batches.
    if (screenIdByName.size === 0 && uploadedFileNames.length > 0) {
      const atomicRes = await this.sessionModel
        .updateOne(
          {
            sessionId,
            projectId: projectObjId,
            status: { $ne: 'CANCELLED' },
            'batches.idempotencyKey': { $ne: batch.idempotencyKey },
          },
          {
            $push: { batches: batch },
            $set: {
              'manifest.$[item].status': fileStatus,
              'manifest.$[item].batchId': batch.batchId,
            },
            $unset: {
              'manifest.$[item].errorCode': '',
              'manifest.$[item].errorMessage': '',
            },
            $inc: { __v: 1 },
          },
          {
            arrayFilters: [
              {
                'item.fileName': { $in: uploadedFileNames },
                'item.status': { $nin: ['COMPLETED', 'PROCESSING'] },
              },
            ],
          },
        )
        .exec();

      if (atomicRes.matchedCount > 0) {
        await this.sessionModel
          .updateOne(
            { sessionId, projectId: projectObjId, status: 'INITIATED' },
            { $set: { status: 'UPLOADING' }, $inc: { __v: 1 } },
          )
          .exec();
        return;
      }

      const state = await this.sessionModel
        .findOne(
          { sessionId, projectId: projectObjId },
          { status: 1, batches: { $elemMatch: { idempotencyKey: batch.idempotencyKey } } },
        )
        .lean()
        .exec();
      if (!state) return;
      if (state.status === 'CANCELLED') {
        throw new ConflictException({
          code: 'UPLOAD_SESSION_CANCELLED',
          message: 'Cannot record batch on a cancelled upload session',
        });
      }
      if (state.batches && state.batches.length > 0) {
        return;
      }
    }

    const batchNames = new Set(uploadedFileNames.map((n) => n.toLowerCase()));
    await this.updateSessionWithCas(
      { sessionId, projectId: new Types.ObjectId(projectId) },
      (doc) => {
        if (doc.status === 'CANCELLED') {
          throw new ConflictException({
            code: 'UPLOAD_SESSION_CANCELLED',
            message: 'Cannot record batch on a cancelled upload session',
          });
        }
        const alreadyRecorded = doc.batches.some((b) => b.idempotencyKey === batch.idempotencyKey);
        let manifestChanged = false;
        const nextManifest = doc.manifest.map((entry) => {
          const lower = entry.fileName.toLowerCase();
          if (!batchNames.has(lower)) return entry;
          const nextScreenId = screenIdByName.get(lower) ?? entry.screenId;
          // Preserve COMPLETED/PROCESSING if finalization already advanced this entry
          const nextStatus =
            entry.status === 'COMPLETED' || entry.status === 'PROCESSING'
              ? entry.status
              : fileStatus;
          if (
            entry.status === nextStatus &&
            entry.batchId === batch.batchId &&
            entry.screenId === nextScreenId &&
            entry.errorCode === undefined &&
            entry.errorMessage === undefined
          ) {
            return entry;
          }
          manifestChanged = true;
          return {
            ...entry,
            status: nextStatus,
            batchId: batch.batchId,
            screenId: nextScreenId,
            errorCode: undefined,
            errorMessage: undefined,
          };
        });

        const nextStatus = doc.status === 'INITIATED' ? 'UPLOADING' : doc.status;
        if (alreadyRecorded && !manifestChanged && nextStatus === doc.status) {
          return null;
        }

        const nextBatches = alreadyRecorded ? doc.batches : [...doc.batches, batch];
        return {
          $set: {
            batches: nextBatches,
            manifest: nextManifest,
            ...(nextStatus !== doc.status ? { status: nextStatus } : {}),
          },
        };
      },
    );
  }

  async recordBatchFailure(
    sessionId: string,
    projectId: string,
    batchId: string,
    fileNames: string[],
    errorCode: string,
    errorMessage: string,
    status: 'UPLOAD_FAILED' | 'PARSE_FAILED' = 'UPLOAD_FAILED',
  ): Promise<void> {
    const failedNames = new Set(fileNames.map((n) => n.toLowerCase()));
    await this.updateSessionWithCas(
      { sessionId, projectId: new Types.ObjectId(projectId) },
      (doc) => {
        if (doc.status === 'CANCELLED' || doc.status === 'FINALIZED') {
          return null;
        }
        const nextManifest = doc.manifest.map((entry) => {
          if (!failedNames.has(entry.fileName.toLowerCase())) return entry;
          return {
            ...entry,
            status,
            batchId,
            errorCode,
            errorMessage,
          };
        });
        return {
          $set: {
            manifest: nextManifest,
            status: 'PARTIAL_FAILED',
            lastError: errorMessage,
          },
        };
      },
    );
  }

  async finalizeSession(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    sessionId: string,
  ): Promise<UploadSessionView> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const doc = await this.sessionModel
      .findOne({
        sessionId,
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organization.id),
      })
      .exec();
    if (!doc) {
      throw new NotFoundException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'Upload session was not found',
      });
    }

    if (doc.status === 'FINALIZED' || doc.status === 'CANCELLED') {
      return this.toView(doc);
    }

    if (doc.manifest.some((entry) => entry.status === 'QUEUED')) {
      throw new ConflictException({
        code: 'UPLOAD_SESSION_INCOMPLETE',
        message: 'Cannot finalize upload session while files are still queued',
      });
    }

    const processingDoc = await this.updateSessionWithCas(
      {
        sessionId,
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organization.id),
      },
      (current) => {
        if (current.status === 'FINALIZED' || current.status === 'CANCELLED') {
          return null;
        }
        if (current.manifest.some((entry) => entry.status === 'QUEUED')) {
          throw new ConflictException({
            code: 'UPLOAD_SESSION_INCOMPLETE',
            message: 'Cannot finalize upload session while files are still queued',
          });
        }
        const nextManifest = current.manifest.map((entry) =>
          entry.status === 'UPLOADED' ? { ...entry, status: 'PROCESSING' } : entry,
        );
        return {
          $set: {
            status: 'PROCESSING',
            manifest: nextManifest,
          },
        };
      },
    );
    if (processingDoc && (processingDoc.status === 'FINALIZED' || processingDoc.status === 'CANCELLED')) {
      return this.toView(processingDoc);
    }

    let queuedInWorker = false;
    if (this.dispatcher) {
      try {
        queuedInWorker = await this.dispatcher.enqueueFinalize(
          sessionId,
          projectId,
          organization.id,
          userId,
        );
      } catch (err) {
        this.logger.warn(`Upload queue unavailable for session ${sessionId}, running bounded inline processing: ${String(err)}`);
        queuedInWorker = false;
      }
    }
    if (queuedInWorker) {
      return this.toView(processingDoc ?? doc);
    }

    await this.processSessionBackground(sessionId, projectId, organization.id, userId);
    const updated = await this.sessionModel.findOne({ sessionId }).exec();
    return this.toView(updated ?? processingDoc ?? doc);
  }

  async processSessionBackground(
    sessionId: string,
    projectId: string,
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const doc = await this.sessionModel
      .findOne({
        sessionId,
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organizationId),
      })
      .exec();
    if (!doc || doc.status === 'CANCELLED' || doc.status === 'FINALIZED') {
      return;
    }

    // 1. Upsert screen records in bounded chunks for all uploaded program files
    const sourceFiles = new Map<string, { name: string; inputReference: string; sizeBytes: number }>();
    const manifestByName = new Map(doc.manifest.map((entry) => [entry.fileName.toLowerCase(), entry]));
    for (const b of doc.batches) {
      if (b.status !== 'COMPLETED' || !b.inputReference) continue;
      const snapshot = b.responseSnapshot as { files?: Array<{ name: string; sizeBytes: number }> } | undefined;
      const sizes = new Map(snapshot?.files?.map((file) => [file.name.toLowerCase(), file.sizeBytes]));
      for (const fname of b.fileNames) {
        const key = fname.toLowerCase();
        const manifestEntry = manifestByName.get(key);
        if (manifestEntry?.status === 'UPLOAD_FAILED' || manifestEntry?.status === 'CANCELLED') continue;
        sourceFiles.set(key, {
          name: fname,
          inputReference: b.inputReference,
          sizeBytes: sizes.get(key) ?? manifestEntry?.sizeBytes ?? 0,
        });
      }
    }

    // Keep support for older manifests without a persisted source-file receipt.
    for (const [key, entry] of manifestByName) {
      if (sourceFiles.has(key) || !['UPLOADED', 'PROCESSING', 'COMPLETED'].includes(entry.status)) continue;
      sourceFiles.set(key, { name: entry.fileName, inputReference: `sources/${projectId}`, sizeBytes: entry.sizeBytes });
    }

    const existingScreens = await this.listScreenNames(userId, organizationId, projectId);
    const existingByName = new Map(existingScreens.map((s) => [s.name.toLowerCase(), s]));
    const screenIdByName = new Map(existingScreens.map((s) => [s.name.toLowerCase(), s.id]));

    const SCREEN_EXT_MAP: Record<string, string> = {
      '.bms': 'BMS',
      '.dspf': 'DSPF',
      '.cob': 'COBOL',
      '.cbl': 'COBOL',
    };
    const toUpsert: Array<{
      organizationId: string;
      projectId: string;
      name: string;
      sourceType: any;
      inputReference: string;
      sizeBytes: number;
      createdBy: string;
      uploadSessionId: string;
    }> = [];

    // Batch receipts describe the source files actually persisted, including files
    // extracted from archives. The manifest tracks the original client uploads.
    for (const entry of sourceFiles.values()) {
      const ext = path.extname(entry.name).toLowerCase();
      const sourceType = SCREEN_EXT_MAP[ext];
      if (!sourceType) continue;
      if (existingByName.has(entry.name.toLowerCase())) continue;
      toUpsert.push({
        organizationId,
        projectId,
        name: entry.name,
        sourceType,
        inputReference: entry.inputReference,
        sizeBytes: entry.sizeBytes,
        createdBy: userId,
        uploadSessionId: sessionId,
      });
    }

    // Chunks hold distinct file names, so they can be written concurrently; one round trip per
    // chunk in sequence made large uploads (hundreds of programs) wait several seconds.
    const CHUNK_SIZE = 100;
    const CHUNK_CONCURRENCY = 4;
    const chunks: (typeof toUpsert)[] = [];
    for (let i = 0; i < toUpsert.length; i += CHUNK_SIZE) chunks.push(toUpsert.slice(i, i + CHUNK_SIZE));
    for (let i = 0; i < chunks.length; i += CHUNK_CONCURRENCY) {
      await Promise.all(
        chunks.slice(i, i + CHUNK_CONCURRENCY).map(async (chunk) => {
          if (typeof this.screenService.bulkUpsertForUpload === 'function') {
            const res = await this.screenService.bulkUpsertForUpload(chunk);
            for (const sc of res.screens) {
              screenIdByName.set(sc.name.toLowerCase(), sc.id);
            }
          } else {
            for (const item of chunk) {
              const sc = await this.screenService.create(item.organizationId, item.projectId, item.createdBy, {
                name: item.name,
                sourceType: item.sourceType,
                inputReference: item.inputReference,
                sizeBytes: item.sizeBytes,
              });
              screenIdByName.set(sc.name.toLowerCase(), sc.id);
            }
          }
        }),
      );
    }

    // 2. For COBOL projects, run project-wide dependency analysis once after all batches arrived
    if (doc.conversionType === ConversionType.COBOL_TO_JAVA) {
      await this.runCobolDependencyAnalysis(sessionId, projectId, organizationId, userId, screenIdByName);
      return;
    }

    // 3. For BMS/DSPF projects, finalize manifest and attach screenIds
    await this.updateSessionWithCas(
      {
        sessionId,
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organizationId),
      },
      (current) => {
        if (current.status === 'CANCELLED') return null;
        const nextManifest = current.manifest.map((entry) => {
          const sid = screenIdByName.get(entry.fileName.toLowerCase()) ?? entry.screenId;
          const nextStatus =
            entry.status === 'UPLOADED' || entry.status === 'PROCESSING'
              ? 'COMPLETED'
              : entry.status;
          return { ...entry, screenId: sid, status: nextStatus };
        });
        const hasFailed = nextManifest.some(
          (entry) => entry.status === 'UPLOAD_FAILED' || entry.status === 'PARSE_FAILED',
        );
        return {
          $set: {
            manifest: nextManifest,
            status: hasFailed ? 'PARTIAL_FAILED' : 'FINALIZED',
            finalizedAt: new Date(),
          },
        };
      },
    );
  }

  async cancelSession(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    sessionId: string,
  ): Promise<UploadSessionView> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const updated = await this.updateSessionWithCas(
      {
        sessionId,
        projectId: new Types.ObjectId(projectId),
        organizationId: new Types.ObjectId(organization.id),
      },
      (doc) => {
        if (doc.status === 'CANCELLED' || doc.status === 'FINALIZED') {
          return null;
        }
        const nextManifest = doc.manifest.map((entry) =>
          entry.status === 'QUEUED' || entry.status === 'UPLOAD_FAILED'
            ? { ...entry, status: 'CANCELLED' }
            : entry,
        );
        return {
          $set: {
            manifest: nextManifest,
            status: 'CANCELLED',
          },
        };
      },
    );
    if (!updated) {
      throw new NotFoundException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'Upload session was not found',
      });
    }
    return this.toView(updated);
  }

  /**
   * Builds the complete COBOL dependency index across all uploaded batches and eligible
   * existing project sources, then updates every project screen in a single bulk write.
   */
  /** Id and name of the project's screens; only these two fields are needed during upload processing. */
  private async listScreenNames(
    userId: string,
    organizationId: string,
    projectId: string,
  ): Promise<Array<{ id: string; name: string }>> {
    try {
      if (typeof this.screenService.listNames === 'function') {
        return await this.screenService.listNames(organizationId, projectId);
      }
      const listed = await this.screenService.list(userId, organizationId, projectId);
      return Array.isArray(listed) ? listed.map((s) => ({ id: s.id, name: s.name })) : [];
    } catch {
      return [];
    }
  }

  async runCobolDependencyAnalysis(
    sessionId: string | undefined,
    projectId: string,
    organizationId: string,
    userId: string,
    screenIdByName?: Map<string, string>,
  ): Promise<void> {
    const filePaths: Array<{ name: string; fullPath: string }> = [];
    const seenNames = new Set<string>();
    const projectSourcesDir = this.storage.resolvePath(`sources/${projectId}`);
    const collectPathsAsync = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await collectPathsAsync(fullPath);
        } else if (entry.isFile()) {
          const lower = entry.name.toLowerCase();
          if (seenNames.has(lower)) continue;
          seenNames.add(lower);
          filePaths.push({ name: entry.name, fullPath });
        }
      }
    };
    await collectPathsAsync(projectSourcesDir);

    const readResults = await mapFilesConcurrently(filePaths, async ({ name, fullPath }) => {
      try {
        return { name, content: await fs.promises.readFile(fullPath, 'utf8') };
      } catch {
        return null;
      }
    });
    const allProjectFiles = readResults.filter((r): r is { name: string; content: string } => r !== null);

    const allScreens = await this.listScreenNames(userId, organizationId, projectId);

    if (allProjectFiles.length > 0 && allScreens.length > 0) {
      const analysis = analyzeBundle(allProjectFiles);
      const analyzedAt = new Date();
      const updates: Array<{
        id: string;
        organizationId: string;
        diagnostics: { status: any; dependencies: any; analyzedAt: Date };
      }> = [];
      for (const sc of allScreens) {
        const programAnalysis = analysis.get(sc.name);
        if (!programAnalysis) continue;
        updates.push({
          id: sc.id,
          organizationId,
          diagnostics: {
            status: programAnalysis.status,
            dependencies: programAnalysis.dependencies,
            analyzedAt,
          },
        });
      }
      if (updates.length > 0) {
        await this.screenService.bulkRecordDependencyDiagnostics(updates);
      }
    }

    if (sessionId) {
      await this.updateSessionWithCas({ sessionId }, (doc) => {
        if (doc.status === 'CANCELLED') return null;
        const nextManifest = doc.manifest.map((entry) => {
          const sid = screenIdByName?.get(entry.fileName.toLowerCase()) ?? entry.screenId;
          const nextStatus =
            entry.status === 'UPLOADED' || entry.status === 'PROCESSING'
              ? 'COMPLETED'
              : entry.status;
          return { ...entry, screenId: sid, status: nextStatus };
        });
        const hasFailed = nextManifest.some(
          (entry) => entry.status === 'UPLOAD_FAILED' || entry.status === 'PARSE_FAILED',
        );
        return {
          $set: {
            manifest: nextManifest,
            status: hasFailed ? 'PARTIAL_FAILED' : 'FINALIZED',
            finalizedAt: new Date(),
          },
        };
      });
    }
  }

  async listStaleProcessingSessions(updatedBefore: Date): Promise<UploadSessionDocument[]> {
    return this.sessionModel
      .find({
        status: 'PROCESSING',
        updatedAt: { $lte: updatedBefore },
      })
      .limit(50)
      .exec();
  }

  private computeSummary(manifest: UploadSessionManifestEntry[]): UploadSessionSummary {
    const totalFiles = manifest.length;
    let queued = 0;
    let processing = 0;
    let ready = 0;
    let failed = 0;
    let cancelled = 0;
    let transferred = 0;
    for (const entry of manifest) {
      if (entry.status === 'QUEUED') queued++;
      else if (entry.status === 'UPLOADED') transferred++;
      else if (entry.status === 'PROCESSING') {
        transferred++;
        processing++;
      } else if (entry.status === 'COMPLETED') {
        transferred++;
        ready++;
      } else if (entry.status === 'UPLOAD_FAILED') failed++;
      else if (entry.status === 'PARSE_FAILED') {
        transferred++;
        failed++;
      } else if (entry.status === 'CANCELLED') cancelled++;
    }
    const effectiveTotal = Math.max(1, totalFiles);
    return {
      totalFiles,
      transferred,
      queued,
      processing,
      ready,
      failed,
      cancelled,
      transferCompleted: totalFiles > 0 && queued === 0,
      processingCompleted: totalFiles > 0 && queued === 0 && processing === 0 && transferred === ready + failed,
      transferPercent: Math.min(100, Math.round((transferred / effectiveTotal) * 100)),
      processingPercent: Math.min(100, Math.round(((ready + failed) / effectiveTotal) * 100)),
    };
  }

  private toView(doc: UploadSessionDocument): UploadSessionView {
    return {
      sessionId: doc.sessionId,
      maxFilesPerRequest: getConversionUploadLimits(this.config).maxFilesPerRequest,
      projectId: doc.projectId.toString(),
      organizationId: doc.organizationId.toString(),
      conversionType: doc.conversionType,
      status: doc.status,
      summary: this.computeSummary(doc.manifest),
      manifest: doc.manifest,
      batches: doc.batches.map((b) => ({
        batchId: b.batchId,
        idempotencyKey: b.idempotencyKey,
        status: b.status,
        fileNames: b.fileNames,
        receivedAt: b.receivedAt,
      })),
      finalizedAt: doc.finalizedAt,
      lastError: doc.lastError,
      expiresAt: doc.expiresAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
