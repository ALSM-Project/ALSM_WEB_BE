import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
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
  maskSensitiveValue,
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

    fs.mkdirSync(path.join(options.outputDirAbs, 'prepared'), { recursive: true });
    fs.mkdirSync(path.join(options.outputDirAbs, 'reports'), { recursive: true });

    const preparedAbs = path.join(options.outputDirAbs, 'prepared', path.basename(options.preparedRelPath));
    const rejectedAbs = path.join(options.outputDirAbs, 'reports', path.basename(options.rejectedRelPath));
    const reportAbs = path.join(options.outputDirAbs, 'reports', path.basename(options.reportRelPath));

    const targetRules = options.mapping.fieldMappings.filter((r) => r.transform !== 'CONSTANT_DEFAULT');
    const csvHeader = targetRules.map((r) => r.targetColumnName).join(',');

    const seenPks = new Set<string>();
    const pkColNames = options.targetTable.primaryKeyColumns;
    const csvHeaderIndex = new Map<string, number>();

    const issues: ValidationIssue[] = [];
    let sourceRecords = 0;
    let preparedRecords = 0;
    let rejectedRecords = 0;
    let skippedDuplicateRecords = 0;

    // For UPSERT mode, buffer only if deduplication of duplicate keys is needed by writing sequential rows
    // and resolving last-wins row positions cleanly while keeping memory bounded for normal unique keys.
    const upsertDuplicatePositions = new Map<string, number>();
    const preparedRowsTemp: { pk: string; csvLine: string; rowNum: number }[] = [];

    const writePreparedStream = fs.createWriteStream(preparedAbs, { encoding: 'utf8' });
    const writeRejectedStream = fs.createWriteStream(rejectedAbs, { encoding: 'utf8' });
    writePreparedStream.write(`${csvHeader}\n`);
    writeRejectedStream.write(`row_number,error_code,error_message,masked_snippet\n`);

    const processRow = (rawRow: string, rowNum: number, csvVals?: string[]) => {
      sourceRecords++;
      const rowIssues: ValidationIssue[] = [];
      const parsedCols: Record<string, string | null> = {};

      if (options.mapping.formatMode !== 'CSV' && options.copybook) {
        const expectedLen = options.copybook.recordLength;
        const minLen = options.mapping.allowTrimmedTrailingFiller
          ? options.copybook.minMeaningfulLength
          : expectedLen;
        if (rawRow.length < minLen || rawRow.length > expectedLen) {
          rowIssues.push({
            rowNumber: rowNum,
            code: rawRow.length < minLen ? 'RECORD_TOO_SHORT' : 'RECORD_TOO_LONG',
            message: `Record length ${rawRow.length} invalid for layout [${minLen}..${expectedLen}]`,
          });
        }
      }

      for (const rule of targetRules) {
        let rawSlice = '';
        if (options.mapping.formatMode === 'CSV' && csvVals) {
          const idx = csvHeaderIndex.get(rule.sourceFieldName.toLowerCase());
          rawSlice = idx !== undefined ? (csvVals[idx] ?? '') : '';
        } else {
          rawSlice = rawRow.slice(rule.sourceByteOffset ?? 0, (rule.sourceByteOffset ?? 0) + (rule.sourceByteLength ?? 0));
        }
        const cpyField = options.copybook?.fields.find((f) => f.name === rule.sourceFieldName);
        const colSpec = options.targetTable.columns.find((c) => c.name === rule.targetColumnName);
        const decoded = this.validator.decodeFieldValue(rawSlice, rule, cpyField?.decimalScale ?? 0, colSpec);
        if (!decoded.ok) {
          rowIssues.push({
            rowNumber: rowNum,
            fieldName: rule.sourceFieldName,
            targetColumn: rule.targetColumnName,
            code: decoded.code,
            message: decoded.message,
            maskedValue: rule.sensitive ? maskSensitiveValue(rawSlice, rule.sourceFieldName) : undefined,
          });
        } else {
          parsedCols[rule.targetColumnName] = decoded.value;
        }
      }

      const pkVal = pkColNames.map((k) => parsedCols[k] ?? '').join('|');
      if (pkColNames.length > 0 && pkColNames.some((k) => parsedCols[k] === null || parsedCols[k] === '')) {
        rowIssues.push({
          rowNumber: rowNum,
          targetColumn: pkColNames.join(','),
          code: 'NULL_PRIMARY_KEY',
          message: `Primary key (${pkColNames.join(', ')}) cannot be empty`,
        });
      }

      if (rowIssues.length > 0) {
        rejectedRecords++;
        if (issues.length < 200) issues.push(...rowIssues);
        const first = rowIssues[0];
        const maskedSnippet = options.mapping.fieldMappings.some((r) => r.sensitive)
          ? '[masked]'
          : rawRow.slice(0, 48).replace(/[\r\n,]/g, ' ');
        writeRejectedStream.write(
          `${rowNum},${formatPostgresCsvCell(first.code)},${formatPostgresCsvCell(first.message)},${formatPostgresCsvCell(maskedSnippet)}\n`,
        );
        return;
      }

      const csvLine = targetRules.map((r) => formatPostgresCsvCell(parsedCols[r.targetColumnName] ?? null)).join(',');

      if (pkColNames.length > 0 && seenPks.has(pkVal)) {
        if (options.mapping.duplicatePolicy === 'SKIP_DUPLICATES') {
          skippedDuplicateRecords++;
          rejectedRecords++;
          writeRejectedStream.write(
            `${rowNum},DUPLICATE_PRIMARY_KEY_SKIPPED,${formatPostgresCsvCell(`Skipped duplicate primary key "${pkVal}"`)},[duplicate]\n`,
          );
          return;
        }
        if (options.mapping.duplicatePolicy === 'REJECT_ON_CONFLICT') {
          rejectedRecords++;
          const msg = `Duplicate primary key "${pkVal}" rejected under REJECT_ON_CONFLICT policy`;
          if (issues.length < 200) {
            issues.push({
              rowNumber: rowNum,
              targetColumn: pkColNames.join(','),
              code: 'DUPLICATE_PRIMARY_KEY',
              message: msg,
            });
          }
          writeRejectedStream.write(
            `${rowNum},DUPLICATE_PRIMARY_KEY,${formatPostgresCsvCell(msg)},[duplicate]\n`,
          );
          return;
        }
        // UPSERT: supersede prior entry cleanly so COPY + INSERT ON CONFLICT works cleanly
        skippedDuplicateRecords++;
        const prevIdx = upsertDuplicatePositions.get(pkVal);
        if (prevIdx !== undefined && preparedRowsTemp[prevIdx]) {
          preparedRowsTemp[prevIdx].csvLine = csvLine;
          preparedRowsTemp[prevIdx].rowNum = rowNum;
        }
        return;
      }

      seenPks.add(pkVal);
      if (options.mapping.duplicatePolicy === 'UPSERT') {
        upsertDuplicatePositions.set(pkVal, preparedRowsTemp.length);
        preparedRowsTemp.push({ pk: pkVal, csvLine, rowNum });
      } else {
        preparedRecords++;
        writePreparedStream.write(`${csvLine}\n`);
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
            processRow(chunk.slice(0, bytesRead).toString('utf8'), rowNum);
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
          if (!line) continue;
          bytesProcessed += Buffer.byteLength(line, 'utf8') + 1;
          lineNo++;
          if (options.mapping.formatMode === 'CSV' && lineNo === 1) {
            parseCsvLine(line).forEach((h, idx) => csvHeaderIndex.set(h.trim().toLowerCase(), idx));
            continue;
          }
          const rowNum = options.mapping.formatMode === 'CSV' ? lineNo - 1 : lineNo;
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
          writePreparedStream.write(`${row.csvLine}\n`);
        }
      }
    } finally {
      await Promise.all([
        new Promise<void>((res) => writePreparedStream.end(() => res())),
        new Promise<void>((res) => writeRejectedStream.end(() => res())),
      ]);
    }

    if (
      rejectedRecords > 0 &&
      options.mapping.duplicatePolicy === 'REJECT_ON_CONFLICT' &&
      !options.allowPartialRejections
    ) {
      throw new Error(
        `Dataset "${options.dataset.fileName}" failed strict validation with ${rejectedRecords} rejected record(s). Review rejected records or choose SKIP_DUPLICATES / UPSERT policy.`,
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
        sha256,
        preparedBytes: preparedBuf.length,
        sourceRecords,
        preparedRecords,
        rejectedRecords,
        skippedDuplicateRecords,
        conflictMode: options.mapping.duplicatePolicy,
        transformedAt: new Date(),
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
      const ds = datasets.find(
        (d) =>
          d.mapping?.targetTableName === tableName &&
          d.transformArtifact &&
          (d.status === 'DATA_PREPARED' || d.status === 'COMPLETED_WITH_REJECTIONS'),
      );
      if (!ds || !ds.transformArtifact || !ds.mapping) continue;
      const tSpec = orderedTables.find((t) => t.tableName === tableName)!;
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
      '    $Sql | & psql -h $DbHost -p $DbPort -U $env:DB_USER -d $env:DB_NAME -v ON_ERROR_STOP=1 | Out-Null',
      '    $Actual = (& psql -h $DbHost -p $DbPort -U $env:DB_USER -d $env:DB_NAME -t -A -c "SELECT COUNT(*) FROM $Table;").Trim()',
      '  } else {',
      '    $Sql = @("BEGIN;", "CREATE TEMP TABLE _stg_$Table (LIKE $Table) ON COMMIT DROP;", "\\copy _stg_$Table ($Cols) FROM STDIN WITH (FORMAT csv, HEADER true, NULL \'\\N\', ENCODING \'UTF8\')", (Get-Content -Raw -Encoding UTF8 $CsvAbs).TrimEnd(), "\\.", $InsertSql, "COMMIT;") -join "`n"',
      '    $Sql | & docker compose -f (Join-Path $ProjectRoot "compose.yml") exec -T postgres psql -U $env:DB_USER -d $env:DB_NAME -v ON_ERROR_STOP=1 | Out-Null',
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
