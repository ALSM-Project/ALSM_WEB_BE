import { ContractBillingService } from '../../crm/application/contract-billing.service';
import {
  BadRequestException,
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

export interface UploadSessionView {
  sessionId: string;
  maxFilesPerRequest: number;
  projectId: string;
  organizationId: string;
  conversionType: ConversionType;
  status: UploadSessionStatus;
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

  async findBatchResponse<T>(
    sessionId: string,
    projectId: string,
    idempotencyKey: string,
  ): Promise<T | null> {
    const doc = await this.sessionModel
      .findOne({
        sessionId,
        projectId: new Types.ObjectId(projectId),
        'batches.idempotencyKey': idempotencyKey,
      })
      .exec();
    const matched = doc?.batches.find((b) => b.idempotencyKey === idempotencyKey && b.status === 'COMPLETED');
    return matched?.responseSnapshot ? (matched.responseSnapshot as T) : null;
  }

  async recordBatchSuccess(
    sessionId: string,
    projectId: string,
    batch: UploadSessionBatchEntry,
    screenIdByName: Map<string, string>,
    fileStatus: UploadSessionFileStatus = 'UPLOADED',
  ): Promise<void> {
    const doc = await this.sessionModel
      .findOne({ sessionId, projectId: new Types.ObjectId(projectId) })
      .exec();
    if (!doc) return;

    const alreadyRecorded = doc.batches.some((b) => b.idempotencyKey === batch.idempotencyKey);
    if (!alreadyRecorded) {
      doc.batches.push(batch);
    }

    const batchNames = new Set(batch.fileNames.map((n) => n.toLowerCase()));
    doc.manifest = doc.manifest.map((entry) => {
      const lower = entry.fileName.toLowerCase();
      if (!batchNames.has(lower)) return entry;
      return {
        ...entry,
        status: fileStatus,
        batchId: batch.batchId,
        screenId: screenIdByName.get(lower) ?? entry.screenId,
        errorCode: undefined,
        errorMessage: undefined,
      };
    });

    if (doc.status === 'INITIATED') {
      doc.status = 'UPLOADING';
    }
    doc.markModified('manifest');
    doc.markModified('batches');
    await doc.save();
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
    const doc = await this.sessionModel
      .findOne({ sessionId, projectId: new Types.ObjectId(projectId) })
      .exec();
    if (!doc) return;

    const failedNames = new Set(fileNames.map((n) => n.toLowerCase()));
    doc.manifest = doc.manifest.map((entry) => {
      if (!failedNames.has(entry.fileName.toLowerCase())) return entry;
      return {
        ...entry,
        status,
        batchId,
        errorCode,
        errorMessage,
      };
    });
    doc.status = 'PARTIAL_FAILED';
    doc.lastError = errorMessage;
    doc.markModified('manifest');
    await doc.save();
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

    if (doc.conversionType === ConversionType.COBOL_TO_JAVA) {
      doc.status = 'PROCESSING';
      doc.manifest = doc.manifest.map((entry) =>
        entry.status === 'UPLOADED' ? { ...entry, status: 'PROCESSING' } : entry,
      );
      doc.markModified('manifest');
      await doc.save();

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
          this.logger.warn(`Upload queue unavailable for session ${sessionId}, running bounded inline analysis: ${String(err)}`);
          queuedInWorker = false;
        }
      }
      if (!queuedInWorker) {
        await this.runCobolDependencyAnalysis(sessionId, projectId, organization.id, userId);
      }
      const updated = await this.sessionModel.findOne({ sessionId }).exec();
      return this.toView(updated ?? doc);
    }

    // BMS / DSPF requires no cross-file copybook dependency resolution
    doc.manifest = doc.manifest.map((entry) =>
      entry.status === 'UPLOADED' || entry.status === 'PROCESSING'
        ? { ...entry, status: 'COMPLETED' }
        : entry,
    );
    const hasFailed = doc.manifest.some(
      (entry) => entry.status === 'UPLOAD_FAILED' || entry.status === 'PARSE_FAILED',
    );
    doc.status = hasFailed ? 'PARTIAL_FAILED' : 'FINALIZED';
    doc.finalizedAt = new Date();
    doc.markModified('manifest');
    await doc.save();
    return this.toView(doc);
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

    doc.manifest = doc.manifest.map((entry) =>
      entry.status === 'QUEUED' || entry.status === 'UPLOAD_FAILED'
        ? { ...entry, status: 'CANCELLED' }
        : entry,
    );
    doc.status = 'CANCELLED';
    doc.markModified('manifest');
    await doc.save();
    return this.toView(doc);
  }

  /**
   * Builds the complete COBOL dependency index across all uploaded batches and eligible
   * existing project sources, then updates every project screen in a single bulk write.
   */
  async runCobolDependencyAnalysis(
    sessionId: string | undefined,
    projectId: string,
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const allProjectFiles: { name: string; content: string }[] = [];
    const seenNames = new Set<string>();
    const projectSourcesDir = this.storage.resolvePath(`sources/${projectId}`);
    if (fs.existsSync(projectSourcesDir)) {
      const collectFiles = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) collectFiles(fullPath);
          else if (entry.isFile()) {
            const lower = entry.name.toLowerCase();
            if (seenNames.has(lower)) continue;
            try {
              allProjectFiles.push({
                name: entry.name,
                content: fs.readFileSync(fullPath, 'utf8'),
              });
              seenNames.add(lower);
            } catch {
              // ignore unreadable
            }
          }
        }
      };
      collectFiles(projectSourcesDir);
    }

    let allScreens: ScreenRecord[] = [];
    try {
      const listed = await this.screenService.list(userId, organizationId, projectId);
      allScreens = Array.isArray(listed) ? listed : [];
    } catch {
      allScreens = [];
    }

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
      const doc = await this.sessionModel.findOne({ sessionId }).exec();
      if (doc) {
        doc.manifest = doc.manifest.map((entry) =>
          entry.status === 'UPLOADED' || entry.status === 'PROCESSING'
            ? { ...entry, status: 'COMPLETED' }
            : entry,
        );
        const hasFailed = doc.manifest.some(
          (entry) => entry.status === 'UPLOAD_FAILED' || entry.status === 'PARSE_FAILED',
        );
        doc.status = hasFailed ? 'PARTIAL_FAILED' : 'FINALIZED';
        doc.finalizedAt = new Date();
        doc.markModified('manifest');
        await doc.save();
      }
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

  private toView(doc: UploadSessionDocument): UploadSessionView {
    return {
      sessionId: doc.sessionId,
      maxFilesPerRequest: getConversionUploadLimits(this.config).maxFilesPerRequest,
      projectId: doc.projectId.toString(),
      organizationId: doc.organizationId.toString(),
      conversionType: doc.conversionType,
      status: doc.status,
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
