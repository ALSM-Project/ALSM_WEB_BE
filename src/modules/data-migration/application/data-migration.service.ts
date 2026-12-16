import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type JSZipType from 'jszip';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require('jszip') as typeof JSZipType;
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { UsageService } from '../../billing/application/usage.service';
import { ConversionProjectAccessService } from '../../conversions/application/conversion-project-access.service';
import { OrganizationAuthorizationService } from '../../organizations/application/organization-authorization.service';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { OrganizationRole } from '../../organizations/domain/organization.types';
import { ConversionType, PROJECT_REPOSITORY, ProjectRepository } from '../../projects/domain/project.types';
import { EffectivePermissionsService } from '../../rbac/application/effective-permissions.service';
import {
  DATA_MIGRATION_DATASET_REPOSITORY,
  DATA_MIGRATION_JOB_REPOSITORY,
  DATA_MIGRATION_QUEUE,
  CopybookLayout,
  DataMigrationDatasetRecord,
  DataMigrationDatasetRepository,
  DataMigrationDatasetStatus,
  DataMigrationJobRecord,
  DataMigrationJobRepository,
  DataMigrationJobStatus,
  DataMigrationQueueHealth,
  DataMigrationQueuePort,
  DatasetMappingConfig,
  DuplicatePolicy,
  ImportManifest,
  MaskedPreviewRow,
  ReconciliationReport,
  RecordFormatMode,
  TargetTableSchema,
  ValidationSummary,
} from '../domain/data-migration.types';
import { MongoDataMigrationDatasetRepository } from '../infrastructure/mongo-data-migration.repository';
import { CobolCopybookParserService } from './cobol-copybook-parser.service';
import { DataMigrationTransformerService, sanitizeLegacyRejectionReport } from './data-migration-transformer.service';
import { PostgresConnectionConfig, PostgresImportReconcileService } from './postgres-import-reconcile.service';
import { RecordParserValidatorService } from './record-parser-validator.service';
import { TargetSchemaIntrospectorService } from './target-schema-introspector.service';
import { ContractBillingService } from '../../crm/application/contract-billing.service';
import { isManagedWork } from '../../crm/domain/contract-entitlement';

export interface UploadedDataFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}

export const SUPPORTED_DATA_EXTENSIONS = ['.txt', '.dat', '.csv'];
const MAX_DATA_ARCHIVE_ENTRIES = 200;
/** Source files that feed copybook parsing and table introspection. */
const SOURCE_CONTEXT_FILE = /\.(cpy|cbl|cob|java|sql)$/i;
const MAX_DATA_FILE_BYTES = 50 * 1024 * 1024;
const MAX_DATA_TOTAL_BYTES = 200 * 1024 * 1024;
const TRIAL_MAX_DATASET_BYTES = 256 * 1024;
const TRIAL_PREVIEW_ROW_CAP = 50;

export type ProjectMigrationOverallState =
  | 'NO_DATA'
  | 'SKIPPED'
  | 'PENDING_MAPPING'
  | 'READY_TO_TRANSFORM'
  | 'TRANSFORMING'
  | 'DATA_PREPARED'
  | 'FAILED';

export interface ProjectDataMigrationOverview {
  projectId: string;
  conversionType: ConversionType;
  skipped: boolean;
  skippedAt?: Date;
  isTrial: boolean;
  trialRestrictions: {
    previewOnly: boolean;
    maxDatasetBytes: number;
    maxPreviewRows: number;
    exportAndImportDisabled: boolean;
  };
  overallState: ProjectMigrationOverallState;
  copybooks: ReturnType<CobolCopybookParserService['parseSourceFiles']>;
  targetTables: TargetTableSchema[];
  datasets: DataMigrationDatasetRecord[];
  jobs: DataMigrationJobRecord[];
  manifest?: ImportManifest;
  lastReconciliationReport?: ReconciliationReport;
}

@Injectable()
export class DataMigrationService {
  private readonly logger = new Logger(DataMigrationService.name);

  constructor(
    @Inject(DATA_MIGRATION_DATASET_REPOSITORY)
    private readonly datasets: DataMigrationDatasetRepository,
    @Inject(DATA_MIGRATION_JOB_REPOSITORY)
    private readonly jobs: DataMigrationJobRepository,
    @Inject(DATA_MIGRATION_QUEUE)
    private readonly queue: DataMigrationQueuePort,
    @Inject(PROJECT_REPOSITORY)
    private readonly projects: ProjectRepository,
    @Inject(STORAGE_PORT)
    private readonly storage: StoragePort,
    @Inject(AUDIT_REPOSITORY)
    private readonly audit: AuditRepository,
    private readonly orgContext: OrganizationContextService,
    private readonly authorization: OrganizationAuthorizationService,
    private readonly projectAccess: ConversionProjectAccessService,
    private readonly copybookParser: CobolCopybookParserService,
    private readonly introspector: TargetSchemaIntrospectorService,
    private readonly validator: RecordParserValidatorService,
    private readonly pgReconcile: PostgresImportReconcileService,
    @Optional() private readonly usage?: UsageService,
    @Optional() private readonly permissions?: EffectivePermissionsService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly contracts?: ContractBillingService,
  ) {}

  private async resolveContext(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    requireWrite = false,
    operation?: 'UPLOAD' | 'PROCESS',
  ) {
    const organization = await this.orgContext.resolve(userId, organizationHeader, projectId);
    await this.projectAccess.requireAssignment(userId, organization.id, projectId);

    const project = await this.projects.findById(projectId, organization.id);
    if (!project) {
      throw new NotFoundException({ code: 'PROJECT_NOT_FOUND', message: 'Project was not found' });
    }
    if (project.conversionType !== ConversionType.COBOL_TO_JAVA) {
      throw new BadRequestException({
        code: 'DATA_MIGRATION_COBOL_ONLY',
        message: 'VSAM-to-PostgreSQL data migration is only available for COBOL-to-Java projects',
      });
    }

    if (requireWrite) {
      const perms = this.permissions
        ? await this.permissions.getEffectivePermissions(userId).catch(() => [])
        : [];
      const isInternalStaff =
        perms.includes('partner_project.manage_files') ||
        perms.includes('conversion_result.export') ||
        perms.includes('data_migration.transform');
      if (!isInternalStaff) {
        this.authorization.require(organization, userId, [
          OrganizationRole.OWNER,
          OrganizationRole.ADMIN,
          OrganizationRole.MEMBER,
        ]);
        if (operation === 'PROCESS' && isManagedWork(organization, project)) {
          throw new ForbiddenException({
            code: 'MANAGED_SERVICE_STAFF_ONLY',
            message: 'Data migration of a managed project is performed by ALSM staff',
          });
        }
      }
      if (operation) {
        await this.contracts?.assertProjectAction(
          projectId,
          organization.id,
          operation === 'UPLOAD' ? 'SOURCE_UPLOAD' : 'CONVERSION_START',
        );
      }
    }

    return { organization, project };
  }

  private async isTrialOrganization(userId: string, organizationId: string, orgStatus?: string): Promise<boolean> {
    if (this.usage) {
      try {
        const stats = await this.usage.getUsageStats(userId, organizationId);
        return stats.plan.tier === 'TRIAL' || (stats.plan.tier === 'STARTER' && orgStatus === 'TRIAL');
      } catch {
        // fallback below
      }
    }
    return orgStatus === 'TRIAL';
  }

  private assertNotTrialMutation(isTrial: boolean, actionLabel: string): void {
    if (isTrial) {
      throw new ForbiddenException({
        code: 'TRIAL_DATA_MIGRATION_RESTRICTED',
        message: `${actionLabel} is unavailable on Free/Trial plans (sample validation preview only). Upgrade to an Enterprise or Contract plan to transform, export, or import VSAM data.`,
      });
    }
  }

  /**
   * Parsing every COBOL source and introspecting converted tables costs ~200 ms for a few
   * hundred files and blocks the event loop, and nearly every endpoint of this page needs it.
   * The result is cached per project and reused until a file under sources/ or conversions/
   * is added, removed, resized or modified (checked with stat only, no reads).
   * Callers must treat the returned copybooks and tables as read-only: they are shared.
   */
  private readonly sourceContextCache = new Map<
    string,
    { signature: string; value: { copybooks: CopybookLayout[]; targetTables: TargetTableSchema[] } }
  >();
  private static readonly SOURCE_CONTEXT_CACHE_LIMIT = 20;

  private loadProjectSourceAndTargetContext(projectId: string): {
    copybooks: CopybookLayout[];
    targetTables: TargetTableSchema[];
  } {
    const sourceDir = this.storage.resolvePath(`sources/${projectId}`);
    const conversionDir = this.storage.resolvePath(`conversions/${projectId}`);
    const signature = `${this.sourceTreeSignature(sourceDir)}|${this.sourceTreeSignature(conversionDir)}`;
    const cached = this.sourceContextCache.get(projectId);
    if (cached && cached.signature === signature) {
      // Re-insert to keep the most recently used projects at the end of the Map.
      this.sourceContextCache.delete(projectId);
      this.sourceContextCache.set(projectId, cached);
      return cached.value;
    }

    const value = this.parseProjectSourceAndTargetContext(sourceDir, conversionDir);
    this.sourceContextCache.delete(projectId);
    this.sourceContextCache.set(projectId, { signature, value });
    while (this.sourceContextCache.size > DataMigrationService.SOURCE_CONTEXT_CACHE_LIMIT) {
      const oldest = this.sourceContextCache.keys().next().value as string;
      this.sourceContextCache.delete(oldest);
    }
    return value;
  }

  private sourceTreeSignature(dir: string): string {
    if (!fs.existsSync(dir)) return 'none';
    const hash = createHash('sha1');
    const walk = (cur: string, relBase = '') => {
      const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(full, rel);
        else if (ent.isFile() && SOURCE_CONTEXT_FILE.test(ent.name)) {
          try {
            const st = fs.statSync(full);
            hash.update(`${rel}:${st.size}:${st.mtimeMs}\n`);
          } catch {
            // ignore unreadable
          }
        }
      }
    };
    walk(dir);
    return hash.digest('hex');
  }

  private parseProjectSourceAndTargetContext(sourceDir: string, conversionDir: string) {
    const sourceFiles = this.loadTextFiles(sourceDir);
    const convertedFiles = this.loadTextFiles(conversionDir);
    const copybooks = this.copybookParser.parseSourceFiles(sourceFiles);
    const introspected = this.introspector.introspectProjectTables(
      convertedFiles.map((f) => ({ relativePath: f.name, content: f.content })),
      copybooks,
      [...sourceFiles, ...convertedFiles].filter((file) => /(?:^|\/)V\d+(?:[._]\d+)*__[^/]+\.sql$/i.test(file.name)),
    );
    const targetTables =
      introspected.length > 0 ? introspected : this.introspector.getAllKnownVsamMappings();
    return { copybooks, targetTables };
  }

  async getOverview(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<ProjectDataMigrationOverview> {
    const { organization, project } = await this.resolveContext(userId, organizationHeader, projectId, false);
    const isTrial = await this.isTrialOrganization(
      userId,
      organization.id,
      organization.status,
    );
    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const rawDatasets = await this.datasets.listByProject(projectId, organization.id);

    // Refresh staleness checks on existing mappings
    const datasets: DataMigrationDatasetRecord[] = [];
    for (const ds of rawDatasets) {
      if (ds.mapping) {
        const staleness = this.introspector.evaluateMappingStaleness(ds.mapping, copybooks, targetTables);
        if (staleness.stale !== ds.mapping.stale || staleness.staleReason !== ds.mapping.staleReason) {
          const updatedMapping = { ...ds.mapping, stale: staleness.stale, staleReason: staleness.staleReason };
          const updated = await this.datasets.updateById(ds.id, organization.id, {
            mapping: updatedMapping,
            ...(staleness.stale ? { status: DataMigrationDatasetStatus.PENDING_MAPPING } : {}),
          });
          if (updated) {
            datasets.push(updated);
            continue;
          }
        }
      }
      datasets.push(ds);
    }

    const jobs = await this.jobs.listByProject(projectId, organization.id);
    const state =
      this.datasets instanceof MongoDataMigrationDatasetRepository
        ? await this.datasets.getProjectState(projectId, organization.id)
        : { skipped: false };

    let manifest: ImportManifest | undefined;
    const manifestRel =
      state.manifestRelativePath ?? `data-migration/${projectId}/import-manifest.json`;
    const manifestAbs = this.storage.resolvePath(manifestRel);
    if (fs.existsSync(manifestAbs)) {
      try {
        const candidate = JSON.parse(fs.readFileSync(manifestAbs, 'utf8')) as ImportManifest;
        if (this.manifestMatchesCurrentSchema(candidate, datasets, targetTables)) manifest = candidate;
      } catch {
        manifest = undefined;
      }
    }

    const overallState = this.computeOverallState(datasets, jobs, state.skipped);

    return {
      projectId,
      conversionType: project.conversionType,
      skipped: state.skipped,
      skippedAt: state.skippedAt,
      isTrial,
      trialRestrictions: {
        previewOnly: isTrial,
        maxDatasetBytes: TRIAL_MAX_DATASET_BYTES,
        maxPreviewRows: TRIAL_PREVIEW_ROW_CAP,
        exportAndImportDisabled: isTrial,
      },
      overallState,
      copybooks,
      targetTables,
      datasets,
      jobs,
      manifest,
      lastReconciliationReport: manifest ? state.lastReconciliationReport : undefined,
    };
  }

  private computeOverallState(
    datasets: DataMigrationDatasetRecord[],
    jobs: DataMigrationJobRecord[],
    skipped: boolean,
  ): ProjectMigrationOverallState {
    if (jobs.some((j) => j.status === DataMigrationJobStatus.QUEUED || j.status === DataMigrationJobStatus.PROCESSING)) {
      return 'TRANSFORMING';
    }
    if (datasets.length === 0) {
      return skipped ? 'SKIPPED' : 'NO_DATA';
    }
    if (datasets.some((d) => d.status === DataMigrationDatasetStatus.FAILED)) {
      return 'FAILED';
    }
    if (
      datasets.some(
        (d) =>
          d.status === DataMigrationDatasetStatus.UPLOADED ||
          d.status === DataMigrationDatasetStatus.PENDING_MAPPING ||
          d.mapping?.stale,
      )
    ) {
      return 'PENDING_MAPPING';
    }
    if (
      datasets.every(
        (d) =>
          d.status === DataMigrationDatasetStatus.DATA_PREPARED ||
          d.status === DataMigrationDatasetStatus.COMPLETED_WITH_REJECTIONS,
      )
    ) {
      return 'DATA_PREPARED';
    }
    return 'READY_TO_TRANSFORM';
  }

  async uploadDatasets(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    uploads: UploadedDataFile[],
  ): Promise<{ datasets: DataMigrationDatasetRecord[]; ignoredEntries: string[] }> {
    if (!uploads || uploads.length === 0) {
      throw new BadRequestException({ code: 'EMPTY_UPLOAD', message: 'Select at least one legacy dataset file or ZIP archive' });
    }

    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true, 'UPLOAD');
    const isTrial = await this.isTrialOrganization(
      userId,
      organization.id,
      organization.status,
    );

    const { expanded, ignored } = await this.expandDataUploads(uploads);
    if (expanded.length === 0) {
      throw new BadRequestException({
        code: 'NO_SUPPORTED_DATASETS',
        message: `No supported legacy dataset files (${SUPPORTED_DATA_EXTENSIONS.join(', ')}) found in upload`,
      });
    }

    if (isTrial) {
      if (expanded.length > 1 || expanded.some((f) => f.size > TRIAL_MAX_DATASET_BYTES)) {
        throw new ForbiddenException({
          code: 'TRIAL_DATA_MIGRATION_RESTRICTED',
          message: `Trial plans allow uploading 1 sample dataset up to ${Math.round(TRIAL_MAX_DATASET_BYTES / 1024)}KB for preview/validation only.`,
        });
      }
    }

    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const rawDir = this.storage.resolvePath(`data-migration/${projectId}/raw`);
    fs.mkdirSync(rawDir, { recursive: true });

    const createdDatasets: DataMigrationDatasetRecord[] = [];
    const existingList = await this.datasets.listByProject(projectId, organization.id);

    for (const file of expanded) {
      const safeBase = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!safeBase || safeBase.startsWith('.')) {
        throw new BadRequestException({ code: 'INVALID_FILE_NAME', message: `Invalid dataset file name "${file.originalname}"` });
      }
      const ext = path.extname(safeBase).toLowerCase();
      const sha256 = createHash('sha256').update(file.buffer).digest('hex');
      const storageRel = `data-migration/${projectId}/raw/${safeBase}`;
      const absPath = this.storage.resolvePath(storageRel);
      fs.writeFileSync(absPath, file.buffer);

      const sample = this.validator.detectFileSample(absPath, file.buffer.length);
      const suggested =
        sample.encodingStatus === 'UTF8_ASCII_OK'
          ? this.introspector.suggestMapping(
              safeBase,
              sample.detectedLineLength,
              sample.format,
              sample.csvHeaders,
              copybooks,
              targetTables,
            )
          : undefined;

      const initialStatus =
        sample.encodingStatus !== 'UTF8_ASCII_OK'
          ? DataMigrationDatasetStatus.FAILED
          : suggested && suggested.confidence === 'HIGH'
          ? DataMigrationDatasetStatus.MAPPED
          : DataMigrationDatasetStatus.PENDING_MAPPING;

      const existing = existingList.find((e) => e.fileName.toLowerCase() === safeBase.toLowerCase());
      if (existing) {
        const updated = await this.datasets.updateById(existing.id, organization.id, {
          storageRelativePath: storageRel,
          sizeBytes: file.buffer.length,
          sha256,
          status: initialStatus,
          detectedFormat: sample.format,
          detectedLineLength: sample.detectedLineLength,
          estimatedRecordCount: sample.estimatedRecordCount,
          mapping: suggested,
          validation: undefined,
          transformArtifact: undefined,
          errorCode: sample.encodingStatus !== 'UTF8_ASCII_OK' ? 'UNSUPPORTED_BINARY_OR_EBCDIC' : undefined,
          errorMessage: sample.diagnosticMessage,
          uploadedBy: userId,
        });
        if (updated) createdDatasets.push(updated);
      } else {
        const created = await this.datasets.create({
          organizationId: organization.id,
          projectId,
          fileName: safeBase,
          originalRelativePath: file.originalname,
          extension: ext,
          storageRelativePath: storageRel,
          sizeBytes: file.buffer.length,
          sha256,
          status: initialStatus,
          detectedFormat: sample.format,
          detectedLineLength: sample.detectedLineLength,
          estimatedRecordCount: sample.estimatedRecordCount,
          mapping: suggested,
          errorCode: sample.encodingStatus !== 'UTF8_ASCII_OK' ? 'UNSUPPORTED_BINARY_OR_EBCDIC' : undefined,
          errorMessage: sample.diagnosticMessage,
          uploadedBy: userId,
        });
        createdDatasets.push(created);
      }
    }

    if (this.datasets instanceof MongoDataMigrationDatasetRepository) {
      await this.datasets.upsertProjectState(projectId, organization.id, { skipped: false });
    }

    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DATA_MIGRATION_DATASETS_UPLOADED',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        datasetCount: String(createdDatasets.length),
        fileNames: createdDatasets.map((d) => d.fileName).join(', '),
      },
    });

    return { datasets: createdDatasets, ignoredEntries: ignored };
  }

  async updateDatasetMapping(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    datasetId: string,
    input: {
      copybookId: string;
      targetTableName: string;
      formatMode: RecordFormatMode;
      duplicatePolicy: DuplicatePolicy;
      allowTrimmedTrailingFiller?: boolean;
      fieldMappings?: DatasetMappingConfig['fieldMappings'];
    },
  ): Promise<DataMigrationDatasetRecord> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true, 'PROCESS');
    const dataset = await this.datasets.findById(datasetId, organization.id);
    if (!dataset || dataset.projectId !== projectId) {
      throw new NotFoundException({ code: 'DATASET_NOT_FOUND', message: 'Dataset not found' });
    }

    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const { mapping, table } = this.buildConfirmedMapping(dataset, input, userId, copybooks, targetTables);

    const updated = await this.datasets.updateById(dataset.id, organization.id, {
      mapping,
      status: DataMigrationDatasetStatus.MAPPED,
      validation: undefined,
      transformArtifact: undefined,
      errorCode: undefined,
      errorMessage: undefined,
    });

    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DATA_MIGRATION_MAPPING_CONFIRMED',
      resourceType: 'DATA_MIGRATION_DATASET',
      resourceId: dataset.id,
      metadata: {
        tableName: table.tableName,
        duplicatePolicy: input.duplicatePolicy,
      },
    });

    return updated!;
  }

  /**
   * Confirms every dataset's current (suggested or earlier confirmed) mapping in one request,
   * applying one duplicate-key policy. Same rules as updateDatasetMapping per dataset, but the
   * access check and source parsing run once, and the refreshed overview is returned so the
   * page does not need another round trip.
   */
  async confirmAllDatasetMappings(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    duplicatePolicy: DuplicatePolicy,
  ): Promise<{ updatedCount: number; overview: ProjectDataMigrationOverview }> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true, 'PROCESS');
    const all = await this.datasets.listByProject(projectId, organization.id);

    const unmapped = all.filter((d) => !d.mapping);
    if (unmapped.length > 0) {
      throw new BadRequestException({
        code: 'MAPPING_REQUIRED',
        message: `Please select a copybook & target table first for: ${unmapped.map((d) => d.fileName).join(', ')}`,
      });
    }

    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const toUpdate = all.filter(
      (d) =>
        d.status === DataMigrationDatasetStatus.PENDING_MAPPING ||
        d.status === DataMigrationDatasetStatus.UPLOADED ||
        this.introspector.evaluateMappingStaleness(d.mapping, copybooks, targetTables).stale ||
        d.mapping!.duplicatePolicy !== duplicatePolicy,
    );

    if (toUpdate.length > 0) {
      // Build every mapping first so one bad dataset fails the request before anything is saved.
      const planned = toUpdate.map((dataset) => {
        const current = dataset.mapping!;
        const { mapping, table } = this.buildConfirmedMapping(
          dataset,
          {
            copybookId: current.formatMode === 'CSV' ? 'CSV_HEADER' : current.copybookId,
            targetTableName: current.targetTableName,
            formatMode: current.formatMode,
            duplicatePolicy,
            allowTrimmedTrailingFiller: current.allowTrimmedTrailingFiller ?? true,
          },
          userId,
          copybooks,
          targetTables,
        );
        return { dataset, mapping, table };
      });

      await Promise.all(
        planned.map(({ dataset, mapping, table }) =>
          this.datasets
            .updateById(dataset.id, organization.id, {
              mapping,
              status: DataMigrationDatasetStatus.MAPPED,
              validation: undefined,
              transformArtifact: undefined,
              errorCode: undefined,
              errorMessage: undefined,
            })
            .then(() =>
              this.audit.append({
                actorUserId: userId,
                organizationId: organization.id,
                action: 'DATA_MIGRATION_MAPPING_CONFIRMED',
                resourceType: 'DATA_MIGRATION_DATASET',
                resourceId: dataset.id,
                metadata: { tableName: table.tableName, duplicatePolicy, batch: 'true' },
              }),
            ),
        ),
      );
    }

    const overview = await this.getOverview(userId, organizationHeader, projectId);
    return { updatedCount: toUpdate.length, overview };
  }

  private buildConfirmedMapping(
    dataset: DataMigrationDatasetRecord,
    input: {
      copybookId: string;
      targetTableName: string;
      formatMode: RecordFormatMode;
      duplicatePolicy: DuplicatePolicy;
      allowTrimmedTrailingFiller?: boolean;
      fieldMappings?: DatasetMappingConfig['fieldMappings'];
    },
    userId: string,
    copybooks: CopybookLayout[],
    targetTables: TargetTableSchema[],
  ): { mapping: DatasetMappingConfig; table: TargetTableSchema } {
    const table = targetTables.find((t) => t.tableName === input.targetTableName);
    if (!table) {
      throw new BadRequestException({
        code: 'TARGET_TABLE_NOT_FOUND',
        message: `Target table "${input.targetTableName}" does not exist in project schema`,
      });
    }

    let copybookName = 'CSV Column Header Layout';
    let copybookFingerprint = dataset.sha256.slice(0, 16);
    let fieldMappings = input.fieldMappings;

    if (input.formatMode !== 'CSV') {
      const cpy = copybooks.find((c) => c.id === input.copybookId);
      if (!cpy) {
        throw new BadRequestException({
          code: 'COPYBOOK_NOT_FOUND',
          message: `Copybook "${input.copybookId}" was not found in project sources`,
        });
      }
      copybookName = cpy.name;
      copybookFingerprint = cpy.fingerprint;
      if (!fieldMappings || fieldMappings.length === 0) {
        fieldMappings = this.introspector.buildFieldMappings(cpy, table);
      }
    } else if (!fieldMappings || fieldMappings.length === 0) {
      const absPath = this.storage.resolvePath(dataset.storageRelativePath);
      const sample = this.validator.detectFileSample(absPath, dataset.sizeBytes);
      fieldMappings = this.introspector.buildCsvFieldMappings(sample.csvHeaders ?? [], table);
    }

    const keyRules = fieldMappings.filter((rule) => table.primaryKeyColumns.includes(rule.targetColumnName) &&
      rule.transform !== 'CONSTANT_DEFAULT');
    if (keyRules.length !== table.primaryKeyColumns.length ||
        new Set(keyRules.map((rule) => rule.targetColumnName)).size !== keyRules.length ||
        new Set(keyRules.map((rule) => rule.sourceFieldName.toUpperCase())).size !== keyRules.length) {
      throw new BadRequestException({
        code: 'INVALID_PRIMARY_KEY_MAPPING',
        message: `Map each primary key column of "${table.tableName}" to a separate source field (${table.primaryKeyColumns.join(', ')}).`,
      });
    }

    const mapping: DatasetMappingConfig = {
      copybookId: input.copybookId,
      copybookName,
      copybookFingerprint,
      targetTableName: table.tableName,
      targetSchemaFingerprint: table.fingerprint,
      confidence: 'HIGH',
      stale: false,
      formatMode: input.formatMode,
      allowTrimmedTrailingFiller: input.allowTrimmedTrailingFiller ?? true,
      duplicatePolicy: input.duplicatePolicy,
      fieldMappings,
      confirmedByUserId: userId,
      confirmedAt: new Date(),
    };
    return { mapping, table };
  }

  async previewDataset(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    datasetId: string,
    maxRows = 20,
  ): Promise<{
    datasetId: string;
    fileName: string;
    rows: MaskedPreviewRow[];
    summary: ValidationSummary;
  }> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, false);
    const dataset = await this.datasets.findById(datasetId, organization.id);
    if (!dataset || dataset.projectId !== projectId) {
      throw new NotFoundException({ code: 'DATASET_NOT_FOUND', message: 'Dataset not found' });
    }
    if (!dataset.mapping) {
      throw new BadRequestException({
        code: 'MAPPING_REQUIRED',
        message: 'Confirm a copybook and target table mapping before previewing records',
      });
    }

    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const targetTable = targetTables.find((t) => t.tableName === dataset.mapping!.targetTableName);
    if (!targetTable) {
      throw new BadRequestException({ code: 'TARGET_TABLE_NOT_FOUND', message: 'Target table schema not found' });
    }
    const copybook =
      dataset.mapping.formatMode !== 'CSV'
        ? copybooks.find((c) => c.id === dataset.mapping!.copybookId)
        : undefined;

    const absPath = this.storage.resolvePath(dataset.storageRelativePath);
    const cap = Math.min(50, Math.max(1, maxRows));
    const { summary, previewRows } = await this.validator.validateDatasetFile({
      filePath: absPath,
      sizeBytes: dataset.sizeBytes,
      mapping: dataset.mapping,
      copybook,
      targetTable,
      maxPreviewRows: cap,
      rowCap: cap,
    });

    return {
      datasetId: dataset.id,
      fileName: dataset.fileName,
      rows: previewRows,
      summary,
    };
  }

  async validateDataset(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    datasetId: string,
  ): Promise<{ dataset: DataMigrationDatasetRecord; summary: ValidationSummary; previewRows: MaskedPreviewRow[] }> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, false);
    const isTrial = await this.isTrialOrganization(
      userId,
      organization.id,
      organization.status,
    );
    const dataset = await this.datasets.findById(datasetId, organization.id);
    if (!dataset || dataset.projectId !== projectId) {
      throw new NotFoundException({ code: 'DATASET_NOT_FOUND', message: 'Dataset not found' });
    }
    if (!dataset.mapping) {
      throw new BadRequestException({
        code: 'MAPPING_REQUIRED',
        message: 'Confirm a copybook and target table mapping before validating dataset',
      });
    }

    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const targetTable = targetTables.find((t) => t.tableName === dataset.mapping!.targetTableName);
    if (!targetTable) {
      throw new BadRequestException({ code: 'TARGET_TABLE_NOT_FOUND', message: 'Target table schema not found' });
    }
    const copybook =
      dataset.mapping.formatMode !== 'CSV'
        ? copybooks.find((c) => c.id === dataset.mapping!.copybookId)
        : undefined;

    const absPath = this.storage.resolvePath(dataset.storageRelativePath);
    const { summary, previewRows } = await this.validator.validateDatasetFile({
      filePath: absPath,
      sizeBytes: dataset.sizeBytes,
      mapping: dataset.mapping,
      copybook,
      targetTable,
      maxPreviewRows: 25,
      rowCap: isTrial ? TRIAL_PREVIEW_ROW_CAP : undefined,
    });

    const nextStatus = summary.passed
      ? DataMigrationDatasetStatus.VALIDATED
      : dataset.mapping.duplicatePolicy === 'REJECT_ON_CONFLICT'
      ? DataMigrationDatasetStatus.FAILED
      : DataMigrationDatasetStatus.VALIDATED;

    const updated = await this.datasets.updateById(dataset.id, organization.id, {
      status: nextStatus,
      validation: summary,
      estimatedRecordCount: summary.totalRecords,
      errorCode: summary.passed ? undefined : summary.issues[0]?.code ?? 'VALIDATION_FAILED',
      errorMessage: summary.passed
        ? undefined
        : `${summary.invalidRecords} invalid record(s) found. Check validation issues or adjust conflict policy.`,
    });

    return {
      dataset: updated ?? dataset,
      summary,
      previewRows,
    };
  }

  async triggerTransformation(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    input: { datasetIds?: string[]; duplicatePolicy?: DuplicatePolicy },
  ): Promise<DataMigrationJobRecord> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true, 'PROCESS');
    const isTrial = await this.isTrialOrganization(
      userId,
      organization.id,
      organization.status,
    );
    this.assertNotTrialMutation(isTrial, 'VSAM data transformation & export');

    const allDatasets = await this.datasets.listByProject(projectId, organization.id);
    const targetDatasets =
      input.datasetIds && input.datasetIds.length > 0
        ? allDatasets.filter((d) => input.datasetIds!.includes(d.id))
        : allDatasets;

    if (targetDatasets.length === 0) {
      throw new BadRequestException({
        code: 'NO_DATASETS_SELECTED',
        message: 'Upload at least one dataset before triggering data transformation',
      });
    }

    const existingJobs = await this.jobs.listByProject(projectId, organization.id);
    if (
      existingJobs.some(
        (j) =>
          j.status === DataMigrationJobStatus.QUEUED ||
          j.status === DataMigrationJobStatus.PROCESSING,
      )
    ) {
      throw new ConflictException({
        code: 'DATA_MIGRATION_IN_PROGRESS',
        message: 'A data migration transformation job is already queued or running for this project',
      });
    }

    const { copybooks, targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const targetCounts = new Map<string, number>();
    for (const dataset of allDatasets) {
      const tableName = dataset.mapping?.targetTableName;
      if (tableName) targetCounts.set(tableName, (targetCounts.get(tableName) ?? 0) + 1);
    }
    for (const ds of targetDatasets) {
      if (!ds.mapping) {
        throw new BadRequestException({
          code: 'DATASET_NOT_MAPPED',
          message: `Dataset "${ds.fileName}" must be mapped to a copybook and target table first`,
        });
      }
      const staleness = this.introspector.evaluateMappingStaleness(ds.mapping, copybooks, targetTables);
      if (staleness.stale) {
        throw new BadRequestException({
          code: 'MAPPING_STALE',
          message: staleness.staleReason ?? `Mapping for "${ds.fileName}" is stale`,
        });
      }
      if ((targetCounts.get(ds.mapping.targetTableName) ?? 0) > 1) {
        throw new BadRequestException({
          code: 'DUPLICATE_TARGET_MAPPING',
          message: `Multiple datasets map to "${ds.mapping.targetTableName}". Combine their records into one extract before preparing CSV.`,
        });
      }
    }

    const job = await this.jobs.create({
      organizationId: organization.id,
      projectId,
      datasetIds: targetDatasets.map((d) => d.id),
      status: DataMigrationJobStatus.QUEUED,
      executionGeneration: 0,
      attemptCount: 0,
      maxAttempts: 3,
      progressPct: 0,
      sourceRecordCount: 0,
      preparedRecordCount: 0,
      rejectedRecordCount: 0,
      duplicatePolicy: input.duplicatePolicy ?? targetDatasets[0].mapping?.duplicatePolicy ?? 'REJECT_ON_CONFLICT',
      duplicatePolicyOverride: input.duplicatePolicy,
      triggeredBy: userId,
    });

    for (const ds of targetDatasets) {
      await this.datasets.updateById(ds.id, organization.id, {
        status: DataMigrationDatasetStatus.QUEUED,
        errorCode: undefined,
        errorMessage: undefined,
      });
    }

    try {
      await this.queue.enqueue(job.id, job.executionGeneration);
    } catch (error) {
      await this.jobs.markFailed(
        job.id,
        'DATA_MIGRATION_QUEUE_UNAVAILABLE',
        'Data migration queue is unavailable',
        undefined,
        job.executionGeneration,
      );
      this.logger.error(`Failed to enqueue data migration job ${job.id}: ${String(error)}`);
      throw new BadRequestException({
        code: 'DATA_MIGRATION_QUEUE_UNAVAILABLE',
        message: 'Data migration job could not be queued',
      });
    }

    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DATA_MIGRATION_JOB_QUEUED',
      resourceType: 'DATA_MIGRATION_JOB',
      resourceId: job.id,
      metadata: {
        projectId,
        datasetCount: String(targetDatasets.length),
      },
    });

    return job;
  }

  async getJob(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    jobId: string,
  ): Promise<DataMigrationJobRecord> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, false);
    const job = await this.jobs.findById(jobId, organization.id);
    if (!job || job.projectId !== projectId) {
      throw new NotFoundException({ code: 'JOB_NOT_FOUND', message: 'Data migration job not found' });
    }
    return job;
  }

  async cancelJob(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    jobId: string,
  ): Promise<DataMigrationJobRecord> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true);
    const cancelled = await this.jobs.cancel(jobId, organization.id);
    if (!cancelled || cancelled.projectId !== projectId) {
      throw new NotFoundException({ code: 'JOB_NOT_FOUND', message: 'Active data migration job not found' });
    }
    return cancelled;
  }

  async skipDataMigration(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ): Promise<{ skipped: boolean; skippedAt: Date }> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true, 'PROCESS');
    const skippedAt = new Date();
    if (this.datasets instanceof MongoDataMigrationDatasetRepository) {
      await this.datasets.upsertProjectState(projectId, organization.id, {
        skipped: true,
        skippedByUserId: userId,
        skippedAt,
      });
    }
    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DATA_MIGRATION_SKIPPED',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: { skipped: 'true' },
    });
    return { skipped: true, skippedAt };
  }

  async deleteDataset(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    datasetId: string,
  ): Promise<{ deleted: boolean }> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true);
    const ds = await this.datasets.findById(datasetId, organization.id);
    if (!ds || ds.projectId !== projectId) {
      throw new NotFoundException({ code: 'DATASET_NOT_FOUND', message: 'Dataset not found' });
    }
    const rawAbs = this.storage.resolvePath(ds.storageRelativePath);
    if (fs.existsSync(rawAbs)) fs.unlinkSync(rawAbs);
    if (ds.transformArtifact?.preparedCsvRelativePath) {
      const p = this.storage.resolvePath(ds.transformArtifact.preparedCsvRelativePath);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    const deleted = await this.datasets.deleteById(datasetId, organization.id);
    return { deleted };
  }

  async getRejectedRecordsCsv(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    datasetId: string,
  ): Promise<{ fileName: string; content: string }> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, false);
    const ds = await this.datasets.findById(datasetId, organization.id);
    if (!ds || ds.projectId !== projectId) {
      throw new NotFoundException({ code: 'DATASET_NOT_FOUND', message: 'Dataset not found' });
    }
    const reportPath = ds.errorCode === 'STRICT_VALIDATION_REJECTIONS'
      ? `data-migration/${projectId}/reports/${ds.id}-rejected.csv`
      : ds.transformArtifact?.rejectedCsvRelativePath;
    if (!reportPath) {
      throw new NotFoundException({ code: 'NO_REJECTED_ROWS', message: 'No rejected records report exists for this dataset' });
    }
    const abs = this.storage.resolvePath(reportPath);
    if (!fs.existsSync(abs)) {
      throw new NotFoundException({ code: 'NO_REJECTED_ROWS', message: 'Rejected records file is not available' });
    }
    return {
      fileName: `${path.basename(ds.fileName, path.extname(ds.fileName))}-rejected.csv`,
      content: sanitizeLegacyRejectionReport(fs.readFileSync(abs, 'utf8'), ds.fileName),
    };
  }

  async importIntoPostgres(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    connection: PostgresConnectionConfig,
    conflictMode?: DuplicatePolicy,
  ) {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, true, 'PROCESS');
    const isTrial = await this.isTrialOrganization(
      userId,
      organization.id,
      organization.status,
    );
    this.assertNotTrialMutation(isTrial, 'Direct PostgreSQL import');

    const { manifest, targetTables, datasets } = await this.requirePreparedManifest(projectId, organization.id);
    const items = manifest.tables.map((entry) => {
      const table = targetTables.find((t) => t.tableName === entry.tableName);
      if (!table) {
        throw new BadRequestException({
          code: 'TARGET_TABLE_NOT_FOUND',
          message: `Table "${entry.tableName}" missing from project schema`,
        });
      }
      const sourceRowsPath = datasets.find((ds) => ds.id === entry.datasetId)?.transformArtifact?.sourceRowNumbersRelativePath;
      return {
        table,
        sourceFileName: entry.sourceFileName,
        sourceRowNumbersPath: sourceRowsPath ? this.storage.resolvePath(sourceRowsPath) : undefined,
        expectedSha256: entry.sha256,
        expectedPreparedRows: entry.preparedRecords,
        csvAbsPath: this.storage.resolvePath(`data-migration/${projectId}/prepared/${path.basename(entry.csvRelativePath)}`),
        conflictMode: conflictMode ?? entry.conflictMode,
      };
    });

    const results = await this.pgReconcile.importPreparedTables({ connection, items });
    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DATA_MIGRATION_POSTGRES_IMPORTED',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        tablesCount: String(results.length),
        targetHost: connection.host,
        targetDatabase: connection.database,
      },
    });
    return { importedAt: new Date().toISOString(), results };
  }

  async reconcilePostgres(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    connection: PostgresConnectionConfig,
  ): Promise<ReconciliationReport> {
    const { organization } = await this.resolveContext(userId, organizationHeader, projectId, false);
    const { manifest, targetTables } = await this.requirePreparedManifest(projectId, organization.id);

    const entries = manifest.tables.map((entry) => {
      const table = targetTables.find((t) => t.tableName === entry.tableName);
      if (!table) {
        throw new BadRequestException({
          code: 'TARGET_TABLE_NOT_FOUND',
          message: `Table "${entry.tableName}" missing from project schema`,
        });
      }
      return {
        table,
        csvAbsPath: this.storage.resolvePath(`data-migration/${projectId}/prepared/${path.basename(entry.csvRelativePath)}`),
        expectedPreparedRows: entry.preparedRecords,
        rejectedRows: entry.rejectedRecords,
      };
    });

    const report = await this.pgReconcile.reconcileAgainstPostgres({
      projectId,
      connection,
      entries,
    });

    if (this.datasets instanceof MongoDataMigrationDatasetRepository) {
      await this.datasets.upsertProjectState(projectId, organization.id, {
        lastReconciliationReport: report,
      });
    }

    await this.audit.append({
      actorUserId: userId,
      organizationId: organization.id,
      action: 'DATA_MIGRATION_RECONCILED',
      resourceType: 'PROJECT',
      resourceId: projectId,
      metadata: {
        overallStatus: report.overallStatus,
        tablesChecked: String(report.tables.length),
      },
    });

    return report;
  }

  /**
   * Returns prepared CSV files, manifest, and scripts stored for export bundling (`Option B`).
   * Rejects export with explicit error if datasets exist but transformation is incomplete.
   */
  async getPreparedExportBundleArtifacts(projectId: string, organizationId: string): Promise<{
    ready: boolean;
    hasDatasets: boolean;
    skipped: boolean;
    incompleteReason?: string;
    files: { path: string; content: Buffer | string }[];
    manifest?: ImportManifest;
  }> {
    const datasets = await this.datasets.listByProject(projectId, organizationId);
    const state =
      this.datasets instanceof MongoDataMigrationDatasetRepository
        ? await this.datasets.getProjectState(projectId, organizationId)
        : { skipped: false };

    if (datasets.length === 0) {
      return {
        ready: false,
        hasDatasets: false,
        skipped: state.skipped,
        incompleteReason: 'No legacy datasets have been uploaded or transformed for this project.',
        files: [],
      };
    }

    const notPrepared = datasets.filter(
      (d) =>
        d.status !== DataMigrationDatasetStatus.DATA_PREPARED &&
        d.status !== DataMigrationDatasetStatus.COMPLETED_WITH_REJECTIONS,
    );
    if (notPrepared.length > 0) {
      return {
        ready: false,
        hasDatasets: true,
        skipped: state.skipped,
        incompleteReason: `Datasets not yet transformed cleanly: ${notPrepared.map((d) => `${d.fileName} (${d.status})`).join(', ')}`,
        files: [],
      };
    }

    const manifestAbs = state.manifestRelativePath
      ? this.storage.resolvePath(state.manifestRelativePath)
      : this.storage.resolvePath(`data-migration/${projectId}/import-manifest.json`);

    if (!fs.existsSync(manifestAbs)) {
      return {
        ready: false,
        hasDatasets: true,
        skipped: state.skipped,
        incompleteReason: 'Import manifest file is missing; re-run data transformation.',
        files: [],
      };
    }

    const manifestRaw = fs.readFileSync(manifestAbs, 'utf8');
    const manifest = JSON.parse(manifestRaw) as ImportManifest;
    const targetTables = this.loadProjectSourceAndTargetContext(projectId).targetTables;
    if (!this.manifestMatchesCurrentSchema(manifest, datasets, targetTables)) {
      return {
        ready: false, hasDatasets: true, skipped: state.skipped, files: [],
        incompleteReason: 'Target schema or prepared datasets changed. Confirm the mappings and prepare CSV again.',
      };
    }
    const files: { path: string; content: Buffer | string }[] = [
      { path: 'data/import-manifest.json', content: manifestRaw },
    ];

    for (const tableEntry of manifest.tables) {
      const csvAbs = this.storage.resolvePath(
        `data-migration/${projectId}/prepared/${path.basename(tableEntry.csvRelativePath)}`,
      );
      const content = fs.existsSync(csvAbs) ? fs.readFileSync(csvAbs) : undefined;
      if (!content || createHash('sha256').update(content).digest('hex') !== tableEntry.sha256) {
        return {
          ready: false, hasDatasets: true, skipped: state.skipped, files: [],
          incompleteReason: `Prepared CSV for ${tableEntry.tableName} is missing or changed. Prepare CSV again.`,
        };
      }
      files.push({ path: tableEntry.csvRelativePath, content });
    }

    const shAbs = this.storage.resolvePath(`data-migration/${projectId}/scripts/import-data.sh`);
    if (fs.existsSync(shAbs)) {
      let shContent = fs.readFileSync(shAbs, 'utf8');
      if (!shContent.includes('--if-empty') && Array.isArray(manifest.tables) && manifest.tables.length > 0) {
        shContent = new DataMigrationTransformerService(this.validator).buildImportShellScript(manifest);
      }
      files.push({ path: 'scripts/import-data.sh', content: shContent });
    }
    const ps1Abs = this.storage.resolvePath(`data-migration/${projectId}/scripts/import-data.ps1`);
    if (fs.existsSync(ps1Abs)) {
      files.push({ path: 'scripts/import-data.ps1', content: fs.readFileSync(ps1Abs, 'utf8') });
    }

    const reportsDir = this.storage.resolvePath(`data-migration/${projectId}/reports`);
    if (fs.existsSync(reportsDir)) {
      for (const fileName of fs.readdirSync(reportsDir)) {
        const full = path.join(reportsDir, fileName);
        if (fs.statSync(full).isFile()) {
          files.push({ path: `data/reports/${fileName}`, content: fs.readFileSync(full, 'utf8') });
        }
      }
    }

    return {
      ready: true,
      hasDatasets: true,
      skipped: false,
      files,
      manifest,
    };
  }

  async listOperationalJobs(
    userId: string,
    organizationHeader: string | undefined,
    status?: DataMigrationJobStatus,
  ) {
    const scope = await this.projectAccess.resolveMonitoringScope(userId, organizationHeader);
    const jobs = await this.jobs.queryOperationalJobs({
      organizationIds: scope.scope === 'PLATFORM' ? undefined : scope.organizations.map((o) => o.id),
      projectIds: scope.scope === 'ASSIGNED' ? scope.projects.map((p) => p.id) : undefined,
      status,
      limit: 50,
    });
    const orgMap = new Map(scope.organizations.map((o) => [o.id, o.name]));
    const projMap = new Map(scope.projects.map((p) => [p.id, p.name]));
    return jobs.map((j) => ({
      id: j.id,
      projectId: j.projectId,
      projectName: projMap.get(j.projectId) ?? j.projectId,
      organizationId: j.organizationId,
      organizationName: orgMap.get(j.organizationId) ?? j.organizationId,
      datasetCount: j.datasetIds.length,
      status: j.status,
      progressPct: j.progressPct,
      sourceRecordCount: j.sourceRecordCount,
      preparedRecordCount: j.preparedRecordCount,
      rejectedRecordCount: j.rejectedRecordCount,
      errorCode: j.errorCode,
      errorMessage: j.errorMessage,
      createdAt: j.createdAt,
      startedAt: j.startedAt,
      completedAt: j.completedAt,
    }));
  }

  async getQueueHealth(): Promise<DataMigrationQueueHealth> {
    return this.queue.getHealth();
  }

  private async requirePreparedManifest(projectId: string, organizationId: string) {
    const state =
      this.datasets instanceof MongoDataMigrationDatasetRepository
        ? await this.datasets.getProjectState(projectId, organizationId)
        : { skipped: false };
    const manifestAbs = state.manifestRelativePath
      ? this.storage.resolvePath(state.manifestRelativePath)
      : this.storage.resolvePath(`data-migration/${projectId}/import-manifest.json`);

    if (!fs.existsSync(manifestAbs)) {
      throw new BadRequestException({
        code: 'NO_PREPARED_MANIFEST',
        message: 'Transform uploaded datasets into PostgreSQL CSV format before importing or reconciling.',
      });
    }
    const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8')) as ImportManifest;
    const { targetTables } = this.loadProjectSourceAndTargetContext(projectId);
    const datasets = await this.datasets.listByProject(projectId, organizationId);
    if (!this.manifestMatchesCurrentSchema(manifest, datasets, targetTables)) {
      throw new BadRequestException({
        code: 'PREPARED_MANIFEST_STALE',
        message: 'Target schema or prepared datasets changed. Confirm the mappings and prepare CSV again.',
      });
    }
    return { manifest, targetTables, datasets };
  }

  private manifestMatchesCurrentSchema(
    manifest: ImportManifest, datasets: DataMigrationDatasetRecord[], tables: TargetTableSchema[],
  ): boolean {
    return manifest.tables.length > 0 && manifest.tables.every((entry) => {
      const dataset = datasets.find((candidate) => candidate.id === entry.datasetId);
      const table = tables.find((candidate) => candidate.tableName === entry.tableName);
      return table !== undefined &&
        dataset?.mapping?.targetTableName === table.tableName &&
        dataset.mapping.targetSchemaFingerprint === table.fingerprint && !dataset.mapping.stale &&
        dataset.transformArtifact?.sha256 === entry.sha256 &&
        (dataset.status === DataMigrationDatasetStatus.DATA_PREPARED ||
          dataset.status === DataMigrationDatasetStatus.COMPLETED_WITH_REJECTIONS) &&
        JSON.stringify(entry.primaryKeyColumns) === JSON.stringify(table.primaryKeyColumns);
    });
  }

  private async expandDataUploads(uploads: UploadedDataFile[]): Promise<{
    expanded: UploadedDataFile[];
    ignored: string[];
  }> {
    const expanded: UploadedDataFile[] = [];
    const ignored: string[] = [];
    let totalBytes = 0;

    for (const upload of uploads) {
      const ext = path.extname(upload.originalname).toLowerCase();
      if (ext !== '.zip') {
        if (!SUPPORTED_DATA_EXTENSIONS.includes(ext)) {
          ignored.push(upload.originalname);
          continue;
        }
        if (upload.buffer.length > MAX_DATA_FILE_BYTES || totalBytes + upload.buffer.length > MAX_DATA_TOTAL_BYTES) {
          throw new BadRequestException({ code: 'DATASET_TOO_LARGE', message: `Dataset "${upload.originalname}" exceeds size limit` });
        }
        totalBytes += upload.buffer.length;
        expanded.push(upload);
        continue;
      }

      let zip: JSZipType;
      try {
        zip = await JSZip.loadAsync(upload.buffer);
      } catch {
        throw new BadRequestException({ code: 'INVALID_ARCHIVE', message: `Archive "${upload.originalname}" could not be parsed as ZIP` });
      }
      const entries = Object.values(zip.files).filter((e) => !e.dir);
      if (entries.length > MAX_DATA_ARCHIVE_ENTRIES) {
        throw new BadRequestException({
          code: 'ARCHIVE_TOO_LARGE',
          message: `Archive "${upload.originalname}" exceeds ${MAX_DATA_ARCHIVE_ENTRIES} entries`,
        });
      }
      for (const entry of entries) {
        const cleanName = path.posix.basename(entry.name.replace(/\\/g, '/'));
        const entryExt = path.extname(cleanName).toLowerCase();
        if (entry.name.includes('__MACOSX/') || cleanName.startsWith('.') || !SUPPORTED_DATA_EXTENSIONS.includes(entryExt)) {
          ignored.push(`${upload.originalname}/${entry.name}`);
          continue;
        }
        const buf = await entry.async('nodebuffer');
        if (buf.length > MAX_DATA_FILE_BYTES || totalBytes + buf.length > MAX_DATA_TOTAL_BYTES) {
          throw new BadRequestException({
            code: 'ARCHIVE_TOO_LARGE',
            message: `Expanded data in "${upload.originalname}" exceeds archive limit`,
          });
        }
        totalBytes += buf.length;
        expanded.push({ originalname: cleanName, buffer: buf, size: buf.length });
      }
    }

    return { expanded, ignored };
  }

  private loadTextFiles(dir: string): { name: string; content: string }[] {
    if (!fs.existsSync(dir)) return [];
    const results: { name: string; content: string }[] = [];
    const walk = (cur: string, relBase = '') => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(full, rel);
        else if (ent.isFile() && SOURCE_CONTEXT_FILE.test(ent.name)) {
          try {
            results.push({ name: rel, content: fs.readFileSync(full, 'utf8') });
          } catch {
            // ignore unreadable
          }
        }
      }
    };
    walk(dir);
    return results;
  }
}
