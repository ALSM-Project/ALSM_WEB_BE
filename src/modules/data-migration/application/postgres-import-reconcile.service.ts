import { Injectable } from '@nestjs/common';
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { Client } from 'pg';
import type {
  DuplicatePolicy,
  ReconciliationReport,
  ReconciliationTableResult,
  TargetTableSchema,
} from '../domain/data-migration.types';
import { parseCsvLine } from './record-parser-validator.service';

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
      values.push(row[c] === '\\N' ? null : row[c]);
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
        const rl = readline.createInterface({
          input: fs.createReadStream(item.csvAbsPath, { encoding: 'utf8' }),
          crlfDelay: Infinity,
        });

        let headers: string[] = [];
        let batch: (string | null)[][] = [];
        let loadedRows = 0;

        const flushBatch = async () => {
          if (batch.length === 0) return;
          const { sql, values } = buildCsvInsertBatchesSql(item.table, headers, batch, item.conflictMode);
          const res = await client.query(sql, values);
          loadedRows += res.rowCount ?? batch.length;
          batch = [];
        };

        for await (const line of rl) {
          if (!line) continue;
          const cells = parseCsvLine(line);
          if (headers.length === 0) {
            headers = cells.map((c) => c.trim());
            continue;
          }
          batch.push(cells.map((c) => (c === '\\N' ? null : c)));
          if (batch.length >= 250) {
            await flushBatch();
          }
        }
        await flushBatch();

        const countRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM ${quoteIdent(item.table.tableName)}`,
        );
        results.push({
          tableName: item.table.tableName,
          loadedRows,
          totalRowsInTable: Number(countRes.rows[0]?.cnt ?? 0),
          conflictMode: item.conflictMode,
        });
      }
      await client.query('COMMIT');
      return results;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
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

        const pkCol = entry.table.primaryKeyColumns[0];
        const numericCols = entry.table.columns
          .filter((c) => /^NUMERIC|DECIMAL/i.test(c.sqlType))
          .map((c) => c.name);

        const csvSums = await this.computeCsvStats(entry.csvAbsPath, pkCol, numericCols);
        const sumSelects = numericCols.map(
          (c) => `COALESCE(SUM(${quoteIdent(c)}), 0)::text AS sum_${c}`,
        );
        const pkSelects = pkCol
          ? [`MIN(${quoteIdent(pkCol)})::text AS pk_min`, `MAX(${quoteIdent(pkCol)})::text AS pk_max`]
          : [];

        const sql = `SELECT COUNT(*)::text AS row_cnt${
          pkSelects.length ? `, ${pkSelects.join(', ')}` : ''
        }${sumSelects.length ? `, ${sumSelects.join(', ')}` : ''} FROM ${safeTable}`;
        const dbRes = await client.query<Record<string, string | null>>(sql);
        const dbRow = dbRes.rows[0] ?? {};
        const actualRows = Number(dbRow.row_cnt ?? 0);

        const numericTotals: Record<string, { csvSum: string; postgresSum: string; matched: boolean }> = {};
        let sumsMatch = true;
        for (const numCol of numericCols) {
          const csvScaled = csvSums.numericScaledSums.get(numCol) ?? 0n;
          const dbRaw = dbRow[`sum_${numCol}`] ?? '0';
          const csvFormatted = formatScaledBigInt(csvScaled, 2);
          const dbFormatted = normalizeDecimalString(dbRaw);
          const matched = csvFormatted === dbFormatted;
          if (!matched) sumsMatch = false;
          numericTotals[numCol] = {
            csvSum: csvFormatted,
            postgresSum: dbFormatted,
            matched,
          };
        }

        const countsMatch = actualRows === entry.expectedPreparedRows;
        tableResults.push({
          tableName: entry.table.tableName,
          expectedPreparedRows: entry.expectedPreparedRows,
          actualPostgresRows: actualRows,
          rejectedRows: entry.rejectedRows,
          primaryKeyMin: dbRow.pk_min ?? csvSums.pkMin ?? null,
          primaryKeyMax: dbRow.pk_max ?? csvSums.pkMax ?? null,
          numericTotals: Object.keys(numericTotals).length > 0 ? numericTotals : undefined,
          status: countsMatch && sumsMatch ? 'MATCHED' : 'MISMATCH',
          notes:
            countsMatch && sumsMatch
              ? undefined
              : `Count or numeric sum mismatch (expected=${entry.expectedPreparedRows}, actual=${actualRows})`,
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
    pkCol: string | undefined,
    numericCols: string[],
  ): Promise<{
    rowCount: number;
    pkMin?: string;
    pkMax?: string;
    numericScaledSums: Map<string, bigint>;
  }> {
    const numericScaledSums = new Map<string, bigint>(numericCols.map((c) => [c, 0n]));
    if (!fs.existsSync(csvAbsPath)) {
      return { rowCount: 0, numericScaledSums };
    }

    const rl = readline.createInterface({
      input: fs.createReadStream(csvAbsPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });

    let headers: string[] = [];
    let rowCount = 0;
    let pkMin: string | undefined;
    let pkMax: string | undefined;

    for await (const line of rl) {
      if (!line) continue;
      const cells = parseCsvLine(line);
      if (headers.length === 0) {
        headers = cells.map((h) => h.trim());
        continue;
      }
      rowCount++;
      if (pkCol) {
        const pkIdx = headers.indexOf(pkCol);
        const val = pkIdx >= 0 ? cells[pkIdx] : undefined;
        if (val && val !== '\\N') {
          if (pkMin === undefined || val < pkMin) pkMin = val;
          if (pkMax === undefined || val > pkMax) pkMax = val;
        }
      }
      for (const col of numericCols) {
        const colIdx = headers.indexOf(col);
        const val = colIdx >= 0 ? cells[colIdx] : undefined;
        if (val && val !== '\\N') {
          numericScaledSums.set(col, (numericScaledSums.get(col) ?? 0n) + parseScaledBigInt(val, 2));
        }
      }
    }

    return { rowCount, pkMin, pkMax, numericScaledSums };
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
  const neg = val < 0n;
  const absStr = (neg ? -val : val).toString().padStart(scale + 1, '0');
  const intPart = absStr.slice(0, absStr.length - scale);
  const fracPart = absStr.slice(absStr.length - scale);
  return `${neg && val !== 0n ? '-' : ''}${intPart}.${fracPart}`;
}

function normalizeDecimalString(raw: string): string {
  const scaled = parseScaledBigInt(raw, 2);
  return formatScaledBigInt(scaled, 2);
}
