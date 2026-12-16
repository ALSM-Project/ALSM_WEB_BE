import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UnrecoverableError, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { AUDIT_REPOSITORY, AuditRepository } from '../../audit/domain/audit.repository';
import { PROJECT_REPOSITORY, ProjectRepository } from '../../projects/domain/project.types';
import { CobolCopybookParserService } from '../application/cobol-copybook-parser.service';
import { DataMigrationTransformerService, StrictDatasetRejectionsError } from '../application/data-migration-transformer.service';
import { TargetSchemaIntrospectorService } from '../application/target-schema-introspector.service';
import {
  DATA_MIGRATION_DATASET_REPOSITORY,
  DATA_MIGRATION_JOB_REPOSITORY,
  DataMigrationDatasetRepository,
  DataMigrationDatasetStatus,
  DataMigrationJobRecord,
  DataMigrationJobRepository,
  DataMigrationJobStatus,
} from '../domain/data-migration.types';
import { DATA_MIGRATION_QUEUE_NAME } from './bullmq-data-migration.queue';
import { MongoDataMigrationDatasetRepository } from './mongo-data-migration.repository';

@Injectable()
export class DataMigrationWorkerRunner implements OnModuleDestroy {
  private readonly logger = new Logger(DataMigrationWorkerRunner.name);
  private worker?: Worker<{ jobId: string; executionGeneration?: number }>;

  constructor(
    private readonly config: ConfigService,
    @Inject(DATA_MIGRATION_JOB_REPOSITORY) private readonly jobs: DataMigrationJobRepository,
    @Inject(DATA_MIGRATION_DATASET_REPOSITORY)
    private readonly datasets: DataMigrationDatasetRepository,
    @Inject(PROJECT_REPOSITORY) private readonly projects: ProjectRepository,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(AUDIT_REPOSITORY) private readonly audit: AuditRepository,
    private readonly copybookParser: CobolCopybookParserService,
    private readonly introspector: TargetSchemaIntrospectorService,
    private readonly transformer: DataMigrationTransformerService,
  ) {}

  private workerConcurrency(): number {
    const configured = Number(this.config.get<number>('DATA_MIGRATION_WORKER_CONCURRENCY') ?? 2);
    if (!Number.isFinite(configured)) return 2;
    return Math.min(4, Math.max(1, Math.trunc(configured)));
  }

  start(): void {
    if (this.worker) return;
    const enabled = Boolean(
      this.config.get<boolean>('DATA_MIGRATION_WORKER_ENABLED') ??
        this.config.get<boolean>('CONVERSION_WORKER_ENABLED'),
    );
    if (!enabled) {
      this.logger.warn(
        'Data migration worker is disabled (set CONVERSION_WORKER_ENABLED=true or DATA_MIGRATION_WORKER_ENABLED=true).',
      );
      return;
    }

    this.worker = new Worker(
      DATA_MIGRATION_QUEUE_NAME,
      async (queueJob) => {
        const payload = queueJob.data;
        if (!payload || typeof payload.jobId !== 'string' || !/^[a-f\d]{24}$/i.test(payload.jobId)) {
          throw new UnrecoverableError('Invalid data migration queue payload');
        }
        const token = randomUUID();
        const job = await this.jobs.markProcessing(
          payload.jobId,
          token,
          new Date(Date.now() + 60000),
          payload.executionGeneration ?? 0,
        );
        if (!job) return;
        await this.executeJob(job, token);
      },
      {
        connection: {
          host: this.config.getOrThrow('REDIS_HOST'),
          port: this.config.getOrThrow<number>('REDIS_PORT'),
          password: this.config.get<string>('REDIS_PASSWORD') || undefined,
          maxRetriesPerRequest: null,
        },
        concurrency: this.workerConcurrency(),
      },
    );

    this.worker.on('error', (err) => {
      this.logger.error(`Data migration worker error: ${String(err)}`);
    });
  }

  async executeJob(job: DataMigrationJobRecord, workerToken: string): Promise<void> {
    try {
      const project = await this.projects.findById(job.projectId, job.organizationId);
      const projectName = project?.name ?? `project-${job.projectId}`;
      const projectSources = this.loadTextFiles(this.storage.resolvePath(`sources/${job.projectId}`));
      const convertedFiles = this.loadTextFiles(this.storage.resolvePath(`conversions/${job.projectId}`));
      const copybooks = this.copybookParser.parseSourceFiles(projectSources);
      const targetTables = this.introspector.introspectProjectTables(
        convertedFiles.map((f) => ({ relativePath: f.name, content: f.content })),
        copybooks,
        [...projectSources, ...convertedFiles].filter((file) => /(?:^|\/)V\d+(?:[._]\d+)*__[^/]+\.sql$/i.test(file.name)),
      );
      const fallbackTables =
        targetTables.length > 0 ? targetTables : this.introspector.getAllKnownVsamMappings();

      const allDatasets = await this.datasets.listByProject(job.projectId, job.organizationId);
      const selected = allDatasets.filter((d) => job.datasetIds.includes(d.id));
      const outputDirAbs = this.storage.resolvePath(`data-migration/${job.projectId}`);
      fs.mkdirSync(outputDirAbs, { recursive: true });

      let totalSource = 0;
      let totalPrepared = 0;
      let totalRejected = 0;
      let anyRejections = false;

      for (let i = 0; i < selected.length; i++) {
        const ds = selected[i];
        const freshJob = await this.jobs.findById(job.id, job.organizationId);
        if (freshJob?.status === DataMigrationJobStatus.CANCELLED) {
          await this.datasets.updateById(ds.id, job.organizationId, {
            status: DataMigrationDatasetStatus.CANCELLED,
          });
          return;
        }

        if (!ds.mapping) {
          throw new Error(`Dataset "${ds.fileName}" is missing a confirmed schema mapping`);
        }

        const effectiveMapping = {
          ...ds.mapping,
          duplicatePolicy: job.duplicatePolicyOverride ?? ds.mapping.duplicatePolicy ?? job.duplicatePolicy,
        };
        const targetTable = fallbackTables.find((t) => t.tableName === effectiveMapping.targetTableName);
        if (!targetTable) {
          throw new Error(`Target table "${effectiveMapping.targetTableName}" not found in project schema`);
        }
        const staleness = this.introspector.evaluateMappingStaleness(effectiveMapping, copybooks, fallbackTables);
        if (staleness.stale) {
          await this.datasets.updateById(ds.id, job.organizationId, {
            status: DataMigrationDatasetStatus.PENDING_MAPPING,
            mapping: { ...ds.mapping, ...staleness },
          });
          throw new Error(staleness.staleReason ?? 'Confirm the mapping against the current target schema.');
        }
        const copybook =
          effectiveMapping.formatMode !== 'CSV'
            ? copybooks.find((c) => c.id === effectiveMapping.copybookId)
            : undefined;

        await this.datasets.updateById(ds.id, job.organizationId, {
          status: DataMigrationDatasetStatus.PROCESSING,
          errorCode: undefined,
          errorMessage: undefined,
        });

        const srcAbs = this.storage.resolvePath(ds.storageRelativePath);
        const preparedRel = `data-migration/${job.projectId}/prepared/${targetTable.tableName}.csv`;
        const rejectedRel = `data-migration/${job.projectId}/reports/${ds.id}-rejected.csv`;
        const reportRel = `data-migration/${job.projectId}/reports/${ds.id}-report.json`;

        try {
          const out = await this.transformer.transformDatasetToCsv({
            dataset: ds,
            sourceFilePath: srcAbs,
            outputDirAbs,
            preparedRelPath: preparedRel,
            rejectedRelPath: rejectedRel,
            reportRelPath: reportRel,
            mapping: effectiveMapping,
            copybook,
            targetTable,
            allowPartialRejections: effectiveMapping.duplicatePolicy !== 'REJECT_ON_CONFLICT',
            onProgress: async (dsPct) => {
              const overall = Math.min(
                98,
                Math.round(((i + dsPct / 100) / Math.max(1, selected.length)) * 95),
              );
              await this.jobs.updateProgress(job.id, workerToken, overall);
            },
          });

          totalSource += out.datasetSummary.sourceRecords;
          totalPrepared += out.datasetSummary.preparedRecords;
          totalRejected += out.datasetSummary.rejectedRecords;
          if (out.status === 'COMPLETED_WITH_REJECTIONS') anyRejections = true;

          await this.datasets.updateById(ds.id, job.organizationId, {
            status:
              out.status === 'COMPLETED_WITH_REJECTIONS'
                ? DataMigrationDatasetStatus.COMPLETED_WITH_REJECTIONS
                : DataMigrationDatasetStatus.DATA_PREPARED,
            transformArtifact: out.datasetSummary,
          });
        } catch (dsError) {
          const message = dsError instanceof Error ? dsError.message : String(dsError);
          await this.datasets.updateById(ds.id, job.organizationId, {
            status: DataMigrationDatasetStatus.FAILED,
            errorCode: dsError instanceof StrictDatasetRejectionsError ? 'STRICT_VALIDATION_REJECTIONS' : 'TRANSFORMATION_FAILED',
            errorMessage: message.slice(0, 400),
          });
          throw dsError;
        }
      }

      // Refresh dataset list and emit unified project manifest + import scripts
      const updatedDatasets = await this.datasets.listByProject(job.projectId, job.organizationId);
      const manifest = this.transformer.buildImportManifest(
        job.projectId,
        projectName,
        fallbackTables,
        updatedDatasets,
      );
      const manifestRel = `data-migration/${job.projectId}/import-manifest.json`;
      const manifestAbs = path.join(outputDirAbs, 'import-manifest.json');
      fs.writeFileSync(manifestAbs, JSON.stringify(manifest, null, 2), 'utf8');

      const scriptsDir = path.join(outputDirAbs, 'scripts');
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.writeFileSync(
        path.join(scriptsDir, 'import-data.sh'),
        this.transformer.buildImportShellScript(manifest),
        'utf8',
      );
      fs.writeFileSync(
        path.join(scriptsDir, 'import-data.ps1'),
        this.transformer.buildImportPowerShellScript(manifest),
        'utf8',
      );

      if (this.datasets instanceof MongoDataMigrationDatasetRepository) {
        await this.datasets.upsertProjectState(job.projectId, job.organizationId, {
          skipped: false,
          manifestRelativePath: manifestRel,
        });
      }

      await this.jobs.markCompleted(job.id, workerToken, {
        status: anyRejections
          ? DataMigrationJobStatus.COMPLETED_WITH_REJECTIONS
          : DataMigrationJobStatus.COMPLETED,
        sourceRecordCount: totalSource,
        preparedRecordCount: totalPrepared,
        rejectedRecordCount: totalRejected,
        manifestRelativePath: manifestRel,
      });

      await this.audit.append({
        actorUserId: job.triggeredBy,
        organizationId: job.organizationId,
        action: 'DATA_MIGRATION_COMPLETED',
        resourceType: 'DATA_MIGRATION_JOB',
        resourceId: job.id,
        metadata: {
          projectId: job.projectId,
          sourceRecordCount: String(totalSource),
          preparedRecordCount: String(totalPrepared),
          rejectedRecordCount: String(totalRejected),
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.jobs.markFailed(
        job.id,
        'DATA_MIGRATION_EXECUTION_FAILED',
        msg.slice(0, 400),
        workerToken,
        job.executionGeneration,
      );
      this.logger.error(`Data migration job ${job.id} failed: ${msg}`);
    }
  }

  private loadTextFiles(dir: string): { name: string; content: string }[] {
    if (!fs.existsSync(dir)) return [];
    const results: { name: string; content: string }[] = [];
    const walk = (cur: string, relBase = '') => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(full, rel);
        else if (ent.isFile() && /\.(cpy|cbl|cob|java|sql)$/i.test(ent.name)) {
          try {
            results.push({ name: rel, content: fs.readFileSync(full, 'utf8') });
          } catch {
            // ignore unreadable files
          }
        }
      }
    };
    walk(dir);
    return results;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close().catch(() => undefined);
    }
  }
}
