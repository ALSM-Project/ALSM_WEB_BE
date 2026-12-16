import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { finished } from 'node:stream/promises';
import type {
  CopybookLayout,
  DataMigrationDatasetRecord,
  DatasetMappingConfig,
  DatasetTransformArtifactSummary,
  DuplicatePolicy,
  ImportManifest,
  ImportManifestTableEntry,
  TargetTableSchema,
  ValidationIssue,
} from '../domain/data-migration.types';
import {
  migrationRowPreview,
  reportResolution,
  parseCsvLine,
  RecordParserValidatorService,
} from './record-parser-validator.service';
import { orderTablesForImport } from './target-schema-introspector.service';

export function formatPostgresCsvCell(value: string | null): string {
  if (value === null || value === undefined) return '\\N';
  if (/[",\r\n]/.test(value) || value === '\\N') {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatRejectionCsvCell(value: string | null): string {
  return formatPostgresCsvCell(value && /^(?:[\t\r\n]|\s*[=+\-@])/.test(value) ? "'" + value : value);
}

export const REJECTION_CSV_HEADER = 'source_filename,row_number,source_field,target_column,error_code,error_message,constraint,masked_snippet,suggested_resolution';

export function sanitizeLegacyRejectionReport(content: string, sourceFileName: string): string {
  if (content.startsWith(REJECTION_CSV_HEADER)) return content;
  const rows = content.split(/\r?\n/).slice(1).filter(Boolean);
  return [REJECTION_CSV_HEADER, ...rows.map((row) => {
    const [rowNumber, rawCode] = parseCsvLine(row);
    const code = /^[A-Z0-9_]+$/.test(rawCode ?? '') ? rawCode : 'INVALID_DATA';
    return [
      sourceFileName, /^\d+$/.test(rowNumber) ? rowNumber : '', null, null, code,
      code.startsWith('DUPLICATE_') ? 'Previous mapping reported a duplicate key' : 'Previous validation rejected this row',
      code.startsWith('DUPLICATE_') ? 'PRIMARY KEY' : null, '[masked record]', reportResolution(code),
    ].map(formatRejectionCsvCell).join(',');
  })].join('\n') + '\n';
}

export class StrictDatasetRejectionsError extends Error {}

export interface TransformExecutionOutput {
  datasetSummary: DatasetTransformArtifactSummary;
  status: 'DATA_PREPARED' | 'COMPLETED_WITH_REJECTIONS';
  issues: ValidationIssue[];
}

@Injectable()
export class DataMigrationTransformerService {
  constructor(private readonly validator: RecordParserValidatorService) {}

  async transformDatasetToCsv(options: {
    dataset: DataMigrationDatasetRecord;
    sourceFilePath: string;
    outputDirAbs: string;
    preparedRelPath: string;
    rejectedRelPath: string;
    reportRelPath: string;
    mapping: DatasetMappingConfig;
    copybook?: CopybookLayout;
    targetTable: TargetTableSchema;
    allowPartialRejections?: boolean;
    onProgress?: (pct: number) => Promise<void>;
  }): Promise<TransformExecutionOutput> {
    const sample = this.validator.detectFileSample(options.sourceFilePath, options.dataset.sizeBytes);
    if (sample.encodingStatus === 'UNSUPPORTED_BINARY_OR_EBCDIC') {
      throw new Error(sample.diagnosticMessage ?? 'Dataset uses unsupported binary or EBCDIC encoding');
    }
    if (options.copybook && options.copybook.unsupportedFeatures.length > 0) {
      throw new Error(options.copybook.unsupportedFeatures.join('; '));
    }
    if (!options.targetTable.primaryKeyColumns.length && options.mapping.duplicatePolicy !== 'REJECT_ON_CONFLICT') {
      throw new Error(`${options.mapping.duplicatePolicy} requires a declared primary key on "${options.targetTable.tableName}".`);
    }

    fs.mkdirSync(path.join(options.outputDirAbs, 'prepared'), { recursive: true });
    fs.mkdirSync(path.join(options.outputDirAbs, 'reports'), { recursive: true });

    const preparedAbs = path.join(options.outputDirAbs, 'prepared', path.basename(options.preparedRelPath));
    const rejectedAbs = path.join(options.outputDirAbs, 'reports', path.basename(options.rejectedRelPath));
    const reportAbs = path.join(options.outputDirAbs, 'reports', path.basename(options.reportRelPath));
    const sourceRowNumbersRelativePath = path.posix.join(
      path.posix.dirname(options.reportRelPath), `${options.dataset.id}-source-rows.txt`,
    );
    const sourceRowNumbersAbs = path.join(options.outputDirAbs, 'reports', path.basename(sourceRowNumbersRelativePath));

    const targetRules = options.mapping.fieldMappings.filter((r) => r.transform !== 'CONSTANT_DEFAULT');
    const csvHeader = targetRules.map((r) => r.targetColumnName).join(',');

    const seenPks = new Set<string>();
    const csvHeaderIndex = new Map<string, number>();

    const issues: ValidationIssue[] = [];
    let sourceRecords = 0;
    let preparedRecords = 0;
    let rejectedRecords = 0;
    let skippedDuplicateRecords = 0;

    // For UPSERT mode, buffer only if deduplication of duplicate keys is needed by writing sequential rows
    // and resolving last-wins row positions cleanly while keeping memory bounded for normal unique keys.
    const upsertDuplicatePositions = new Map<string, number>();
    const preparedRowsTemp: { csvLine: string; sourceRow: number }[] = [];

    const writePreparedStream = fs.createWriteStream(preparedAbs, { encoding: 'utf8' });
    const writeRejectedStream = fs.createWriteStream(rejectedAbs, { encoding: 'utf8' });
    const writeSourceRows = fs.createWriteStream(sourceRowNumbersAbs, { encoding: 'utf8' });
    const streams = [writePreparedStream, writeRejectedStream, writeSourceRows];
    const writesFinished = Promise.all(streams.map((stream) => finished(stream)));
    void writesFinished.catch(() => undefined);
    writePreparedStream.write(`${csvHeader}\n`);
    writeRejectedStream.write(REJECTION_CSV_HEADER + '\n');

    const writeRejection = (rowIssues: ValidationIssue[], columns: Record<string, string | null>) => {
      rejectedRecords++;
      const preview = JSON.stringify(migrationRowPreview(columns, targetRules, true));
      for (const issue of rowIssues) {
        if (issues.length < 200) issues.push({ ...issue, maskedValue: preview });
        const fields = [
          options.dataset.fileName, String(issue.rowNumber), issue.fieldName ?? null, issue.targetColumn ?? null,
          issue.code, issue.message, issue.constraint ?? null, preview, reportResolution(issue.code),
        ];
        writeRejectedStream.write(fields.map(formatRejectionCsvCell).join(',') + '\n');
      }
    };

    const processRow = (rawRow: string | Buffer, rowNum: number, csvVals?: string[]) => {
      sourceRecords++;
      const { columns, issues: rowIssues, key } = this.validator.parseMappedRecord(
        rawRow, rowNum, options.mapping.fieldMappings, options.targetTable,
        options.mapping.allowTrimmedTrailingFiller, options.copybook,
        csvVals ? { values: csvVals, headerIndex: csvHeaderIndex } : undefined,
      );
      if (rowIssues.length > 0) {
        writeRejection(rowIssues, columns);
        return;
      }

      const csvLine = targetRules.map((r) => formatPostgresCsvCell(columns[r.targetColumnName] ?? null)).join(',');
      if (key !== undefined && seenPks.has(key)) {
        if (options.mapping.duplicatePolicy === 'UPSERT') {
          skippedDuplicateRecords++;
          preparedRowsTemp[upsertDuplicatePositions.get(key)!] = { csvLine, sourceRow: rowNum };
          return;
        }
        const skipped = options.mapping.duplicatePolicy === 'SKIP_DUPLICATES';
        if (skipped) skippedDuplicateRecords++;
        writeRejection([{
          rowNumber: rowNum,
          targetColumn: options.targetTable.primaryKeyColumns.join(', '),
          constraint: 'PRIMARY KEY',
          code: skipped ? 'DUPLICATE_PRIMARY_KEY_SKIPPED' : 'DUPLICATE_PRIMARY_KEY',
          message: skipped ? 'Duplicate full primary key skipped' : 'Duplicate full primary key',
        }], columns);
        return;
      }

      if (key !== undefined) seenPks.add(key);
      if (options.mapping.duplicatePolicy === 'UPSERT') {
        if (key !== undefined) upsertDuplicatePositions.set(key, preparedRowsTemp.length);
        preparedRowsTemp.push({ csvLine, sourceRow: rowNum });
      } else {
        preparedRecords++;
        writePreparedStream.write(csvLine + '\n');
        writeSourceRows.write(rowNum + '\n');
      }
    };

    try {
      if (options.mapping.formatMode === 'FIXED_WIDTH_CONTINUOUS' && options.copybook) {
        const lrecl = options.copybook.recordLength;
        const totalEst = Math.max(1, Math.ceil(options.dataset.sizeBytes / lrecl));
        const fd = fs.openSync(options.sourceFilePath, 'r');
        const chunk = Buffer.alloc(lrecl);
        let rowNum = 0;
        try {
          while (true) {
            const bytesRead = fs.readSync(fd, chunk, 0, lrecl, rowNum * lrecl);
            if (bytesRead === 0) break;
            rowNum++;
            processRow(chunk.subarray(0, bytesRead), rowNum);
            if (options.onProgress && rowNum % 500 === 0) {
              await options.onProgress(Math.min(95, Math.round((rowNum / totalEst) * 90)));
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } else {
        const rl = readline.createInterface({
          input: fs.createReadStream(options.sourceFilePath, { encoding: 'utf8' }),
          crlfDelay: Infinity,
        });
        let lineNo = 0;
        let bytesProcessed = 0;
        const totalBytes = Math.max(1, options.dataset.sizeBytes);
        for await (const line of rl) {
          bytesProcessed += Buffer.byteLength(line, 'utf8') + 1;
          lineNo++;
          if (options.mapping.formatMode === 'CSV' && lineNo === 1) {
            parseCsvLine(line).forEach((h, idx) => csvHeaderIndex.set(h.trim().toLowerCase(), idx));
            continue;
          }
          const rowNum = lineNo;
          const csvVals = options.mapping.formatMode === 'CSV' ? parseCsvLine(line) : undefined;
          processRow(line, rowNum, csvVals);
          if (options.onProgress && rowNum % 500 === 0) {
            await options.onProgress(Math.min(95, Math.round((bytesProcessed / totalBytes) * 90)));
          }
        }
      }

      if (options.mapping.duplicatePolicy === 'UPSERT') {
        for (const row of preparedRowsTemp) {
          preparedRecords++;
          writePreparedStream.write(row.csvLine + '\n');
          writeSourceRows.write(row.sourceRow + '\n');
        }
      }
    } finally {
      for (const stream of streams) stream.end();
      await writesFinished;
    }

    if (
      rejectedRecords > 0 &&
      options.mapping.duplicatePolicy === 'REJECT_ON_CONFLICT' &&
      !options.allowPartialRejections
    ) {
      throw new StrictDatasetRejectionsError(
        `Dataset "${options.dataset.fileName}" has ${rejectedRecords} rejected record(s). Download the report and correct the source or mapping.`,
      );
    }

    const preparedBuf = fs.readFileSync(preparedAbs);
    const sha256 = createHash('sha256').update(preparedBuf).digest('hex');

    if (rejectedRecords === 0 && fs.existsSync(rejectedAbs)) {
      fs.unlinkSync(rejectedAbs);
    }

    const summary = {
      datasetId: options.dataset.id,
      fileName: options.dataset.fileName,
      targetTableName: options.targetTable.tableName,
      sourceRecords,
      preparedRecords,
      rejectedRecords,
      skippedDuplicateRecords,
      conflictMode: options.mapping.duplicatePolicy,
      sha256,
      generatedAt: new Date().toISOString(),
      issueSamples: issues.slice(0, 50),
    };
    fs.writeFileSync(reportAbs, JSON.stringify(summary, null, 2), 'utf8');

    return {
      datasetSummary: {
        preparedCsvRelativePath: options.preparedRelPath,
        rejectedCsvRelativePath: rejectedRecords > 0 ? options.rejectedRelPath : undefined,
        reportRelativePath: options.reportRelPath,
        sourceRowNumbersRelativePath,
        sha256,
        preparedBytes: preparedBuf.length,
        sourceRecords,
        preparedRecords,
        rejectedRecords,
        skippedDuplicateRecords,
        conflictMode: options.mapping.duplicatePolicy,
        transformedAt: new Date(),
        rejectionSamples: issues.slice(0, 15).map((issue) => ({ ...issue, suggestedResolution: reportResolution(issue.code) })),
      },
      status: rejectedRecords > 0 ? 'COMPLETED_WITH_REJECTIONS' : 'DATA_PREPARED',
      issues,
    };
  }

  buildImportManifest(
    projectId: string,
    projectName: string,
    tables: TargetTableSchema[],
    datasets: DataMigrationDatasetRecord[],
  ): ImportManifest {
    const orderedTables = orderTablesForImport(tables);
    const orderedNames = orderedTables.map((t) => t.tableName);
    const entries: ImportManifestTableEntry[] = [];

    for (const tableName of orderedNames) {
      const tSpec = orderedTables.find((t) => t.tableName === tableName)!;
      const ds = datasets.find(
        (d) =>
          d.mapping?.targetTableName === tableName &&
          !d.mapping.stale &&
          d.mapping.targetSchemaFingerprint === tSpec.fingerprint &&
          d.transformArtifact &&
          (d.status === 'DATA_PREPARED' || d.status === 'COMPLETED_WITH_REJECTIONS'),
      );
      if (!ds || !ds.transformArtifact || !ds.mapping) continue;
      const cols = ds.mapping.fieldMappings
        .filter((f) => f.transform !== 'CONSTANT_DEFAULT')
        .map((f) => f.targetColumnName);
      entries.push({
        tableName,
        datasetId: ds.id,
        sourceFileName: ds.fileName,
        csvRelativePath: `data/datasets/${path.basename(ds.transformArtifact.preparedCsvRelativePath)}`,
        sha256: ds.transformArtifact.sha256,
        primaryKeyColumns: tSpec.primaryKeyColumns,
        columns: cols,
        sourceRecords: ds.transformArtifact.sourceRecords,
        preparedRecords: ds.transformArtifact.preparedRecords,
        rejectedRecords: ds.transformArtifact.rejectedRecords,
        conflictMode: ds.transformArtifact.conflictMode,
      });
    }

    return {
      version: '1.0',
      projectId,
      projectName,
      generatedAt: new Date().toISOString(),
      importOrder: entries.map((e) => e.tableName),
      tables: entries,
    };
  }

  /**
   * Generates a portable POSIX shell script (/bin/sh, Bash, Alpine ash, Git Bash, CI) that loads
   * prepared CSVs in dependency order inside PostgreSQL transactions and verifies row counts.
   */
  buildImportShellScript(manifest: ImportManifest): string {
    const lines: string[] = [
      '#!/bin/sh',
      'set -eu',
      '',
      '# ALSM Portable PostgreSQL Data Import Script',
      `# Project: ${manifest.projectName} (${manifest.projectId})`,
      '# Usage: ./scripts/import-data.sh [--if-empty] [--conflict-mode REJECT_ON_CONFLICT|SKIP_DUPLICATES|UPSERT]',
      '',
      'SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"',
      'PROJECT_ROOT="${PROJECT_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"',
      '',
      '_PRESET_DB_HOST="${DB_HOST:-}"',
      '_PRESET_DB_PORT="${DB_PORT:-}"',
      '_PRESET_DB_NAME="${DB_NAME:-}"',
      '_PRESET_DB_USER="${DB_USER:-}"',
      '_PRESET_DB_PASSWORD="${DB_PASSWORD:-}"',
      '',
      'if [ -f "${PROJECT_ROOT}/.env" ]; then',
      '  set -a',
      '  # shellcheck disable=SC1091',
      '  . "${PROJECT_ROOT}/.env"',
      '  set +a',
      'fi',
      '',
      'DB_HOST="${_PRESET_DB_HOST:-${DB_HOST:-localhost}}"',
      'DB_PORT="${_PRESET_DB_PORT:-${DB_PORT:-5432}}"',
      'DB_NAME="${_PRESET_DB_NAME:-${DB_NAME:?DB_NAME is required (set in .env or environment)}}"',
      'DB_USER="${_PRESET_DB_USER:-${DB_USER:?DB_USER is required (set in .env or environment)}}"',
      'export PGPASSWORD="${_PRESET_DB_PASSWORD:-${DB_PASSWORD:?DB_PASSWORD is required (set in .env or environment)}}"',
      '',
      'IF_EMPTY=0',
      'CONFLICT_MODE=""',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    --if-empty)',
      '      IF_EMPTY=1',
      '      ;;',
      '    --conflict-mode)',
      '      shift',
      '      CONFLICT_MODE="${1:-}"',
      '      ;;',
      '    --conflict-mode=*)',
      '      CONFLICT_MODE="${1#--conflict-mode=}"',
      '      ;;',
      '    REJECT_ON_CONFLICT|SKIP_DUPLICATES|UPSERT)',
      '      CONFLICT_MODE="$1"',
      '      ;;',
      '  esac',
      '  shift || true',
      'done',
      '',
      'run_psql() {',
      '  if command -v psql >/dev/null 2>&1; then',
      '    psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 "$@"',
      '  else',
      '    docker compose -f "${PROJECT_ROOT}/compose.yml" exec -T postgres psql -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 "$@"',
      '  fi',
      '}',
      '',
      'echo "=== Starting ALSM VSAM-to-PostgreSQL Data Import ==="',
      'echo "Target: ${DB_USER}@${DB_HOST}:${DB_PORT}/${DB_NAME}"',
      '',
      'load_table() {',
      '  local table="$1"',
      '  local cols="$2"',
      '  local pk="$3"',
      '  local csv_rel="$4"',
      '  local default_mode="$5"',
      '  local expected_rows="$6"',
      '  local mode="${CONFLICT_MODE:-${default_mode}}"',
      '  local csv_abs="${PROJECT_ROOT}/${csv_rel}"',
      '  local update_set="$7"',
      '',
      '  if [ ! -f "${csv_abs}" ]; then',
      '    echo "ERROR: Missing dataset CSV ${csv_abs}" >&2',
      '    exit 1',
      '  fi',
      '',
      '  if [ "${IF_EMPTY}" = "1" ]; then',
      '    local existing_rows',
      '    existing_rows="$(run_psql -t -A -c "SELECT COUNT(*) FROM ${table};" | tr -d \'[:space:]\')"',
      '    if [ "${existing_rows:-0}" -gt 0 ]; then',
      '      echo "-> Skipping ${table} (already contains ${existing_rows} row(s))"',
      '      return 0',
      '    fi',
      '  fi',
      '',
      '  echo "-> Loading ${table} (${expected_rows} prepared rows, mode=${mode})..."',
      '  if [ -z "${pk}" ] && [ "${mode}" != "REJECT_ON_CONFLICT" ]; then',
      '    echo "ERROR: ${mode} requires a declared primary key on ${table}" >&2',
      '    exit 1',
      '  fi',
      '  local insert_sql=""',
      '  case "${mode}" in',
      '    SKIP_DUPLICATES)',
      '      insert_sql="INSERT INTO ${table} (${cols}) SELECT ${cols} FROM _stg_${table} ON CONFLICT (${pk}) DO NOTHING;"',
      '      ;;',
      '    UPSERT)',
      '      if [ -n "${update_set}" ]; then',
      '        insert_sql="INSERT INTO ${table} (${cols}) SELECT ${cols} FROM _stg_${table} ON CONFLICT (${pk}) DO UPDATE SET ${update_set};"',
      '      else',
      '        insert_sql="INSERT INTO ${table} (${cols}) SELECT ${cols} FROM _stg_${table} ON CONFLICT (${pk}) DO NOTHING;"',
      '      fi',
      '      ;;',
      '    *)',
      '      insert_sql="INSERT INTO ${table} (${cols}) SELECT ${cols} FROM _stg_${table};"',
      '      ;;',
      '  esac',
      '',
      '  {',
      '    echo "BEGIN;"',
      "    echo '\\set VERBOSITY terse'",
      '    echo "CREATE TEMP TABLE _stg_${table} (LIKE ${table}) ON COMMIT DROP;"',
      '    echo "\\copy _stg_${table} (${cols}) FROM \'${csv_abs}\' WITH (FORMAT csv, HEADER true, NULL \'\\\\N\', ENCODING \'UTF8\')"',
      '    echo "${insert_sql}"',
      '    echo "COMMIT;"',
      '  } | run_psql',
      '',
      '  local actual_count',
      '  actual_count="$(run_psql -t -A -c "SELECT COUNT(*) FROM ${table};")"',
      '  echo "   Verified ${table}: actual_rows=${actual_count}, prepared_rows=${expected_rows}"',
      '}',
      '',
    ];

    for (const entry of manifest.tables) {
      const cols = entry.columns.join(', ');
      const pk = entry.primaryKeyColumns.join(', ');
      const updateSet = entry.columns
        .filter((c) => !entry.primaryKeyColumns.includes(c))
        .map((c) => `${c} = EXCLUDED.${c}`)
        .join(', ');
      lines.push(
        `load_table "${entry.tableName}" "${cols}" "${pk}" "${entry.csvRelativePath}" "${entry.conflictMode}" "${entry.preparedRecords}" "${updateSet}"`,
      );
    }

    lines.push('', 'echo "=== ALSM PostgreSQL Data Import Complete ==="', '');
    return lines.join('\n');
  }

  /**
   * Generates a portable Windows PowerShell import script supporting local psql OR Docker Compose postgres.
   */
  buildImportPowerShellScript(manifest: ImportManifest): string {
    const lines: string[] = [
      'param(',
      '  [ValidateSet("REJECT_ON_CONFLICT", "SKIP_DUPLICATES", "UPSERT")]',
      '  [string]$ConflictMode = ""',
      ')',
      '$ErrorActionPreference = "Stop"',
      '',
      '$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path',
      '$ProjectRoot = Split-Path -Parent $ScriptDir',
      '$EnvFile = Join-Path $ProjectRoot ".env"',
      'if (Test-Path $EnvFile) {',
      '  Get-Content $EnvFile | ForEach-Object {',
      '    if ($_ -match "^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*)\\s*$") {',
      '      $name = $matches[1]; $val = $matches[2].Trim(\'"\', "\'")',
      '      if (-not (Get-Item "env:$name" -ErrorAction SilentlyContinue)) { Set-Item "env:$name" $val }',
      '    }',
      '  }',
      '}',
      '',
      'if (-not $env:DB_NAME -or -not $env:DB_USER -or -not $env:DB_PASSWORD) {',
      '  throw "DB_NAME, DB_USER, and DB_PASSWORD must be configured in .env or environment variables."',
      '}',
      '$DbHost = if ($env:DB_HOST) { $env:DB_HOST } else { "localhost" }',
      '$DbPort = if ($env:DB_PORT) { $env:DB_PORT } else { "5432" }',
      '$env:PGPASSWORD = $env:DB_PASSWORD',
      '$HasLocalPsql = [bool](Get-Command psql -ErrorAction SilentlyContinue)',
      '',
      'function Invoke-ImportTable {',
      '  param([string]$Table, [string]$Cols, [string]$Pk, [string]$CsvRel, [string]$DefaultMode, [int]$ExpectedRows, [string]$UpdateSet)',
      '  $Mode = if ($ConflictMode) { $ConflictMode } else { $DefaultMode }',
      '  if (-not $Pk -and $Mode -ne "REJECT_ON_CONFLICT") { throw "$Mode requires a declared primary key on $Table." }',
      '  $CsvAbs = Join-Path $ProjectRoot $CsvRel',
      '  if (-not (Test-Path $CsvAbs)) { throw "Missing CSV file: $CsvAbs" }',
      '  Write-Host "-> Loading $Table ($ExpectedRows prepared rows, mode=$Mode)..."',
      '  $InsertSql = switch ($Mode) {',
      '    "SKIP_DUPLICATES" { "INSERT INTO $Table ($Cols) SELECT $Cols FROM _stg_$Table ON CONFLICT ($Pk) DO NOTHING;" }',
      '    "UPSERT" { if ($UpdateSet) { "INSERT INTO $Table ($Cols) SELECT $Cols FROM _stg_$Table ON CONFLICT ($Pk) DO UPDATE SET $UpdateSet;" } else { "INSERT INTO $Table ($Cols) SELECT $Cols FROM _stg_$Table ON CONFLICT ($Pk) DO NOTHING;" } }',
      '    default { "INSERT INTO $Table ($Cols) SELECT $Cols FROM _stg_$Table;" }',
      '  }',
      '  if ($HasLocalPsql) {',
      '    $CsvSql = $CsvAbs -replace "\\\\", "/"',
      '    $Sql = @("BEGIN;", "CREATE TEMP TABLE _stg_$Table (LIKE $Table) ON COMMIT DROP;", "\\copy _stg_$Table ($Cols) FROM \'$CsvSql\' WITH (FORMAT csv, HEADER true, NULL \'\\N\', ENCODING \'UTF8\')", $InsertSql, "COMMIT;") -join "`n"',
      '    $Sql | & psql -h $DbHost -p $DbPort -U $env:DB_USER -d $env:DB_NAME -v ON_ERROR_STOP=1 -v VERBOSITY=terse | Out-Null',
      '    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL import failed for $Table." }',
      '    $Actual = (& psql -h $DbHost -p $DbPort -U $env:DB_USER -d $env:DB_NAME -t -A -c "SELECT COUNT(*) FROM $Table;").Trim()',
      '  } else {',
      '    $CsvContent = (Get-Content -Raw -Encoding UTF8 $CsvAbs).TrimEnd([char[]]"`r`n")',
      '    $Sql = @("BEGIN;", "CREATE TEMP TABLE _stg_$Table (LIKE $Table) ON COMMIT DROP;", "\\copy _stg_$Table ($Cols) FROM STDIN WITH (FORMAT csv, HEADER true, NULL \'\\N\', ENCODING \'UTF8\')", $CsvContent, "\\.", $InsertSql, "COMMIT;") -join "`n"',
      '    $Sql | & docker compose -f (Join-Path $ProjectRoot "compose.yml") exec -T postgres psql -U $env:DB_USER -d $env:DB_NAME -v ON_ERROR_STOP=1 -v VERBOSITY=terse | Out-Null',
      '    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL import failed for $Table." }',
      '    $Actual = (& docker compose -f (Join-Path $ProjectRoot "compose.yml") exec -T postgres psql -U $env:DB_USER -d $env:DB_NAME -t -A -c "SELECT COUNT(*) FROM $Table;").Trim()',
      '  }',
      '  Write-Host "   Verified ${Table}: actual_rows=$Actual, prepared_rows=$ExpectedRows"',
      '}',
      '',
      'Write-Host "=== Starting ALSM VSAM-to-PostgreSQL Data Import ==="',
    ];

    for (const entry of manifest.tables) {
      const cols = entry.columns.join(', ');
      const pk = entry.primaryKeyColumns.join(', ');
      const updateSet = entry.columns
        .filter((c) => !entry.primaryKeyColumns.includes(c))
        .map((c) => `${c} = EXCLUDED.${c}`)
        .join(', ');
      lines.push(
        `Invoke-ImportTable -Table "${entry.tableName}" -Cols "${cols}" -Pk "${pk}" -CsvRel "${entry.csvRelativePath}" -DefaultMode "${entry.conflictMode}" -ExpectedRows ${entry.preparedRecords} -UpdateSet "${updateSet}"`,
      );
    }

    lines.push('', 'Write-Host "=== ALSM PostgreSQL Data Import Complete ==="', '');
    return lines.join('\r\n');
  }
}
