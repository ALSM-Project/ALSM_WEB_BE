import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { LocalDiskStorageAdapter } from '../src/shared/storage/local-disk-storage.adapter';
import { ConversionType } from '../src/modules/projects/domain/project.types';
import { CobolCopybookParserService } from '../src/modules/data-migration/application/cobol-copybook-parser.service';
import { DataMigrationService } from '../src/modules/data-migration/application/data-migration.service';
import { PostgresImportReconcileService } from '../src/modules/data-migration/application/postgres-import-reconcile.service';
import { RecordParserValidatorService } from '../src/modules/data-migration/application/record-parser-validator.service';
import { TargetSchemaIntrospectorService } from '../src/modules/data-migration/application/target-schema-introspector.service';
import {
  DataMigrationDatasetRecord,
  DataMigrationDatasetStatus,
  DatasetMappingConfig,
} from '../src/modules/data-migration/domain/data-migration.types';

const orgId = '6650aa00aa00aa00aa000001';
const projectId = '6650aa00aa00aa00aa000010';

const ACCOUNT_CPY = `
       01 ACCOUNT-RECORD.
          05 ACCT-ID                PIC 9(11).
          05 ACCT-ACTIVE-STATUS     PIC X(01).
          05 ACCT-CURR-BAL          PIC S9(10)V99.
          05 FILLER                 PIC X(20).
`;

function setup(storageDir: string) {
  const storage = new LocalDiskStorageAdapter({ get: () => storageDir } as never);
  fs.mkdirSync(path.join(storageDir, 'sources', projectId), { recursive: true });
  fs.writeFileSync(path.join(storageDir, 'sources', projectId, 'CVACT01Y.cpy'), ACCOUNT_CPY);

  const datasets = new Map<string, DataMigrationDatasetRecord>();
  const datasetRepo = {
    findById: jest.fn(async (id: string) => datasets.get(id) ?? null),
    listByProject: jest.fn(async () => [...datasets.values()]),
    updateById: jest.fn(async (id: string, _org: string, patch: Partial<DataMigrationDatasetRecord>) => {
      const next = { ...datasets.get(id)!, ...patch };
      datasets.set(id, next);
      return next;
    }),
  };
  const project = { id: projectId, organizationId: orgId, name: 'Demo', conversionType: ConversionType.COBOL_TO_JAVA };
  const projects = {
    findById: jest.fn(async () => project),
    getForOrganization: jest.fn(async () => project),
  };
  const orgCtx = {
    resolve: jest.fn(async () => ({ id: orgId, status: 'ACTIVE', members: [{ userId: 'u1', role: 'OWNER' }] })),
  };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };
  const copybookParser = new CobolCopybookParserService();
  const parseSpy = jest.spyOn(copybookParser, 'parseSourceFiles');
  const introspector = new TargetSchemaIntrospectorService();

  const service = new DataMigrationService(
    datasetRepo as never,
    { listByProject: jest.fn().mockResolvedValue([]) } as never,
    { enqueue: jest.fn() } as never,
    projects as never,
    storage,
    audit as never,
    orgCtx as never,
    { require: jest.fn() } as never,
    { requireAssignment: jest.fn().mockResolvedValue(undefined) } as never,
    copybookParser,
    introspector,
    new RecordParserValidatorService(),
    new PostgresImportReconcileService(),
    { getUsageStats: jest.fn().mockResolvedValue({ plan: { tier: 'ENTERPRISE' } }) } as never,
  );

  const copybook = copybookParser.parseSourceFiles([{ name: 'CVACT01Y.cpy', content: ACCOUNT_CPY }])[0];
  parseSpy.mockClear();
  const table = introspector.getAllKnownVsamMappings().find((t) => t.tableName === 'accounts')!;

  const mapping = (policy: DatasetMappingConfig['duplicatePolicy']): DatasetMappingConfig => ({
    copybookId: copybook.id,
    copybookName: copybook.name,
    copybookFingerprint: copybook.fingerprint,
    targetTableName: table.tableName,
    targetSchemaFingerprint: table.fingerprint,
    confidence: 'MEDIUM',
    stale: false,
    formatMode: 'FIXED_WIDTH_LINE',
    allowTrimmedTrailingFiller: true,
    duplicatePolicy: policy,
    fieldMappings: [],
  });

  const addDataset = (id: string, status: DataMigrationDatasetStatus, m?: DatasetMappingConfig) =>
    datasets.set(id, {
      id,
      organizationId: orgId,
      projectId,
      fileName: `${id}.txt`,
      originalRelativePath: `${id}.txt`,
      extension: '.txt',
      storageRelativePath: `data-migration/${projectId}/raw/${id}.txt`,
      sizeBytes: 10,
      sha256: 'a'.repeat(64),
      status,
      detectedFormat: 'FIXED_WIDTH_LINE',
      mapping: m,
      uploadedBy: 'u1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as DataMigrationDatasetRecord);

  return { service, datasets, datasetRepo, audit, parseSpy, mapping, addDataset, storageDir };
}

describe('Data migration: batch confirm & source parsing cache', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-confirm-all-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('confirms pending and policy-mismatched mappings in one call and returns the overview', async () => {
    const ctx = setup(dir);
    ctx.addDataset('pending', DataMigrationDatasetStatus.PENDING_MAPPING, ctx.mapping('REJECT_ON_CONFLICT'));
    ctx.addDataset('other-policy', DataMigrationDatasetStatus.MAPPED, ctx.mapping('REJECT_ON_CONFLICT'));
    ctx.addDataset('already-ok', DataMigrationDatasetStatus.MAPPED, ctx.mapping('SKIP_DUPLICATES'));

    const res = await ctx.service.confirmAllDatasetMappings('u1', orgId, projectId, 'SKIP_DUPLICATES');

    expect(res.updatedCount).toBe(2);
    expect(ctx.datasetRepo.updateById).toHaveBeenCalledTimes(2);
    for (const id of ['pending', 'other-policy']) {
      const ds = ctx.datasets.get(id)!;
      expect(ds.status).toBe(DataMigrationDatasetStatus.MAPPED);
      expect(ds.mapping?.duplicatePolicy).toBe('SKIP_DUPLICATES');
      expect(ds.mapping?.confidence).toBe('HIGH');
      expect(ds.mapping?.confirmedByUserId).toBe('u1');
      expect(ds.mapping?.fieldMappings.length).toBeGreaterThan(0);
    }
    expect(ctx.audit.append).toHaveBeenCalledTimes(2);
    expect(res.overview.datasets).toHaveLength(3);
    // One parse serves the batch and the overview that follows it.
    expect(ctx.parseSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses the batch and saves nothing when a dataset has no mapping yet', async () => {
    const ctx = setup(dir);
    ctx.addDataset('pending', DataMigrationDatasetStatus.PENDING_MAPPING, ctx.mapping('REJECT_ON_CONFLICT'));
    ctx.addDataset('unmapped', DataMigrationDatasetStatus.UPLOADED);

    await expect(
      ctx.service.confirmAllDatasetMappings('u1', orgId, projectId, 'SKIP_DUPLICATES'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(ctx.datasetRepo.updateById).not.toHaveBeenCalled();
  });

  it('reuses parsed copybooks until a source file changes', async () => {
    const ctx = setup(dir);
    ctx.addDataset('pending', DataMigrationDatasetStatus.PENDING_MAPPING, ctx.mapping('REJECT_ON_CONFLICT'));

    await ctx.service.getOverview('u1', orgId, projectId);
    await ctx.service.getOverview('u1', orgId, projectId);
    expect(ctx.parseSpy).toHaveBeenCalledTimes(1);

    fs.writeFileSync(path.join(dir, 'sources', projectId, 'EXTRA.cpy'), ACCOUNT_CPY.replace(/ACCOUNT/g, 'OTHER'));
    const overview = await ctx.service.getOverview('u1', orgId, projectId);
    expect(ctx.parseSpy).toHaveBeenCalledTimes(2);
    expect(overview.copybooks.some((c) => c.id.toUpperCase().startsWith('EXTRA'))).toBe(true);
  });
});
