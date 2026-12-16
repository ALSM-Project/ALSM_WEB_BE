import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require('jszip');
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { LocalDiskStorageAdapter } from '../src/shared/storage/local-disk-storage.adapter';
import { ConversionType } from '../src/modules/projects/domain/project.types';
import { ScreenSourceType } from '../src/modules/screens/domain/screen.types';
import { UploadConversionSourceService } from '../src/modules/conversions/application/upload-conversion-source.service';
import { CobolCopybookParserService } from '../src/modules/data-migration/application/cobol-copybook-parser.service';
import { DataMigrationService } from '../src/modules/data-migration/application/data-migration.service';
import { DataMigrationTransformerService } from '../src/modules/data-migration/application/data-migration-transformer.service';
import { PostgresImportReconcileService } from '../src/modules/data-migration/application/postgres-import-reconcile.service';
import { RecordParserValidatorService } from '../src/modules/data-migration/application/record-parser-validator.service';
import { TargetSchemaIntrospectorService } from '../src/modules/data-migration/application/target-schema-introspector.service';
import {
  DataMigrationDatasetRecord,
  DataMigrationDatasetStatus,
  DataMigrationJobRecord,
  DataMigrationJobStatus,
} from '../src/modules/data-migration/domain/data-migration.types';
import { DataMigrationWorkerRunner } from '../src/modules/data-migration/infrastructure/data-migration-worker.runner';

function makeInMemoryStores() {
  const datasets = new Map<string, DataMigrationDatasetRecord>();
  const jobs = new Map<string, DataMigrationJobRecord>();
  let seq = 1;
  const datasetRepo = {
    create: jest.fn(async (input) => {
      const id = `6650aa00aa00aa00aa00${String(seq++).padStart(4, '0')}`;
      const rec: DataMigrationDatasetRecord = {
        ...input,
        id,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      datasets.set(id, rec);
      return rec;
    }),
    findById: jest.fn(async (id: string, orgId: string) => {
      const rec = datasets.get(id);
      return rec && rec.organizationId === orgId ? rec : null;
    }),
    listByProject: jest.fn(async (projectId: string, orgId: string) =>
      [...datasets.values()].filter((d) => d.projectId === projectId && d.organizationId === orgId),
    ),
    updateById: jest.fn(async (id: string, orgId: string, patch) => {
      const rec = datasets.get(id);
      if (!rec || rec.organizationId !== orgId) return null;
      const next = { ...rec, ...patch, updatedAt: new Date() };
      datasets.set(id, next);
      return next;
    }),
    deleteById: jest.fn(async (id: string, orgId: string) => {
      const rec = datasets.get(id);
      if (!rec || rec.organizationId !== orgId) return false;
      datasets.delete(id);
      return true;
    }),
  };

  const jobRepo = {
    create: jest.fn(async (input) => {
      const id = `7750aa00aa00aa00aa00${String(seq++).padStart(4, '0')}`;
      const rec: DataMigrationJobRecord = {
        ...input,
        id,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      jobs.set(id, rec);
      return rec;
    }),
    findById: jest.fn(async (id: string, orgId: string) => {
      const j = jobs.get(id);
      return j && j.organizationId === orgId ? j : null;
    }),
    findByIdAnyOrganization: jest.fn(async (id: string) => jobs.get(id) ?? null),
    listByProject: jest.fn(async (projectId: string, orgId: string) =>
      [...jobs.values()].filter((j) => j.projectId === projectId && j.organizationId === orgId),
    ),
    queryOperationalJobs: jest.fn(async () => [...jobs.values()]),
    markProcessing: jest.fn(async (id: string, _tok?: string, _lease?: Date) => {
      const j = jobs.get(id);
      if (!j || j.status !== DataMigrationJobStatus.QUEUED) return null;
      const next = { ...j, status: DataMigrationJobStatus.PROCESSING, startedAt: new Date() };
      jobs.set(id, next);
      return next;
    }),
    updateProgress: jest.fn(async (id: string, _tok: string, pct: number) => {
      const j = jobs.get(id);
      if (j) jobs.set(id, { ...j, progressPct: pct });
    }),
    markCompleted: jest.fn(async (id: string, _tok: string, res) => {
      const j = jobs.get(id);
      if (!j) return null;
      const next = { ...j, ...res, progressPct: 100, completedAt: new Date() };
      jobs.set(id, next);
      return next;
    }),
    markFailed: jest.fn(async (id: string, code: string, msg: string) => {
      const j = jobs.get(id);
      if (!j) return null;
      const next = {
        ...j,
        status: DataMigrationJobStatus.FAILED,
        errorCode: code,
        errorMessage: msg,
        completedAt: new Date(),
      };
      jobs.set(id, next);
      return next;
    }),
    cancel: jest.fn(async (id: string, orgId: string) => {
      const j = jobs.get(id);
      if (!j || j.organizationId !== orgId) return null;
      const next = { ...j, status: DataMigrationJobStatus.CANCELLED, completedAt: new Date() };
      jobs.set(id, next);
      return next;
    }),
  };

  return { datasetRepo, jobRepo };
}

describe('DataMigrationService, Worker & Upload Classification Integration', () => {
  let tmpStorageDir: string;
  let storage: LocalDiskStorageAdapter;

  beforeEach(() => {
    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-mig-svc-'));
    storage = new LocalDiskStorageAdapter({ get: () => tmpStorageDir } as never);
  });

  afterEach(() => {
    fs.rmSync(tmpStorageDir, { recursive: true, force: true });
  });

  it('enforces Trial restrictions, tenant isolation, mixed-ZIP upload classification, and worker execution', async () => {
    const { datasetRepo, jobRepo } = makeInMemoryStores();
    const queue = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      getHealth: jest.fn().mockResolvedValue({ workerEnabled: true, queueConnected: true }),
    };
    const orgId = '6650aa00aa00aa00aa000001';
    const projectId = '6650aa00aa00aa00aa000010';
    const projects = {
      findById: jest.fn(async (pid: string, oid: string) =>
        pid === projectId && oid === orgId
          ? { id: projectId, organizationId: orgId, name: 'TestCo', conversionType: ConversionType.COBOL_TO_JAVA }
          : null,
      ),
      getForOrganization: jest.fn(async (pid: string, oid: string) =>
        pid === projectId && oid === orgId
          ? { id: projectId, organizationId: orgId, name: 'TestCo', conversionType: ConversionType.COBOL_TO_JAVA }
          : null,
      ),
    };
    const orgCtx = {
      resolve: jest.fn(async (_uid: string, header?: string) => {
        if (header && header !== orgId) {
          throw new ForbiddenException('Cross-tenant access denied');
        }
        return { id: orgId, status: 'ACTIVE', members: [{ userId: 'u1', role: 'OWNER' }] };
      }),
    };
    const authz = { require: jest.fn() };
    const projectAccess = {
      requireAssignment: jest.fn().mockResolvedValue(undefined),
      resolveMonitoringScope: jest.fn().mockResolvedValue({
        scope: 'ORGANIZATION',
        organizations: [{ id: orgId, name: 'TestCo' }],
        projects: [{ id: projectId, name: 'TestCo' }],
      }),
    };
    const audit = { append: jest.fn().mockResolvedValue(undefined) };
    const usage = {
      getUsageStats: jest.fn().mockResolvedValue({ plan: { tier: 'ENTERPRISE' } }),
    };

    const copybookParser = new CobolCopybookParserService();
    const introspector = new TargetSchemaIntrospectorService();
    const validator = new RecordParserValidatorService();
    const transformer = new DataMigrationTransformerService(validator);
    const pgReconcile = new PostgresImportReconcileService();

    const dataMigration = new DataMigrationService(
      datasetRepo as never,
      jobRepo as never,
      queue as never,
      projects as never,
      storage,
      audit as never,
      orgCtx as never,
      authz as never,
      projectAccess as never,
      copybookParser,
      introspector,
      validator,
      pgReconcile,
      usage as never,
    );

    const screensSvc = {
      create: jest.fn(async (_o, _p, _u, i) => ({ id: `scr-${i.name}`, ...i })),
      list: jest.fn().mockResolvedValue([]),
      recordDependencyDiagnostics: jest.fn(),
    };
    const uploadSvc = new UploadConversionSourceService(
      storage,
      orgCtx as never,
      authz as never,
      projects as never,
      screensSvc as never,
      audit as never,
      { getEffectivePermissions: jest.fn().mockResolvedValue([]) } as never,
      dataMigration,
    );

    // 1. Mixed ZIP containing COBOL program + Copybook + Legacy Data + Path Traversal Attack entry
    const zip = new JSZip();
    zip.file('cbl/LOADTRAN.cbl', '       PROGRAM-ID. LOADTRAN.\n       COPY TRANTYPE.');
    zip.file('cpy/CVTRA03Y.cpy', '       01 TRAN-TYPE-RECORD.\n          05 TRAN-TYPE PIC X(02).\n          05 TRAN-TYPE-DESC PIC X(50).\n          05 FILLER PIC X(08).');
    zip.file('data/trantype.txt', '01Purchase                                                  \n02Payment                                                   \n');
    zip.file('../../etc/passwd', 'root:x:0:0');
    const mixedZipBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const uploadRes = await uploadSvc.execute(
      'u1',
      orgId,
      projectId,
      [{ originalname: 'mixed-bundle.zip', buffer: mixedZipBuf, size: mixedZipBuf.length }],
      { classifyDataFiles: true },
    );

    // Only COBOL program becomes a ScreenRecord; data & copybooks never pollute screens
    expect(uploadRes.screens.map((s) => s.name)).toEqual(['LOADTRAN.cbl']);
    expect(uploadRes.screens[0].sourceType).toBe(ScreenSourceType.COBOL);
    expect(uploadRes.dataDatasets).toHaveLength(1);
    expect(uploadRes.dataDatasets![0].fileName).toBe('trantype.txt');

    // Cross-tenant isolation rejects different org
    await expect(
      dataMigration.getOverview('u1', '6650aa00aa00aa00aa009999', projectId),
    ).rejects.toThrow(ForbiddenException);

    // Confirm mapping & preview & trigger transform
    const dsId = uploadRes.dataDatasets![0].id;
    await dataMigration.updateDatasetMapping('u1', orgId, projectId, dsId, {
      copybookId: 'CVTRA03Y',
      targetTableName: 'transaction_types',
      formatMode: 'FIXED_WIDTH_LINE',
      duplicatePolicy: 'REJECT_ON_CONFLICT',
    });

    const preview = await dataMigration.previewDataset('u1', orgId, projectId, dsId, 10);
    expect(preview.rows).toHaveLength(2);
    expect(preview.summary.passed).toBe(true);

    // Trial plan rejects bulk transform while allowing preview
    usage.getUsageStats.mockResolvedValueOnce({ plan: { tier: 'TRIAL' } });
    await expect(dataMigration.triggerTransformation('u1', orgId, projectId, {})).rejects.toThrow(
      ForbiddenException,
    );

    // Enterprise plan queues job and Worker transforms into prepared CSV + manifest + scripts
    const job = await dataMigration.triggerTransformation('u1', orgId, projectId, {});
    expect(queue.enqueue).toHaveBeenCalledWith(job.id, 0);

    const workerRunner = new DataMigrationWorkerRunner(
      { get: () => false, getOrThrow: () => '' } as never,
      jobRepo as never,
      datasetRepo as never,
      projects as never,
      storage,
      audit as never,
      copybookParser,
      introspector,
      transformer,
    );
    const processingJob = (await jobRepo.markProcessing(job.id, 'tok-1', new Date(Date.now() + 60000)))!;
    await workerRunner.executeJob(processingJob, 'tok-1');

    const completedJob = await dataMigration.getJob('u1', orgId, projectId, job.id);
    expect(completedJob.status).toBe(DataMigrationJobStatus.COMPLETED);
    expect(completedJob.preparedRecordCount).toBe(2);

    const overview = await dataMigration.getOverview('u1', orgId, projectId);
    expect(overview.overallState).toBe('DATA_PREPARED');
    expect(overview.manifest?.tables[0].tableName).toBe('transaction_types');

    // Operational monitoring returns metadata only, zero raw customer rows
    const opsJobs = await dataMigration.listOperationalJobs('u1', orgId);
    expect(opsJobs).toHaveLength(1);
    expect(JSON.stringify(opsJobs)).not.toContain('Purchase');

    // Invalid empty upload rejected
    await expect(dataMigration.uploadDatasets('u1', orgId, projectId, [])).rejects.toThrow(
      BadRequestException,
    );
  });
});
