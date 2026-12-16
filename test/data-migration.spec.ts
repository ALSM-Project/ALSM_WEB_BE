import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require('jszip');
import { CobolCopybookParserService } from '../src/modules/data-migration/application/cobol-copybook-parser.service';
import {
  decodeCobolDisplayNumeric,
  maskSensitiveValue,
  normalizeDateValue,
  RecordParserValidatorService,
} from '../src/modules/data-migration/application/record-parser-validator.service';
import { DataMigrationTransformerService } from '../src/modules/data-migration/application/data-migration-transformer.service';
import { TargetSchemaIntrospectorService } from '../src/modules/data-migration/application/target-schema-introspector.service';
import { ExportCodeService } from '../src/modules/conversions/application/export-code.service';
import { ConversionJobStatus } from '../src/modules/conversions/domain/conversion-job.types';
import {
  DataMigrationDatasetRecord,
  DataMigrationDatasetStatus,
} from '../src/modules/data-migration/domain/data-migration.types';

const CARDDEMO_ROOT = path.resolve(__dirname, '../../ALSM_COBOL_SRC');
const HAS_CARDDEMO_FIXTURES =
  fs.existsSync(path.join(CARDDEMO_ROOT, 'cpy/CVACT01Y.cpy')) &&
  fs.existsSync(path.join(CARDDEMO_ROOT, 'data/acctdata.txt'));

describe('Enterprise VSAM-to-PostgreSQL Data Migration Engine', () => {
  const parser = new CobolCopybookParserService();
  const introspector = new TargetSchemaIntrospectorService();
  const validator = new RecordParserValidatorService();
  const transformer = new DataMigrationTransformerService(validator);

  it('decodes COBOL signed overpunch and implied decimals without floating-point loss', () => {
    expect(decodeCobolDisplayNumeric('00000001940{', 2)).toEqual({ ok: true, value: '194.00' });
    expect(decodeCobolDisplayNumeric('00000001940A', 2)).toEqual({ ok: true, value: '194.01' });
    expect(decodeCobolDisplayNumeric('00000001940}', 2)).toEqual({ ok: true, value: '-194.00' });
    expect(decodeCobolDisplayNumeric('00000001940J', 2)).toEqual({ ok: true, value: '-194.01' });
    expect(decodeCobolDisplayNumeric('00000001940r', 2)).toEqual({ ok: true, value: '-194.02' });
    expect(decodeCobolDisplayNumeric('9999999999999999I', 2)).toEqual({
      ok: true,
      value: '999999999999999.99',
    });
    expect(decodeCobolDisplayNumeric('00000000001', 0, 'INTEGER')).toEqual({ ok: true, value: '1' });
    expect(decodeCobolDisplayNumeric('00ABC', 0, 'INTEGER').ok).toBe(false);
  });

  it('validates ISO & compact COBOL calendar dates cleanly', () => {
    expect(normalizeDateValue('2025-02-28')).toEqual({ ok: true, value: '2025-02-28' });
    expect(normalizeDateValue('20250228')).toEqual({ ok: true, value: '2025-02-28' });
    expect(normalizeDateValue('        ')).toEqual({ ok: true, value: null });
    expect(normalizeDateValue('2025-02-30').ok).toBe(false);
  });

  it('masks sensitive PII values cleanly for UI previews and logs', () => {
    expect(maskSensitiveValue('123456789', 'cust_ssn')).toBe('*****6789');
    expect(maskSensitiveValue('secretpass', 'password_hash')).toBe('[REDACTED]');
    expect(maskSensitiveValue('999', 'cvv_cd')).toBe('[REDACTED]');
    expect(maskSensitiveValue('0500024453765740', 'card_num')).toBe('************5740');
  });

  it('parses hierarchical copybooks, detects COMP-3/OCCURS/REDEFINES, and parses independent non-CardDemo copybooks', () => {
    const nestedCpy = `
       01 TRAN-CAT-BAL-RECORD.
          05 TRAN-CAT-KEY.
             10 TRANCAT-ACCT-ID PIC 9(11).
             10 TRANCAT-TYPE-CD PIC X(02).
             10 TRANCAT-CD PIC 9(04).
          05 TRAN-CAT-BAL PIC S9(09)V99.
          05 FILLER PIC X(22).
    `;
    const [layout] = parser.parseCopybookContent('CVTRA01Y', 'CVTRA01Y.cpy', nestedCpy);
    expect(layout.recordLength).toBe(50);
    expect(layout.minMeaningfulLength).toBe(28);
    expect(layout.fields.map((f) => f.name)).toEqual([
      'TRANCAT-ACCT-ID',
      'TRANCAT-TYPE-CD',
      'TRANCAT-CD',
      'TRAN-CAT-BAL',
      'FILLER',
    ]);

    const complexCpy = `
       01 COMPLEX-REC.
          05 KEY-ID PIC 9(08).
          05 PACKED-AMT PIC S9(07)V99 COMP-3.
          05 BUCKET OCCURS 5 TIMES PIC 9(04).
          05 KEY-ALT REDEFINES KEY-ID PIC X(08).
    `;
    const [complex] = parser.parseCopybookContent('COMPLEX', 'COMPLEX.cpy', complexCpy);
    expect(complex.unsupportedFeatures.length).toBeGreaterThanOrEqual(3);

    // Non-CardDemo independent copybook (VPARBA8 style branch directory record)
    const independentCpy = `
      * TEST INDEPENDENT COPYBOOK
           02 PA8-STNCD PIC X(03).
           02 PA8-BOTCD PIC X(03).
           02 PA8-STNME PIC X(18).
           02 PA8-TELNO PIC X(13).
    `;
    const [indLayout] = parser.parseCopybookContent('VPARBA8', 'VPARBA8.CPY', independentCpy);
    expect(indLayout.recordLength).toBe(37);
    const indTables = introspector.introspectProjectTables([], [indLayout]);
    expect(indTables.some((t) => t.columns.some((c) => c.name === 'stncd'))).toBe(true);
  });

  it('detects stale mappings whenever copybook layout or PostgreSQL schema changes', () => {
    const cpyV1 = parser.parseCopybookContent('TESTCPY', 'TESTCPY.cpy', '01 TEST-REC.\n 05 ID PIC 9(05).\n 05 NAME PIC X(10).');
    const cpyV2 = parser.parseCopybookContent('TESTCPY', 'TESTCPY.cpy', '01 TEST-REC.\n 05 ID PIC 9(05).\n 05 NAME PIC X(20).');
    const tablesV1 = introspector.introspectProjectTables([], cpyV1);
    const tablesV2 = introspector.introspectProjectTables([], cpyV2);

    const mapping = introspector.suggestMapping('testdata.txt', 15, 'FIXED_WIDTH_LINE', undefined, cpyV1, tablesV1)!;
    expect(mapping).toBeDefined();
    expect(introspector.evaluateMappingStaleness(mapping, cpyV1, tablesV1).stale).toBe(false);
    expect(introspector.evaluateMappingStaleness(mapping, cpyV2, tablesV2).stale).toBe(true);
  });

  it('rejects binary/EBCDIC raw payloads cleanly instead of corrupting fields', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-bin-'));
    try {
      const binPath = path.join(tmpDir, 'acctdata.dat');
      fs.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0xf0, 0xf1, 0x00, 0xff, 0xfe, 0x9c, 0x00, 0x00]));
      const detected = validator.detectFileSample(binPath, 10);
      expect(detected.encodingStatus).toBe('UNSUPPORTED_BINARY_OR_EBCDIC');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates and transforms a standalone non-CardDemo COBOL CSV dataset & generates manifest/scripts without hardcoded secrets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-ind-'));
    try {
      const customCpy = parser.parseCopybookContent(
        'BRANCHREC',
        'BRANCHREC.cpy',
        '01 BRANCH-RECORD.\n 05 BRANCH-CODE PIC X(04).\n 05 BRANCH-NAME PIC X(30).\n 05 ACTIVE-BAL PIC S9(07)V99.',
      );
      const customTables = introspector.introspectProjectTables([], customCpy);
      const csvPath = path.join(tmpDir, 'branches.csv');
      fs.writeFileSync(
        csvPath,
        'branch_code,branch_name,active_bal\nB001,Downtown Main,1500.50\nB002,"North, Branch",-42.25\n',
        'utf8',
      );
      const sample = validator.detectFileSample(csvPath, fs.statSync(csvPath).size);
      expect(sample.format).toBe('CSV');
      const mapping = introspector.suggestMapping(
        'branches.csv',
        sample.detectedLineLength,
        sample.format,
        sample.csvHeaders,
        customCpy,
        customTables,
      )!;
      expect(mapping.targetTableName).toBe('branch');

      const dataset: DataMigrationDatasetRecord = {
        id: 'ds-ind-1',
        organizationId: 'org-1',
        projectId: 'proj-ind',
        fileName: 'branches.csv',
        extension: '.csv',
        storageRelativePath: 'data-migration/proj-ind/raw/branches.csv',
        sizeBytes: fs.statSync(csvPath).size,
        sha256: 'abc',
        status: DataMigrationDatasetStatus.MAPPED,
        detectedFormat: 'CSV',
        estimatedRecordCount: 2,
        mapping,
        uploadedBy: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const outDir = path.join(tmpDir, 'out');
      const result = await transformer.transformDatasetToCsv({
        dataset,
        sourceFilePath: csvPath,
        outputDirAbs: outDir,
        preparedRelPath: 'data/datasets/branch.csv',
        rejectedRelPath: 'data/reports/ds-ind-1-rejected.csv',
        reportRelPath: 'data/reports/ds-ind-1-report.json',
        mapping,
        targetTable: customTables[0],
      });

      expect(result.datasetSummary.sourceRecords).toBe(2);
      expect(result.datasetSummary.preparedRecords).toBe(2);
      expect(result.datasetSummary.rejectedRecords).toBe(0);
      const csvOut = fs.readFileSync(path.join(outDir, 'prepared', 'branch.csv'), 'utf8');
      expect(csvOut).toContain('B001,Downtown Main,1500.50');
      expect(csvOut).toContain('B002,"North, Branch",-42.25');

      dataset.status = DataMigrationDatasetStatus.DATA_PREPARED;
      dataset.transformArtifact = result.datasetSummary;
      const manifest = transformer.buildImportManifest('proj-ind', 'Branch Portal', customTables, [dataset]);
      const sh = transformer.buildImportShellScript(manifest);
      const ps1 = transformer.buildImportPowerShellScript(manifest);
      expect(sh).toContain('DB_PASSWORD:?');
      expect(sh).not.toContain('carddemo');
      expect(ps1).toContain('$env:DB_PASSWORD');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const runIfCardDemo = HAS_CARDDEMO_FIXTURES ? it : it.skip;

  runIfCardDemo('parses & transforms real CardDemo fixtures accurately across all nine datasets', async () => {
    const cpyDir = path.join(CARDDEMO_ROOT, 'cpy');
    const cblDir = path.join(CARDDEMO_ROOT, 'cbl');
    const dataDir = path.join(CARDDEMO_ROOT, 'data');

    const sources = [
      ...fs.readdirSync(cpyDir).map((name) => ({
        name,
        content: fs.readFileSync(path.join(cpyDir, name), 'utf8'),
      })),
      ...fs
        .readdirSync(cblDir)
        .filter((f) => ['CBACT01C.cbl', 'CBCUS01C.cbl', 'CBTRN01C.cbl', 'CBACT02C.cbl', 'CBACT03C.cbl'].includes(f))
        .map((name) => ({
          name,
          content: fs.readFileSync(path.join(cblDir, name), 'utf8'),
        })),
    ];

    const copybooks = parser.parseSourceFiles(sources);
    const tables = introspector.getAllKnownVsamMappings();
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-carddemo-'));

    try {
      const scenarios = [
        { file: 'acctdata.txt', expectedTable: 'accounts', expectedCount: 50 },
        { file: 'custdata.txt', expectedTable: 'customers', expectedCount: 50 },
        { file: 'carddata.txt', expectedTable: 'credit_cards', expectedCount: 50 },
        { file: 'cardxref.txt', expectedTable: 'card_cross_references', expectedCount: 50 },
        { file: 'dailytran.txt', expectedTable: 'daily_transactions', expectedCount: 300 },
        { file: 'trantype.txt', expectedTable: 'transaction_types', expectedCount: 7 },
        { file: 'discgrp.txt', expectedTable: 'disclosure_groups', expectedCount: 51 },
        { file: 'tcatbal.txt', expectedTable: 'transaction_category_balances', expectedCount: 50 },
        { file: 'trancatg.txt', expectedTable: 'transaction_categories', expectedCount: 18 },
      ];

      for (const sc of scenarios) {
        const filePath = path.join(dataDir, sc.file);
        const sizeBytes = fs.statSync(filePath).size;
        const sample = validator.detectFileSample(filePath, sizeBytes);
        const mapping = introspector.suggestMapping(
          sc.file,
          sample.detectedLineLength,
          sample.format,
          sample.csvHeaders,
          copybooks,
          tables,
        );
        expect(sample.estimatedRecordCount).toBe(sc.expectedCount);
        expect(mapping).toBeDefined();
        expect(mapping!.targetTableName).toBe(sc.expectedTable);

        const targetTable = tables.find((t) => t.tableName === sc.expectedTable)!;
        const copybook = copybooks.find((c) => c.id === mapping!.copybookId)!;
        const validated = await validator.validateDatasetFile({
          filePath,
          sizeBytes,
          mapping: mapping!,
          copybook,
          targetTable,
        });
        expect(validated.summary.totalRecords).toBe(sc.expectedCount);
        expect(validated.summary.validRecords).toBe(sc.expectedCount);
        expect(validated.summary.passed).toBe(true);

        if (sc.file === 'custdata.txt') {
          expect(validated.previewRows[0].parsedColumns.ssn).toBe('[masked]');
        }

        const out = await transformer.transformDatasetToCsv({
          dataset: {
            id: `ds-${sc.expectedTable}`,
            organizationId: 'org-1',
            projectId: 'proj-card',
            fileName: sc.file,
            extension: '.txt',
            storageRelativePath: sc.file,
            sizeBytes,
            sha256: 'hash',
            status: DataMigrationDatasetStatus.VALIDATED,
            detectedFormat: sample.format,
            estimatedRecordCount: sc.expectedCount,
            mapping,
            uploadedBy: 'u1',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          sourceFilePath: filePath,
          outputDirAbs: tmpOut,
          preparedRelPath: `data/datasets/${sc.expectedTable}.csv`,
          rejectedRelPath: `data/reports/ds-${sc.expectedTable}-rejected.csv`,
          reportRelPath: `data/reports/ds-${sc.expectedTable}-report.json`,
          mapping: mapping!,
          copybook,
          targetTable,
        });
        expect(out.datasetSummary.preparedRecords).toBe(sc.expectedCount);
        expect(out.datasetSummary.rejectedRecords).toBe(0);
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('uses the entire declared key, keeps valid rows after an invalid one, and reports only masked values', async () => {
    const table = introspector.parseCreateTableSql(
      'CREATE TABLE category (part_a VARCHAR(6), part_b VARCHAR(6), amount NUMERIC(12, 3), PRIMARY KEY (part_a, part_b));',
    )[0];
    expect(table.primaryKeyColumns).toEqual(['part_a', 'part_b']);
    expect(table.columns.slice(0, 2).every((column) => column.isPrimaryKey && !column.nullable)).toBe(true);
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-composite-key-'));
    try {
      const fileName = 'categories.csv';
      const filePath = path.join(tmpOut, fileName);
      fs.writeFileSync(filePath, 'part_a,part_b,amount\na|b,c,INVALIDTOKEN\na|b,c,1.125\na,b|c,2.375\na|b,c,3.625\na,d,4.6251\n\n');
      const sizeBytes = fs.statSync(filePath).size;
      const headers = ['part_a', 'part_b', 'amount'];
      const mapping = introspector.suggestMapping(fileName, undefined, 'CSV', headers, [], [table])!;
      const options = {
        dataset: {
          id: 'dataset', organizationId: 'org', projectId: 'project', fileName,
          extension: '.csv', storageRelativePath: 'categories.csv', sizeBytes, sha256: 'sha',
          status: DataMigrationDatasetStatus.MAPPED, detectedFormat: 'CSV' as const,
          estimatedRecordCount: 6, mapping, uploadedBy: 'user', createdAt: new Date(), updatedAt: new Date(),
        },
        sourceFilePath: filePath,
        outputDirAbs: tmpOut,
        preparedRelPath: 'prepared.csv',
        rejectedRelPath: 'rejected.csv',
        reportRelPath: 'report.json',
        targetTable: table,
      };

      const skipMapping = { ...mapping, duplicatePolicy: 'SKIP_DUPLICATES' as const };
      const scan = await validator.validateDatasetFile({ filePath, sizeBytes, targetTable: table, mapping: skipMapping });
      expect(scan.summary).toMatchObject({ totalRecords: 6, validRecords: 2, invalidRecords: 3, duplicateKeyCount: 1 });
      const result = await transformer.transformDatasetToCsv({ ...options, mapping: skipMapping });
      expect(result.datasetSummary).toMatchObject({ sourceRecords: 6, preparedRecords: 2, rejectedRecords: 4, skippedDuplicateRecords: 1 });
      const rejected = fs.readFileSync(path.join(tmpOut, 'reports/rejected.csv'), 'utf8');
      expect(rejected).toContain('categories.csv,2,amount,amount,INVALID_NUMERIC');
      expect(rejected).toContain('DUPLICATE_PRIMARY_KEY_SKIPPED');
      expect(rejected).toContain('NUMERIC_OVERFLOW');
      expect(rejected).toContain('BLANK_RECORD');
      expect(rejected).toContain('suggested_resolution');
      expect(rejected).not.toContain('INVALIDTOKEN');
      expect(rejected).not.toContain('a|b');
      expect(fs.readFileSync(path.join(tmpOut, 'prepared/prepared.csv'), 'utf8')).toContain('a|b,c,1.125\na,b|c,2.375');

      await expect(transformer.transformDatasetToCsv({ ...options, mapping })).rejects.toThrow('4 rejected record(s)');
      const upsert = await transformer.transformDatasetToCsv({ ...options, mapping: { ...mapping, duplicatePolicy: 'UPSERT' } });
      expect(upsert.datasetSummary).toMatchObject({ preparedRecords: 2, rejectedRecords: 3, skippedDuplicateRecords: 1 });
      expect(fs.readFileSync(path.join(tmpOut, 'prepared/prepared.csv'), 'utf8')).toContain('a|b,c,3.625');
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('detects the physical group key for an inline COBOL FD layout and slices UTF-8 fields by byte', () => {
    const [copybook] = parser.parseSourceFiles([{
      name: 'RATES.cbl',
      content: [
        'SELECT RATES-FILE ASSIGN TO RATES RECORD KEY IS RATE-KEY.',
        'FD RATES-FILE.',
        '01 RATE-RECORD.',
        '  05 RATE-KEY.',
        '    10 REGION PIC X(02).',
        '    10 CODE PIC X(02).',
        '  05 AMOUNT PIC S99V99.',
        '  05 FILLER PIC X(1).',
      ].join('\n'),
    }]);
    expect(copybook.recordKeyFields).toEqual(['REGION', 'CODE']);
    const [table] = introspector.introspectProjectTables([], [copybook]);
    expect(table.primaryKeyColumns).toEqual(['region', 'code']);
    const rules = introspector.buildFieldMappings(copybook, table);
    const row = validator.parseMappedRecord('é01019J', 1, rules, table, true, copybook);
    expect(row).toMatchObject({ columns: { region: 'é', code: '01', amount: '-1.91' }, issues: [] });
    expect(row.key).toBe('["é","01"]');
  });

  it('keeps Export Option A free of customer data and gates Option B until prepared artifacts exist', async () => {
    const jobs = {
      listByScreen: jest.fn().mockResolvedValue([
        {
          id: 'j1',
          status: ConversionJobStatus.COMPLETED,
          resultReference: 'conversions/p1/j1',
          toolVersion: 'tool2java',
          completedAt: new Date(),
        },
      ]),
    };
    const storage = {
      readFiles: jest.fn().mockResolvedValue([
        {
          relativePath: 'jp/co/alsm/batch/jobs/cbact01c/Cbact01cJob.java',
          content: Buffer.from(
            'package jp.co.alsm.batch.jobs.cbact01c;\npublic class Cbact01cJob { String fd = "ACCTFILE"; }',
          ),
        },
      ]),
    };
    const orgCtx = { resolve: jest.fn().mockResolvedValue({ id: 'org-1' }) };
    const projSvc = { getForOrganization: jest.fn().mockResolvedValue({ id: 'p1', name: 'DemoApp' }) };
    const dataMig = {
      getOverview: jest.fn().mockResolvedValue({ isTrial: false }),
      getPreparedExportBundleArtifacts: jest.fn().mockResolvedValue({
        ready: true,
        hasDatasets: true,
        skipped: false,
        files: [
          { path: 'data/datasets/accounts.csv', content: 'acct_id,active_status\n1,Y\n' },
          { path: 'data/import-manifest.json', content: '{"importOrder":["accounts"]}' },
          { path: 'scripts/import-data.sh', content: '#!/usr/bin/env bash\necho ok\n' },
        ],
        manifest: {
          importOrder: ['accounts'],
          tables: [
            {
              tableName: 'accounts',
              sourceFileName: 'acctdata.txt',
              sourceRecords: 1,
              preparedRecords: 1,
              rejectedRecords: 0,
            },
          ],
        },
      }),
    };

    const exportSvc = new ExportCodeService(
      jobs as never,
      storage as never,
      orgCtx as never,
      projSvc as never,
      dataMig as never,
    );

    const optAZip = await exportSvc.generateZipBuffer('u1', 'org-1', 'p1', {
      projectId: 'p1',
      projectName: 'DemoApp',
      outputOption: 'scaffold',
      frameworkTarget: 'java-17',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: false,
      includeUnitTests: true,
      includeStorybook: false,
      includeDocumentation: true,
      includeMigratedData: false,
      selectedScreenIds: ['s1'],
    });
    const zipA = await JSZip.loadAsync(optAZip.buffer);
    expect(zipA.file('data/datasets/accounts.csv')).toBeNull();
    expect(zipA.file('scripts/import-data.sh')).toBeNull();
    const composeA = await zipA.file('compose.yml')!.async('string');
    expect(composeA).not.toContain('data-seed:');

    const optBZip = await exportSvc.generateZipBuffer('u1', 'org-1', 'p1', {
      projectId: 'p1',
      projectName: 'DemoApp',
      outputOption: 'scaffold',
      frameworkTarget: 'java-17',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: false,
      includeUnitTests: true,
      includeStorybook: false,
      includeDocumentation: true,
      includeMigratedData: true,
      selectedScreenIds: ['s1'],
    });
    const zipB = await JSZip.loadAsync(optBZip.buffer);
    expect(zipB.file('data/datasets/accounts.csv')).not.toBeNull();
    expect(zipB.file('scripts/import-data.sh')).not.toBeNull();
    const composeB = await zipB.file('compose.yml')!.async('string');
    expect(composeB).toContain('data-seed:');
    expect(composeB).toContain('--if-empty');
    const readmeB = await zipB.file('README.md')!.async('string');
    expect(readmeB).toContain('Legacy Data Migration & Import');

    // Incomplete state guard
    dataMig.getPreparedExportBundleArtifacts.mockResolvedValueOnce({
      ready: false,
      hasDatasets: true,
      skipped: false,
      incompleteReason: 'Datasets not yet transformed cleanly: acctdata.txt (PENDING_MAPPING)',
      files: [],
    });
    await expect(
      exportSvc.generateZipBuffer('u1', 'org-1', 'p1', {
        projectId: 'p1',
        projectName: 'DemoApp',
        outputOption: 'scaffold',
        frameworkTarget: 'java-17',
        stylingOption: 'tailwind',
        includeTypeScriptStrict: false,
        includeUnitTests: true,
        includeStorybook: false,
        includeDocumentation: true,
        includeMigratedData: true,
        selectedScreenIds: ['s1'],
      }),
    ).rejects.toThrow();
  });
});
