import { ContractBillingService } from '../../crm/application/contract-billing.service';
import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import type JSZipType from 'jszip';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require('jszip') as typeof JSZipType;
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { DataMigrationService, SUPPORTED_DATA_EXTENSIONS } from '../../data-migration/application/data-migration.service';
import type { DataMigrationDatasetRecord } from '../../data-migration/domain/data-migration.types';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ProjectService } from '../../projects/application/project.service';
import { ConversionType } from '../../projects/domain/project.types';
import { ScreenService } from '../../screens/application/screen.service';
import { ScreenRecord, ScreenSourceType } from '../../screens/domain/screen.types';
import { analyzeBundle } from '../domain/copybook-dependency-resolver';
import { expandZipArchives } from './source-archive.util';
import { UploadSessionService } from './upload-session.service';
import { getConversionUploadLimits } from '../../../config/conversion-limits';

export interface UploadedSourceFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}

export interface UploadConversionSourceResult {
  inputReference: string;
  files: { name: string; sizeBytes: number }[];
  screens: ScreenRecord[];
  /** ZIP entries skipped because they are not source files for this project's conversion type. */
  ignoredEntries: string[];
  /** Optional legacy data files extracted/classified when classifyDataFiles=true for COBOL projects. */
  dataDatasets?: DataMigrationDatasetRecord[];
  /** Non-blocking notice of legacy data files seen in the uploaded bundle. */
  detectedDataEntries?: string[];
}

const ALLOWED_EXTENSIONS: Record<ConversionType, string[]> = {
  [ConversionType.BMS_DSPF_TO_REACT]: ['.bms', '.dspf'],
  [ConversionType.BMS_DSPF_TO_FRONTEND]: ['.bms', '.dspf'],
  [ConversionType.COBOL_TO_JAVA]: ['.cbl', '.cob', '.cpy'],
};

/** Extensions that create a real Screen record — copybooks (.cpy) are supporting
 * files only, never a screen/program on their own. */
const SCREEN_SOURCE_TYPE_BY_EXTENSION: Record<string, ScreenSourceType> = {
  '.bms': ScreenSourceType.BMS,
  '.dspf': ScreenSourceType.DSPF,
  '.cob': ScreenSourceType.COBOL,
  '.cbl': ScreenSourceType.COBOL,
};

/** Permission held by Conversion Staff who work on a partner's projects. */
const PARTNER_FILES_PERMISSION = 'partner_project.manage_files';

@Injectable()
export class UploadConversionSourceService {
  private readonly logger = new Logger(UploadConversionSourceService.name);

  constructor(
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly organizationContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    private readonly projects: ProjectService,
    private readonly screenService: ScreenService,
    @Inject(AUDIT_REPOSITORY) private readonly audit: AuditRepository,
    private readonly effectivePermissions: EffectivePermissionsService,
    @Optional() private readonly dataMigration?: DataMigrationService,
    @Optional() private readonly uploadSessions?: UploadSessionService,
    @Optional() private readonly contractBilling?: ContractBillingService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async execute(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    uploads: UploadedSourceFile[],
    options?: {
      classifyDataFiles?: boolean;
      sessionId?: string;
      batchId?: string;
      idempotencyKey?: string;
      deferDependencyAnalysis?: boolean;
    },
  ): Promise<UploadConversionSourceResult> {
    if (!uploads || uploads.length === 0) {
      throw new BadRequestException({
        code: 'NO_FILES_UPLOADED',
        message: 'At least one file is required',
      });
    }
    const { maxFilesPerRequest, maxFileBytes } = getConversionUploadLimits(this.config);
    if (uploads.length > maxFilesPerRequest) {
      throw new BadRequestException({
        code: 'MAX_FILES_EXCEEDED',
        message: `Upload up to ${maxFilesPerRequest} files per request. You selected ${uploads.length}.`,
        details: { maxFiles: maxFilesPerRequest },
      });
    }
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const [, project, existingBatchResult] = await Promise.all([
      this.contractBilling?.assertProjectAction(projectId, organization.id, 'SOURCE_UPLOAD') ??
        Promise.resolve(),
      this.projects.getForOrganization(projectId, organization.id),
      options?.sessionId && options?.idempotencyKey && this.uploadSessions
        ? this.uploadSessions.findBatchResponse<UploadConversionSourceResult>(
            options.sessionId,
            projectId,
            options.idempotencyKey,
          )
        : Promise.resolve(null),
    ]);
    const allowedExtensions = ALLOWED_EXTENSIONS[project.conversionType];

    if (existingBatchResult) {
      return existingBatchResult;
    }

    // If caller opted into mixed-bundle classification on COBOL_TO_JAVA projects, separate
    // optional legacy datasets (.txt/.dat/.csv) from source uploads without blocking source conversion.
    let sourceUploads = uploads;
    const dataCandidateUploads: UploadedSourceFile[] = [];
    if (options?.classifyDataFiles && project.conversionType === ConversionType.COBOL_TO_JAVA) {
      const filteredSources: UploadedSourceFile[] = [];
      for (const upload of uploads) {
        const ext = path.extname(upload.originalname).toLowerCase();
        if (SUPPORTED_DATA_EXTENSIONS.includes(ext)) {
          dataCandidateUploads.push(upload);
          continue;
        }
        if (ext === '.zip') {
          try {
            const archive = await JSZip.loadAsync(upload.buffer);
            const entries = Object.values(archive.files).filter((e) => !e.dir);
            const hasSourceEntry = entries.some((e) =>
              allowedExtensions.includes(path.extname(e.name).toLowerCase()),
            );
            const dataZipEntries = entries.filter((e) => {
              const b = path.posix.basename(e.name.replace(/\\/g, '/'));
              return !e.name.includes('__MACOSX/') && !b.startsWith('.') && SUPPORTED_DATA_EXTENSIONS.includes(path.extname(b).toLowerCase());
            });
            for (const dEntry of dataZipEntries) {
              const buf = await dEntry.async('nodebuffer');
              if (buf.length > 0) {
                dataCandidateUploads.push({
                  originalname: path.posix.basename(dEntry.name.replace(/\\/g, '/')),
                  buffer: buf,
                  size: buf.length,
                });
              }
            }
            if (hasSourceEntry || dataZipEntries.length === 0) {
              filteredSources.push(upload);
            }
            continue;
          } catch {
            // Let expandZipArchives surface INVALID_ARCHIVE consistently
          }
        }
        filteredSources.push(upload);
      }
      sourceUploads = filteredSources;
    }

    if (sourceUploads.length === 0 && dataCandidateUploads.length > 0 && this.dataMigration) {
      const dataResult = await this.dataMigration.uploadDatasets(
        userId,
        organizationHeader,
        projectId,
        dataCandidateUploads,
      );
      const responsePayload: UploadConversionSourceResult = {
        inputReference: `data-migration/${project.id}/raw`,
        files: [],
        screens: [],
        ignoredEntries: dataResult.ignoredEntries,
        dataDatasets: dataResult.datasets,
        detectedDataEntries: dataResult.datasets.map((d) => d.fileName),
      };
      if (options?.sessionId && options.idempotencyKey && this.uploadSessions) {
        await this.uploadSessions.recordBatchSuccess(
          options.sessionId,
          project.id,
          {
            batchId: options.batchId || options.idempotencyKey,
            idempotencyKey: options.idempotencyKey,
            status: 'COMPLETED',
            uploadedFileNames: uploads.map((f) => path.basename(f.originalname)),
            fileNames: [],
            receivedAt: new Date(),
            responseSnapshot: responsePayload,
          },
          new Map(),
          'COMPLETED',
        );
      }
      return responsePayload;
    }

    // A .zip is replaced by the supported source files inside it before any other check, so
    // archives get exactly the same per-file validation as individually selected files.
    const { files, ignored } = await expandZipArchives(sourceUploads, allowedExtensions, {
      maxEntries: maxFilesPerRequest,
      maxFileBytes,
      maxTotalBytes: maxFileBytes * 4,
    });
    for (const file of files) {
      if (file.size === 0 || file.buffer.length === 0) {
        throw new BadRequestException({
          code: 'EMPTY_FILE',
          message: `File "${file.originalname}" is empty (0 bytes)`,
        });
      }
    }
    for (const file of files) {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!allowedExtensions.includes(ext)) {
        throw new BadRequestException({
          code: 'UNSUPPORTED_SOURCE_FILE_TYPE',
          message: `File "${file.originalname}" has unsupported extension "${ext}" for this project's conversion type`,
        });
      }
    }

    // Files are stored flat by basename (see storage.writeFiles below), so two different local
    // files sharing a basename (e.g. picked from two different subfolders) would silently
    // overwrite one another on disk — and any dependency analysis run against the original
    // upload list would then disagree with what actually landed in storage. Reject up front
    // instead of guessing which one should "win".
    const namesSeen = new Map<string, string>();
    for (const file of files) {
      const key = file.originalname.toLowerCase();
      if (namesSeen.has(key)) {
        throw new BadRequestException({
          code: 'DUPLICATE_FILE_NAME',
          message: `Duplicate file name "${file.originalname}" detected in the upload list (typically from different subdirectories). ALSM stores source files by name for dependency analysis. Please select the source directory directly (e.g., app/cbl, app/cpy, or app/bms) or remove duplicate files.`,
        });
      }
      namesSeen.set(key, file.originalname);
    }
    const finalFiles = files;

    const inputReference = await this.storage.writeFiles(
      `sources/${project.id}`,
      finalFiles.map((file) => ({ relativePath: file.originalname, content: file.buffer })),
    );

    // Async session mode: persist files + batch receipt now, defer Screen upserts, dependency
    // analysis and audit to the background upload-processing worker on finalize.
    if (options?.sessionId && options?.idempotencyKey && options?.deferDependencyAnalysis && this.uploadSessions) {
      let dataDatasets: DataMigrationDatasetRecord[] | undefined;
      if (dataCandidateUploads.length > 0 && this.dataMigration) {
        const ingested = await this.dataMigration.uploadDatasets(
          userId,
          organizationHeader,
          project.id,
          dataCandidateUploads,
        );
        dataDatasets = ingested.datasets;
      }

      const detectedDataEntries =
        project.conversionType === ConversionType.COBOL_TO_JAVA
          ? [
              ...(dataDatasets?.map((d) => d.fileName) ?? []),
              ...ignored.filter((entry) => SUPPORTED_DATA_EXTENSIONS.includes(path.extname(entry).toLowerCase())),
            ]
          : [];

      const deferredPayload: UploadConversionSourceResult = {
        inputReference,
        files: finalFiles.map((file) => ({ name: file.originalname, sizeBytes: file.size })),
        screens: [],
        ignoredEntries: ignored,
        ...(dataDatasets ? { dataDatasets } : {}),
        ...(detectedDataEntries.length > 0 ? { detectedDataEntries } : {}),
      };

      await this.uploadSessions.recordBatchSuccess(
        options.sessionId,
        project.id,
        {
          batchId: options.batchId || options.idempotencyKey,
          idempotencyKey: options.idempotencyKey,
          status: 'COMPLETED',
          inputReference,
          uploadedFileNames: uploads.map((f) => path.basename(f.originalname)),
          fileNames: finalFiles.map((f) => f.originalname),
          receivedAt: new Date(),
          responseSnapshot: deferredPayload,
        },
        new Map(),
        'UPLOADED',
      );

      return deferredPayload;
    }

    // Check existing screens for this project to avoid redundant duplicate records
    let existingScreens: ScreenRecord[] = [];
    try {
      const listed = await this.screenService.list(userId, organizationHeader, project.id);
      existingScreens = Array.isArray(listed) ? listed : [];
    } catch {
      existingScreens = [];
    }
    const safeScreens = Array.isArray(existingScreens) ? existingScreens : [];
    const existingByName = new Map(safeScreens.map((s) => [s.name.toLowerCase(), s]));

    // Copybooks (.cpy) are supporting files only — they never become a screen of
    // their own, but they do share this same inputReference bundle so the COBOL
    // adapter can still resolve COPY statements against them later.
    const screens: ScreenRecord[] = [];
    const bulkInputs: Array<{
      organizationId: string;
      projectId: string;
      name: string;
      sourceType: ScreenSourceType;
      inputReference: string;
      sizeBytes: number;
      createdBy: string;
      uploadSessionId?: string;
    }> = [];
    for (const file of finalFiles) {
      const ext = path.extname(file.originalname).toLowerCase();
      const sourceType = SCREEN_SOURCE_TYPE_BY_EXTENSION[ext];
      if (!sourceType) continue;
      const existing = existingByName.get(file.originalname.toLowerCase());
      if (existing) {
        screens.push(existing);
      } else {
        bulkInputs.push({
          organizationId: organization.id,
          projectId: project.id,
          name: file.originalname,
          sourceType,
          inputReference,
          sizeBytes: file.size,
          createdBy: userId,
          ...(options?.sessionId ? { uploadSessionId: options.sessionId } : {}),
        });
      }
    }

    if (bulkInputs.length > 0) {
      if (typeof this.screenService.bulkUpsertForUpload === 'function') {
        const bulkResult = await this.screenService.bulkUpsertForUpload(bulkInputs);
        screens.push(...bulkResult.screens);
      } else {
        for (const item of bulkInputs) {
          screens.push(
            await this.screenService.create(item.organizationId, item.projectId, item.createdBy, {
              name: item.name,
              sourceType: item.sourceType,
              inputReference: item.inputReference,
              sizeBytes: item.sizeBytes,
            }),
          );
        }
      }
    }

    // Copybook Dependency Resolver: analyze all project files (across all upload batches)
    // unless deferred to session finalization so intermediate batches don't produce false
    // MISSING_DEPENDENCY diagnostics before copybooks arrive.
    if (project.conversionType === ConversionType.COBOL_TO_JAVA && !options?.deferDependencyAnalysis) {
      const allProjectFiles: { name: string; content: string }[] = [];
      const projectSourcesDir = this.storage.resolvePath(`sources/${project.id}`);
      const collectFilesAsync = async (dir: string): Promise<void> => {
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        await Promise.all(
          entries.map(async (entry) => {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              await collectFilesAsync(fullPath);
            } else if (entry.isFile()) {
              try {
                allProjectFiles.push({
                  name: entry.name,
                  content: await fs.promises.readFile(fullPath, 'utf8'),
                });
              } catch {
                // ignore unreadable
              }
            }
          }),
        );
      };
      await collectFilesAsync(projectSourcesDir);
      if (allProjectFiles.length === 0) {
        allProjectFiles.push(
          ...finalFiles.map((file) => ({ name: file.originalname, content: file.buffer.toString('utf8') })),
        );
      }

      const analysis = analyzeBundle(allProjectFiles);
      const analyzedAt = new Date();
      let allScreens: ScreenRecord[] = [];
      try {
        const res = await this.screenService.list(userId, organization.id, project.id);
        allScreens = Array.isArray(res) && res.length > 0 ? res : screens;
      } catch {
        allScreens = screens;
      }
      const diagnosticUpdates: Array<{
        id: string;
        organizationId: string;
        diagnostics: { status: any; dependencies: any; analyzedAt: Date };
      }> = [];
      for (const sc of allScreens) {
        const programAnalysis = analysis.get(sc.name);
        if (!programAnalysis) continue;
        diagnosticUpdates.push({
          id: sc.id,
          organizationId: organization.id,
          diagnostics: {
            status: programAnalysis.status,
            dependencies: programAnalysis.dependencies,
            analyzedAt,
          },
        });
        const matched = screens.find((s) => s.id === sc.id);
        if (matched) {
          matched.dependencyStatus = programAnalysis.status;
          matched.dependencies = programAnalysis.dependencies;
          matched.dependencyAnalyzedAt = analyzedAt;
        }
      }
      if (diagnosticUpdates.length > 0) {
        if (typeof this.screenService.bulkRecordDependencyDiagnostics === 'function') {
          await this.screenService.bulkRecordDependencyDiagnostics(diagnosticUpdates);
        } else {
          for (const u of diagnosticUpdates) {
            await this.screenService.recordDependencyDiagnostics(
              u.organizationId,
              u.id,
              u.diagnostics,
            );
          }
        }
      }
    }

    await this.recordUploadAudit(userId, organization.id, project.id, finalFiles.length, screens.length);

    let dataDatasets: DataMigrationDatasetRecord[] | undefined;
    if (dataCandidateUploads.length > 0 && this.dataMigration) {
      const ingested = await this.dataMigration.uploadDatasets(
        userId,
        organizationHeader,
        project.id,
        dataCandidateUploads,
      );
      dataDatasets = ingested.datasets;
    }

    const detectedDataEntries =
      project.conversionType === ConversionType.COBOL_TO_JAVA
        ? [
            ...(dataDatasets?.map((d) => d.fileName) ?? []),
            ...ignored.filter((entry) => SUPPORTED_DATA_EXTENSIONS.includes(path.extname(entry).toLowerCase())),
          ]
        : [];

    const responsePayload: UploadConversionSourceResult = {
      inputReference,
      files: finalFiles.map((file) => ({ name: file.originalname, sizeBytes: file.size })),
      screens,
      ignoredEntries: ignored,
      ...(dataDatasets ? { dataDatasets } : {}),
      ...(detectedDataEntries.length > 0 ? { detectedDataEntries } : {}),
    };

    if (options?.sessionId && options?.idempotencyKey && this.uploadSessions) {
      const screenIdByName = new Map(screens.map((s) => [s.name.toLowerCase(), s.id]));
      await this.uploadSessions.recordBatchSuccess(
        options.sessionId,
        project.id,
        {
          batchId: options.batchId || options.idempotencyKey,
          idempotencyKey: options.idempotencyKey,
          status: 'COMPLETED',
          inputReference,
          uploadedFileNames: uploads.map((f) => path.basename(f.originalname)),
          fileNames: finalFiles.map((f) => f.originalname),
          receivedAt: new Date(),
          responseSnapshot: responsePayload,
        },
        screenIdByName,
        options.deferDependencyAnalysis ? 'UPLOADED' : 'COMPLETED',
      );
    }

    return responsePayload;
  }

  /**
   * Audit trail for a successful upload. Staff who hold partner_project.manage_files are
   * uploading on a partner's behalf (PARTNER_PROJECT_FILES_UPLOADED); any other member's own
   * upload is recorded as CONVERSION_SOURCES_UPLOADED. Only reached after the files and
   * screens exist, so a failed upload never leaves an entry. The upload itself already
   * happened, so an audit-store failure is logged rather than turned into a failed request.
   */
  private async recordUploadAudit(
    userId: string,
    organizationId: string,
    projectId: string,
    fileCount: number,
    screenCount: number,
  ): Promise<void> {
    try {
      const permissions = await this.effectivePermissions.getEffectivePermissions(userId);
      await this.audit.append({
        actorUserId: userId,
        organizationId,
        action: permissions.includes(PARTNER_FILES_PERMISSION)
          ? 'PARTNER_PROJECT_FILES_UPLOADED'
          : 'CONVERSION_SOURCES_UPLOADED',
        resourceType: 'PROJECT',
        resourceId: projectId,
        metadata: { fileCount: String(fileCount), screenCount: String(screenCount) },
      });
    } catch (error) {
      this.logger.error(`Failed to record upload audit for project ${projectId}: ${String(error)}`);
    }
  }
}
