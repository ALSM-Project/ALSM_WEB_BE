import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { Client } from 'pg';
import type {
  DuplicatePolicy,
  ReconciliationReport,
  ReconciliationTableResult,
  TargetTableSchema,
} from '../domain/data-migration.types';
import { parseCsvLine, parsePreparedCsvLine, reportResolution } from './record-parser-validator.service';

export interface PostgresConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean;
}

export interface ImportedTableExecutionResult {
  tableName: string;
  loadedRows: number;
  skippedRows: number;
  totalRowsInTable: number;
  conflictMode: DuplicatePolicy;
}

function quoteIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Invalid SQL identifier: "${ident}"`);
  }
  return `"${ident}"`;
}

function buildCsvInsertBatchesSql(
  table: TargetTableSchema,
  columns: string[],
  rows: (string | null)[][],
  conflictMode: DuplicatePolicy,
): { sql: string; values: (string | null)[] } {
  const safeTable = quoteIdent(table.tableName);
  const safeCols = columns.map(quoteIdent).join(', ');
  const safePk = table.primaryKeyColumns.map(quoteIdent).join(', ');
  const values: (string | null)[] = [];
  const tuplePlaceholders: string[] = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const rowPh: string[] = [];
    for (let c = 0; c < columns.length; c++) {
      values.push(row[c]);
      rowPh.push(`$${values.length}`);
    }
    tuplePlaceholders.push(`(${rowPh.join(', ')})`);
  }

  let sql = `INSERT INTO ${safeTable} (${safeCols}) VALUES ${tuplePlaceholders.join(', ')}`;
  if (conflictMode === 'SKIP_DUPLICATES' && safePk) {
    sql += ` ON CONFLICT (${safePk}) DO NOTHING`;
  } else if (conflictMode === 'UPSERT' && safePk) {
    const nonPkUpdates = columns
      .filter((c) => !table.primaryKeyColumns.includes(c))
      .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`);
    sql +=
      nonPkUpdates.length > 0
        ? ` ON CONFLICT (${safePk}) DO UPDATE SET ${nonPkUpdates.join(', ')}`
        : ` ON CONFLICT (${safePk}) DO NOTHING`;
  }

  return { sql, values };
}

function postgresRowError(error: unknown, tableName: string, sourceFileName: string, rowNumber: number, sourceRowNumber?: number): BadRequestException {
  const pg = error as { code?: string; column?: string; constraint?: string };
  const codeByState: Record<string, string> = {
    '23503': 'FOREIGN_KEY_VIOLATION',
    '23505': 'UNIQUE_CONSTRAINT_VIOLATION',
    '23502': 'REQUIRED_FIELD_EMPTY',
    '23514': 'CHECK_CONSTRAINT_VIOLATION',
    '22001': 'INVALID_FIELD_LENGTH',
    '22003': 'NUMERIC_OVERFLOW',
    '22P02': 'INVALID_DATA',
  };
  const code = codeByState[pg.code ?? ''] ?? 'DATABASE_CONSTRAINT_VIOLATION';
  return new BadRequestException({
    code,
    message: sourceRowNumber
      ? `PostgreSQL rejected source row ${sourceRowNumber} in "${sourceFileName}"`
      : `PostgreSQL rejected prepared CSV row ${rowNumber} for "${tableName}"`,
    details: [{
      sourceFileName, sourceRowNumber, preparedCsvRowNumber: rowNumber, field: pg.column, constraint: pg.constraint,
      maskedRecordPreview: '[masked record]', suggestedResolution: reportResolution(code),
    }],
  });
}

@Injectable()
export class PostgresImportReconcileService {
  /**
   * Executes transactional parameterized import of prepared CSV datasets into an authorized
   * target PostgreSQL database (never destructive on existing data).
   */
  async importPreparedTables(options: {
    connection: PostgresConnectionConfig;
    items: {
      table: TargetTableSchema;
      csvAbsPath: string;
      conflictMode: DuplicatePolicy;
      sourceFileName?: string;
      sourceRowNumbersPath?: string;
      expectedSha256?: string;
      expectedPreparedRows?: number;
    }[];
  }): Promise<ImportedTableExecutionResult[]> {
    const client = new Client({
      host: options.connection.host,
      port: options.connection.port,
      database: options.connection.database,
      user: options.connection.user,
      password: options.connection.password,
      ssl: options.connection.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10000,
    });
    await client.connect();
    const results: ImportedTableExecutionResult[] = [];

    try {
      await client.query('BEGIN');
      for (const item of options.items) {
        if (!fs.existsSync(item.csvAbsPath)) {
          throw new Error(`Prepared CSV not found for table "${item.table.tableName}"`);
        }
        if (item.expectedSha256) {
          const hash = createHash('sha256');
          for await (const chunk of fs.createReadStream(item.csvAbsPath)) hash.update(chunk);
          if (hash.digest('hex') !== item.expectedSha256) {
            throw new BadRequestException({
              code: 'PREPARED_CSV_CHANGED',
              message: `Prepared CSV for "${item.table.tableName}" changed. Prepare CSV again.`,
            });
          }
        }
        if (!item.table.primaryKeyColumns.length && item.conflictMode !== 'REJECT_ON_CONFLICT') {
          throw new BadRequestException({
            code: 'PRIMARY_KEY_REQUIRED',
            message: `${item.conflictMode} requires a declared primary key on "${item.table.tableName}".`,
          });
        }
        if (item.table.primaryKeyColumns.length) {
          const pk = await client.query<{ name: string }>(
            `SELECT a.attname::text AS name FROM pg_constraint c
             CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
             WHERE c.contype = 'p' AND c.conrelid = to_regclass($1) ORDER BY k.ord`,
            [quoteIdent(item.table.tableName)],
          );
          const actual = pk.rows.map((column) => column.name);
          const expected = item.table.primaryKeyColumns;
          if (actual.length !== expected.length || expected.some((name) => !actual.includes(name))) {
            throw new BadRequestException({
              code: 'TARGET_PRIMARY_KEY_MISMATCH',
              message: `PostgreSQL primary key for "${item.table.tableName}" must contain (${expected.join(', ')}). Apply the corrected schema before importing.`,
            });
          }
        }
        const rl = readline.createInterface({
          input: fs.createReadStream(item.csvAbsPath, { encoding: 'utf8' }),
          crlfDelay: Infinity,
        });

        let headers: string[] = [];
        let batch: (string | null)[][] = [];
        let loadedRows = 0;
        let lineNumber = 0;
        let batchStart = 0;
        let sourceRows: number[] | undefined;
        const explainRowError = (error: unknown, rowNumber: number) => {
          if (!sourceRows && item.sourceRowNumbersPath && fs.existsSync(item.sourceRowNumbersPath)) {
            sourceRows = fs.readFileSync(item.sourceRowNumbersPath, 'utf8').trimEnd().split('\n').map(Number);
          }
          return postgresRowError(
            error, item.table.tableName, item.sourceFileName ?? item.table.tableName, rowNumber,
            sourceRows?.[rowNumber - 2],
          );
        };

        const flushBatch = async () => {
          if (batch.length === 0) return;
          const { sql, values } = buildCsvInsertBatchesSql(item.table, headers, batch, item.conflictMode);
          await client.query('SAVEPOINT alsm_import_batch');
          try {
            const res = await client.query(sql, values);
            loadedRows += res.rowCount ?? batch.length;
          } catch (error) {
            if (!/^(22|23)/.test((error as { code?: string }).code ?? '')) throw error;
            await client.query('ROLLBACK TO SAVEPOINT alsm_import_batch');
            for (let index = 0; index < batch.length; index++) {
              const single = buildCsvInsertBatchesSql(item.table, headers, [batch[index]], item.conflictMode);
              try {
                await client.query(single.sql, single.values);
              } catch (rowError) {
                throw explainRowError(rowError, batchStart + index);
              }
            }
            throw explainRowError(error, batchStart);
          }
          await client.query('RELEASE SAVEPOINT alsm_import_batch');
          batch = [];
        };

        for await (const line of rl) {
          lineNumber++;
          if (headers.length === 0) {
            headers = parseCsvLine(line).map((c) => c.trim());
            continue;
          }
          const cells = parsePreparedCsvLine(line);
          if (cells.length !== headers.length) {
            throw explainRowError({ code: '22001' }, lineNumber);
          }
          if (batch.length === 0) batchStart = lineNumber;
          batch.push(cells);
          if (batch.length >= 250) {
            await flushBatch();
          }
        }
        await flushBatch();
        if (item.expectedPreparedRows !== undefined && Math.max(0, lineNumber - 1) !== item.expectedPreparedRows) {
          throw new BadRequestException({
            code: 'PREPARED_ROW_COUNT_MISMATCH',
            message: `Prepared row count for "${item.table.tableName}" differs from the manifest. Prepare CSV again.`,
          });
        }

        const countRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM ${quoteIdent(item.table.tableName)}`,
        );
        results.push({
          tableName: item.table.tableName,
          loadedRows,
          skippedRows: Math.max(0, lineNumber - 1 - loadedRows),
          totalRowsInTable: Number(countRes.rows[0]?.cnt ?? 0),
          conflictMode: item.conflictMode,
        });
      }
      await client.query('COMMIT');
      return results;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof BadRequestException) throw error;
      const pg = error as { code?: string };
      if (pg.code && /^[0-9A-Z]{5}$/.test(pg.code)) {
        throw new BadRequestException({
          code: 'POSTGRES_IMPORT_FAILED',
          message: `PostgreSQL import rolled back (SQLSTATE ${pg.code}). Check the target schema and permissions.`,
        });
      }
      throw error;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  /**
   * Reconciles exact row counts, PK min/max boundaries, and exact DECIMAL/NUMERIC sums
   * between prepared CSV files and the target PostgreSQL database.
   */
  async reconcileAgainstPostgres(options: {
    projectId: string;
    connection: PostgresConnectionConfig;
    entries: {
      table: TargetTableSchema;
      csvAbsPath: string;
      expectedPreparedRows: number;
      rejectedRows: number;
    }[];
  }): Promise<ReconciliationReport> {
    const client = new Client({
      host: options.connection.host,
      port: options.connection.port,
      database: options.connection.database,
      user: options.connection.user,
      password: options.connection.password,
      ssl: options.connection.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10000,
    });
    await client.connect();
    const tableResults: ReconciliationTableResult[] = [];

    try {
      for (const entry of options.entries) {
        const safeTable = quoteIdent(entry.table.tableName);
        const existsRes = await client.query<{ exists: boolean }>(
          `SELECT to_regclass($1) IS NOT NULL AS exists`,
          [entry.table.tableName],
        );
        if (!existsRes.rows[0]?.exists) {
          tableResults.push({
            tableName: entry.table.tableName,
            expectedPreparedRows: entry.expectedPreparedRows,
            actualPostgresRows: 0,
            rejectedRows: entry.rejectedRows,
            status: 'MISSING_TABLE',
            notes: `Table "${entry.table.tableName}" does not exist in target PostgreSQL database (run Flyway migrations first).`,
          });
          continue;
        }

        const keyColumns = entry.table.primaryKeyColumns;
        const numericCols = entry.table.columns
          .filter((c) => /^NUMERIC|DECIMAL/i.test(c.sqlType))
          .map((c) => c.name);

        const csvSums = await this.computeCsvStats(entry.csvAbsPath, keyColumns, numericCols);
        const sumSelects = numericCols.map(
          (c) => `COALESCE(SUM(${quoteIdent(c)}), 0)::text AS sum_${c}`,
        );
        const sql = 'SELECT COUNT(*)::text AS row_cnt' +
          (sumSelects.length ? ', ' + sumSelects.join(', ') : '') + ' FROM ' + safeTable;
        let keysMatch = true;
        if (keyColumns.length) {
          const selectKeys = keyColumns.map((name) => quoteIdent(name) + '::text').join(', ');
          const dbKeys = await client.query<{ key: string[] }>(
            'SELECT json_build_array(' + selectKeys + ') AS key FROM ' + safeTable,
          );
          keysMatch = csvSums.keys.size === csvSums.rowCount && dbKeys.rows.length === csvSums.keys.size &&
            dbKeys.rows.every(({ key }) => csvSums.keys.has(JSON.stringify(key)));
        }
        const dbRes = await client.query<Record<string, string | null>>(sql);
        const dbRow = dbRes.rows[0] ?? {};
        const actualRows = Number(dbRow.row_cnt ?? 0);

        const numericTotals: Record<string, { csvSum: string; postgresSum: string; matched: boolean }> = {};
        let sumsMatch = true;
        for (const numCol of numericCols) {
          const csvScaled = csvSums.numericScaledSums.get(numCol) ?? { total: 0n, scale: 0 };
          const dbRaw = dbRow[`sum_${numCol}`] ?? '0';
          const scale = Math.max(csvScaled.scale, decimalScale(dbRaw));
          const csvFormatted = formatScaledBigInt(csvScaled.total * 10n ** BigInt(scale - csvScaled.scale), scale);
          const dbFormatted = formatScaledBigInt(parseScaledBigInt(dbRaw, scale), scale);
          const matched = csvFormatted === dbFormatted;
          if (!matched) sumsMatch = false;
          numericTotals[numCol] = {
            csvSum: csvFormatted,
            postgresSum: dbFormatted,
            matched,
          };
        }

        const countsMatch = actualRows === entry.expectedPreparedRows && csvSums.rowCount === entry.expectedPreparedRows;
        tableResults.push({
          tableName: entry.table.tableName,
          expectedPreparedRows: entry.expectedPreparedRows,
          actualPostgresRows: actualRows,
          rejectedRows: entry.rejectedRows,
          numericTotals: Object.keys(numericTotals).length > 0 ? numericTotals : undefined,
          status: countsMatch && sumsMatch && keysMatch ? 'MATCHED' : 'MISMATCH',
          notes:
            countsMatch && sumsMatch && keysMatch
              ? undefined
              : `Count, primary key or numeric sum mismatch (expected=${entry.expectedPreparedRows}, actual=${actualRows})`,
        });
      }

      const overallStatus = tableResults.every((t) => t.status === 'MATCHED') ? 'PASSED' : 'FAILED';
      return {
        projectId: options.projectId,
        reconciledAt: new Date().toISOString(),
        overallStatus,
        tables: tableResults,
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async computeCsvStats(
    csvAbsPath: string,
    keyColumns: string[],
    numericCols: string[],
  ): Promise<{
    rowCount: number;
    keys: Set<string>;
    numericScaledSums: Map<string, { total: bigint; scale: number }>;
  }> {
    const numericScaledSums = new Map<string, { total: bigint; scale: number }>();
    const keys = new Set<string>();
    const rl = readline.createInterface({
      input: fs.createReadStream(csvAbsPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });

    let headers: string[] = [];
    let rowCount = 0;
    for await (const line of rl) {
      if (headers.length === 0) {
        headers = parseCsvLine(line).map((h) => h.trim());
        continue;
      }
      const cells = parsePreparedCsvLine(line);
      if (cells.length !== headers.length) throw new Error('Prepared CSV has an invalid field count.');
      rowCount++;
      if (keyColumns.length) keys.add(JSON.stringify(keyColumns.map((name) => cells[headers.indexOf(name)])));
      for (const col of numericCols) {
        const val = cells[headers.indexOf(col)];
        if (val == null) continue;
        const previous = numericScaledSums.get(col) ?? { total: 0n, scale: 0 };
        const scale = Math.max(previous.scale, decimalScale(val));
        const total = previous.total * 10n ** BigInt(scale - previous.scale) + parseScaledBigInt(val, scale);
        numericScaledSums.set(col, { total, scale });
      }
    }
    return { rowCount, keys, numericScaledSums };
  }

}

function parseScaledBigInt(raw: string, scale: number): bigint {
  const trimmed = raw.trim();
  if (!trimmed) return 0n;
  const neg = trimmed.startsWith('-');
  const unsigned = trimmed.replace(/^[+-]/, '');
  const [intPart, fracPart = ''] = unsigned.split('.');
  const fracPadded = fracPart.padEnd(scale, '0').slice(0, scale);
  const combined = BigInt((intPart || '0') + fracPadded);
  return neg ? -combined : combined;
}

function formatScaledBigInt(val: bigint, scale: number): string {
  if (scale === 0) return val.toString();
  const neg = val < 0n;
  const absStr = (neg ? -val : val).toString().padStart(scale + 1, '0');
  const intPart = absStr.slice(0, absStr.length - scale);
  const fracPart = absStr.slice(absStr.length - scale);
  return `${neg && val !== 0n ? '-' : ''}${intPart}.${fracPart}`;
}

function decimalScale(value: string): number {
  return value.split('.')[1]?.length ?? 0;
}
