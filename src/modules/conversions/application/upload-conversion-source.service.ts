import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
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

const MAX_FILE_BYTES = Number(process.env.MAX_UPLOAD_FILE_SIZE_MB || 50) * 1024 * 1024;
const MAX_FILES_PER_UPLOAD = Number(process.env.MAX_UPLOAD_FILES_PER_REQUEST || 1000);
/** Upper bound for everything a single upload may expand to (guards against zip bombs). */
const MAX_TOTAL_BYTES = MAX_FILE_BYTES * 4;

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
  ) {}

  async execute(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    uploads: UploadedSourceFile[],
    options?: { classifyDataFiles?: boolean },
  ): Promise<UploadConversionSourceResult> {
    if (!uploads || uploads.length === 0) {
      throw new BadRequestException({
        code: 'NO_FILES_UPLOADED',
        message: 'At least one file is required',
      });
    }
    const maxFilesAllowed = Number(process.env.MAX_UPLOAD_FILES_PER_REQUEST || 300);
    if (uploads.length > maxFilesAllowed) {
      throw new BadRequestException({
        code: 'MAX_FILES_EXCEEDED',
        message: `Number of uploaded files (${uploads.length}) exceeds the maximum allowed limit (${maxFilesAllowed} files). Please select the exact source code directory or compress them into a .zip archive.`,
      });
    }
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    this.authorization.require(organization, userId, [
      OrganizationRole.OWNER,
      OrganizationRole.ADMIN,
      OrganizationRole.MEMBER,
    ]);
    const project = await this.projects.getForOrganization(projectId, organization.id);
    const allowedExtensions = ALLOWED_EXTENSIONS[project.conversionType];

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
      return {
        inputReference: `data-migration/${project.id}/raw`,
        files: [],
        screens: [],
        ignoredEntries: dataResult.ignoredEntries,
        dataDatasets: dataResult.datasets,
        detectedDataEntries: dataResult.datasets.map((d) => d.fileName),
      };
    }

    // A .zip is replaced by the supported source files inside it before any other check, so
    // archives get exactly the same per-file validation as individually selected files.
    const { files, ignored } = await expandZipArchives(sourceUploads, allowedExtensions, {
      maxEntries: MAX_FILES_PER_UPLOAD,
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_BYTES,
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
    for (const file of finalFiles) {
      const ext = path.extname(file.originalname).toLowerCase();
      const sourceType = SCREEN_SOURCE_TYPE_BY_EXTENSION[ext];
      if (!sourceType) continue;
      const existing = existingByName.get(file.originalname.toLowerCase());
      if (existing) {
        screens.push(existing);
      } else {
        screens.push(
          await this.screenService.create(organization.id, project.id, userId, {
            name: file.originalname,
            sourceType,
            inputReference,
            sizeBytes: file.size,
          }),
        );
      }
    }

    // Copybook Dependency Resolver: analyze all project files (across all upload batches)
    // so programs and copybooks uploaded in separate folders/batches still resolve one another.
    if (project.conversionType === ConversionType.COBOL_TO_JAVA) {
      const allProjectFiles: { name: string; content: string }[] = [];
      const projectSourcesDir = this.storage.resolvePath(`sources/${project.id}`);
      if (fs.existsSync(projectSourcesDir)) {
        const collectFiles = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) collectFiles(fullPath);
            else if (entry.isFile()) {
              try {
                allProjectFiles.push({
                  name: entry.name,
                  content: fs.readFileSync(fullPath, 'utf8'),
                });
              } catch {
                // ignore unreadable
              }
            }
          }
        };
        collectFiles(projectSourcesDir);
      }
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
      for (const sc of allScreens) {
        const programAnalysis = analysis.get(sc.name);
        if (!programAnalysis) continue;
        await this.screenService.recordDependencyDiagnostics(organization.id, sc.id, {
          status: programAnalysis.status,
          dependencies: programAnalysis.dependencies,
          analyzedAt,
        });
        const matched = screens.find((s) => s.id === sc.id);
        if (matched) {
          matched.dependencyStatus = programAnalysis.status;
          matched.dependencies = programAnalysis.dependencies;
          matched.dependencyAnalyzedAt = analyzedAt;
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

    return {
      inputReference,
      files: finalFiles.map((file) => ({ name: file.originalname, sizeBytes: file.size })),
      screens,
      ignoredEntries: ignored,
      ...(dataDatasets ? { dataDatasets } : {}),
      ...(detectedDataEntries.length > 0 ? { detectedDataEntries } : {}),
    };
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
