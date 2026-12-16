import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  analyzeConvertedVsamMetadata,
  SUPPORTED_VSAM_MAPPINGS,
  type VsamTableMapping,
} from '../../conversions/application/vsam-postgres-schema';
import type {
  CopybookLayout,
  DatasetMappingConfig,
  FieldMappingRule,
  MappingConfidence,
  RecordFormatMode,
  TargetColumnSchema,
  TargetTableSchema,
} from '../domain/data-migration.types';

function parseSqlTypeInfo(sqlType: string): {
  maxLength?: number;
  precision?: number;
  scale?: number;
} {
  const varcharMatch = sqlType.match(/VARCHAR\s*\(\s*(\d+)\s*\)/i);
  if (varcharMatch) return { maxLength: Number(varcharMatch[1]) };
  const numericMatch = sqlType.match(/NUMERIC\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)/i);
  if (numericMatch) return { precision: Number(numericMatch[1]), scale: Number(numericMatch[2]) };
  return {};
}

/** Handles minor spelling drift between copybook field names (e.g. EXPIRAION -> expiration_date). */
function normalizeToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/expiraion/g, 'expiration')
    .replace(/_yyyy_mm_dd$/g, '')
    .replace(/_pwd$/g, '_password_hash')
    .replace(/[^a-z0-9]/g, '');
}

function diceSimilarity(a: string, b: string): number {
  const s1 = normalizeToken(a);
  const s2 = normalizeToken(b);
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.includes(s2) || s2.includes(s1)) {
    return Math.min(s1.length, s2.length) / Math.max(s1.length, s2.length) * 0.92;
  }
  if (s1.length < 2 || s2.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const cnt = bigrams.get(bg) ?? 0;
    if (cnt > 0) {
      hits++;
      bigrams.set(bg, cnt - 1);
    }
  }
  return (2 * hits) / (s1.length + s2.length - 2);
}

function inferTransform(sqlType: string): FieldMappingRule['transform'] {
  const upper = sqlType.toUpperCase();
  if (upper.startsWith('BIGINT') || upper.startsWith('INT')) return 'INTEGER';
  if (upper.startsWith('NUMERIC') || upper.startsWith('DECIMAL')) return 'DECIMAL';
  if (upper === 'DATE') return 'DATE_ISO';
  if (upper.startsWith('TIMESTAMP')) return 'TIMESTAMP';
  return 'STRING_TRIM';
}

function computeTableFingerprint(table: Pick<TargetTableSchema, 'tableName' | 'primaryKeyColumns' | 'columns'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        tableName: table.tableName,
        primaryKeyColumns: table.primaryKeyColumns,
        columns: table.columns.map((c) => `${c.name}:${c.sqlType}:${c.nullable ? 'N' : 'NN'}`),
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

/** Topological / reference-first table ordering so lookup tables load before fact/child tables. */
export function orderTablesForImport(tables: TargetTableSchema[]): TargetTableSchema[] {
  const byName = new Map(tables.map((t) => [t.tableName, t]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: TargetTableSchema[] = [];

  const visit = (tableName: string) => {
    if (visited.has(tableName) || visiting.has(tableName)) return;
    const t = byName.get(tableName);
    if (!t) return;
    visiting.add(tableName);
    for (const dep of t.dependencies) {
      visit(dep);
    }
    visiting.delete(tableName);
    visited.add(tableName);
    ordered.push(t);
  };

  for (const t of [...tables].sort((a, b) => a.tableName.localeCompare(b.tableName))) {
    visit(t.tableName);
  }
  return ordered;
}

@Injectable()
export class TargetSchemaIntrospectorService {
  /**
   * Introspects PostgreSQL target tables from the project's actual converted Java programs.
   * When custom copybooks exist without a built-in runtime mapping, synthesizes a compatible
   * table schema proposal derived directly from copybook field definitions (never dummy rows).
   */
  introspectProjectTables(
    convertedPrograms: { relativePath: string; content: string }[],
    copybooks: CopybookLayout[],
    customSqlMigrations: { name: string; content: string }[] = [],
  ): TargetTableSchema[] {
    const tables: TargetTableSchema[] = [];
    const seenTableNames = new Set<string>();

    // 1. Custom V*.sql Flyway migrations explicitly present in storage/project
    for (const sqlFile of customSqlMigrations) {
      for (const parsed of this.parseCreateTableSql(sqlFile.content)) {
        if (!seenTableNames.has(parsed.tableName)) {
          seenTableNames.add(parsed.tableName);
          tables.push(parsed);
        }
      }
    }

    // 2. Converted Java VSAM metadata from vsam-postgres-schema.ts
    if (convertedPrograms.length > 0) {
      const analysis = analyzeConvertedVsamMetadata([
        { name: 'converted', files: convertedPrograms },
      ]);
      for (const mapping of analysis.mappedTables) {
        if (seenTableNames.has(mapping.tableName)) continue;
        seenTableNames.add(mapping.tableName);
        tables.push(this.fromVsamMapping(mapping));
      }
    }

    // 3. Match copybooks that correspond to known VSAM mappings when converted Java hasn't
    // run yet, and derive clean schemas for independent custom copybooks only when not an inline FD alias.
    const coveredCopybooks = new Set(
      tables.flatMap((t) =>
        t.cobolCopybookHint
          .split('/')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      ),
    );
    const coveredDds = new Set(tables.flatMap((t) => t.ddNames.map((d) => d.toUpperCase())));
    for (const cpy of copybooks) {
      const baseCpyName = cpy.id.split(':')[0].toUpperCase();
      if (coveredCopybooks.has(baseCpyName)) continue;
      if (cpy.ddHints.some((dd) => coveredDds.has(dd.toUpperCase()))) continue;

      const knownMapping = SUPPORTED_VSAM_MAPPINGS.find(
        (m) =>
          m.cobolCopybook
            .split('/')
            .map((s) => s.trim().toUpperCase())
            .includes(baseCpyName) ||
          cpy.ddHints.some((dd) => m.ddNames.includes(dd.toUpperCase())),
      );
      if (knownMapping) {
        if (!seenTableNames.has(knownMapping.tableName)) {
          seenTableNames.add(knownMapping.tableName);
          tables.push(this.fromVsamMapping(knownMapping));
        }
        continue;
      }

      // Skip inline .cbl/.cob FD aliases when converted Java programs already define the canonical tables
      if (/\.(cbl|cob)$/i.test(cpy.sourceFile) && tables.length > 0) continue;

      // Ignore BMS screen copybooks or working/utility structures that lack substantive fields
      const nonFillerFields = cpy.fields.filter((f) => !f.isFiller);
      if (nonFillerFields.length < 2) continue;
      const derived = this.deriveTableFromCopybook(cpy);
      if (!seenTableNames.has(derived.tableName)) {
        seenTableNames.add(derived.tableName);
        tables.push(derived);
      }
    }

    return orderTablesForImport(tables);
  }

  /** Returns all supported runtime VSAM mappings (used when inspecting target schemas prior to Java export). */
  getAllKnownVsamMappings(): TargetTableSchema[] {
    return SUPPORTED_VSAM_MAPPINGS.map((m) => this.fromVsamMapping(m));
  }

  private fromVsamMapping(mapping: VsamTableMapping): TargetTableSchema {
    const columns: TargetColumnSchema[] = mapping.columns.map((c) => {
      const info = parseSqlTypeInfo(c.sqlType);
      return {
        name: c.name,
        sqlType: c.sqlType,
        nullable: !mapping.primaryKeyColumns.includes(c.name) && (c.nullable ?? true),
        defaultExpr: c.defaultExpr,
        isPrimaryKey: mapping.primaryKeyColumns.includes(c.name),
        ...info,
      };
    });
    const dependencies: string[] = [];
    if (mapping.tableName === 'credit_cards') dependencies.push('accounts');
    if (mapping.tableName === 'card_cross_references') dependencies.push('customers', 'accounts', 'credit_cards');
    if (mapping.tableName === 'daily_transactions') dependencies.push('transaction_types', 'credit_cards');
    if (mapping.tableName === 'transaction_categories') dependencies.push('transaction_types');
    if (mapping.tableName === 'transaction_category_balances') dependencies.push('accounts', 'transaction_types');

    const base: TargetTableSchema = {
      tableName: mapping.tableName,
      ddNames: [...mapping.ddNames],
      cobolCopybookHint: mapping.cobolCopybook,
      primaryKeyColumns: [...mapping.primaryKeyColumns],
      columns,
      dependencies,
      fingerprint: '',
    };
    base.fingerprint = computeTableFingerprint(base);
    return base;
  }

  private deriveTableFromCopybook(cpy: CopybookLayout): TargetTableSchema {
    const rawTable = cpy.recordName
      .toLowerCase()
      .replace(/-?(record|rec|data)$/i, '')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const tableName = rawTable || cpy.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');

    const columns: TargetColumnSchema[] = [];
    const fieldColumns = new Map<string, string>();
    const seenCols = new Set<string>();
    for (const f of cpy.fields) {
      if (f.isFiller) continue;
      let colName = f.normalizedColumnHint || f.name.toLowerCase().replace(/-/g, '_');
      if (seenCols.has(colName)) colName = `${colName}_${columns.length + 1}`;
      seenCols.add(colName);
      fieldColumns.set(f.name, colName);

      let sqlType = `VARCHAR(${Math.max(1, Math.min(500, f.byteLength))})`;
      if (f.numeric) {
        if (f.decimalScale > 0) {
          sqlType = `NUMERIC(${Math.min(18, f.byteLength + 2)}, ${f.decimalScale})`;
        } else if (f.byteLength <= 9) {
          sqlType = 'INTEGER';
        } else {
          sqlType = 'BIGINT';
        }
      }
      columns.push({
        name: colName,
        sqlType,
        nullable: true,
        isPrimaryKey: false,
        ...parseSqlTypeInfo(sqlType),
      });
    }

    const primaryKeyColumns = (cpy.recordKeyFields ?? []).map((name) => fieldColumns.get(name)!);
    for (const column of columns) {
      if (primaryKeyColumns.includes(column.name)) {
        column.isPrimaryKey = true;
        column.nullable = false;
      }
    }
    const base: TargetTableSchema = {
      tableName,
      ddNames: [...cpy.ddHints],
      cobolCopybookHint: cpy.id,
      primaryKeyColumns,
      columns,
      dependencies: [],
      fingerprint: '',
    };
    base.fingerprint = computeTableFingerprint(base);
    return base;
  }

  parseCreateTableSql(sql: string): TargetTableSchema[] {
    const tables: TargetTableSchema[] = [];
    const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\)\s*;/gi;
    for (const match of sql.matchAll(createRe)) {
      const tableName = match[1].toLowerCase();
      if (tableName.startsWith('batch_') || tableName === 'flyway_schema_history') continue;
      const body = match[2];
      const pkMatch = body.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
      const pkCols = pkMatch
        ? pkMatch[1].split(',').map((s) => s.trim().toLowerCase())
        : [];
      const columns: TargetColumnSchema[] = [];
      for (const rawLine of body.split(/,(?![^()]*\))/)) {
        const line = rawLine.trim();
        if (!line || /^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i.test(line)) continue;
        const colMatch = line.match(/^([a-zA-Z0-9_]+)\s+([A-Z0-9_]+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)(.*)$/i);
        if (!colMatch) continue;
        const colName = colMatch[1].toLowerCase();
        const sqlType = colMatch[2].toUpperCase().replace(/\s+/g, ' ');
        const rest = colMatch[3] ?? '';
        const nullable = !/\bNOT\s+NULL\b/i.test(rest) && !/\bPRIMARY\s+KEY\b/i.test(rest);
        const defaultMatch = rest.match(/\bDEFAULT\s+([^\s,]+)/i);
        if (/\bPRIMARY\s+KEY\b/i.test(rest) && !pkCols.includes(colName)) {
          pkCols.push(colName);
        }
        columns.push({
          name: colName,
          sqlType,
          nullable: nullable && !pkCols.includes(colName),
          defaultExpr: defaultMatch ? defaultMatch[1] : undefined,
          isPrimaryKey: pkCols.includes(colName),
          ...parseSqlTypeInfo(sqlType),
        });
      }
      if (columns.length > 0) {
        const schema: TargetTableSchema = {
          tableName,
          ddNames: [],
          cobolCopybookHint: '',
          primaryKeyColumns: pkCols,
          columns,
          dependencies: [...new Set(Array.from(body.matchAll(/\bREFERENCES\s+([a-zA-Z0-9_]+)/gi), (reference) => reference[1].toLowerCase()))],
          fingerprint: '',
        };
        schema.fingerprint = computeTableFingerprint(schema);
        tables.push(schema);
      }
    }
    return tables;
  }

  /**
   * Builds deterministic field mappings + confidence score between a dataset and candidate copybook + table.
   */
  suggestMapping(
    fileName: string,
    detectedLineLength: number | undefined,
    detectedFormat: RecordFormatMode,
    csvHeaders: string[] | undefined,
    copybooks: CopybookLayout[],
    tables: TargetTableSchema[],
  ): DatasetMappingConfig | undefined {
    if (tables.length === 0) return undefined;

    const stem = path
      .basename(fileName, path.extname(fileName))
      .toLowerCase()
      .replace(/(data|file|tbl|rec)$/i, '');

    if (detectedFormat === 'CSV' && csvHeaders && csvHeaders.length > 0) {
      let bestTable: TargetTableSchema | undefined;
      let bestScore = 0;
      for (const table of tables) {
        let matched = 0;
        for (const h of csvHeaders) {
          if (table.columns.some((c) => diceSimilarity(h, c.name) >= 0.8)) matched++;
        }
        const ratio = matched / Math.max(1, table.columns.filter((c) => !c.defaultExpr).length);
        const nameScore = Math.max(diceSimilarity(stem, table.tableName), ...table.ddNames.map((d) => diceSimilarity(stem, d)));
        const total = ratio * 0.75 + nameScore * 0.25;
        if (total > bestScore) {
          bestScore = total;
          bestTable = table;
        }
      }
      if (!bestTable) return undefined;
      const rules = this.buildCsvFieldMappings(csvHeaders, bestTable);
      return {
        copybookId: 'CSV_HEADER',
        copybookName: 'CSV Column Header Layout',
        copybookFingerprint: createHash('sha256').update(csvHeaders.join(',')).digest('hex').slice(0, 16),
        targetTableName: bestTable.tableName,
        targetSchemaFingerprint: bestTable.fingerprint,
        confidence: bestScore >= 0.7 ? 'HIGH' : bestScore >= 0.4 ? 'MEDIUM' : 'LOW',
        stale: false,
        formatMode: 'CSV',
        allowTrimmedTrailingFiller: true,
        duplicatePolicy: 'REJECT_ON_CONFLICT',
        fieldMappings: rules,
      };
    }

    if (copybooks.length === 0) return undefined;

    // Precompute cheap copybook/table metadata once to keep matching O(tables * compatible copybooks)
    const cpyMeta = copybooks.map((cpy) => ({
      cpy,
      base: cpy.id.split(':')[0].toUpperCase(),
      nonFiller: cpy.fields.filter((f) => !f.isFiller),
      lengthMatches:
        detectedLineLength === undefined
          ? true
          : detectedLineLength >= cpy.minMeaningfulLength && detectedLineLength <= cpy.recordLength,
      recStemScore: diceSimilarity(stem, cpy.recordName.replace(/-?record$/i, '')),
      ddStemScore: Math.max(0, ...cpy.ddHints.map((d) => diceSimilarity(stem, d.replace(/file$/i, '')))),
    }));

    const candidates: { copybook: CopybookLayout; table: TargetTableSchema; preScore: number; nonFiller: typeof cpyMeta[0]['nonFiller'] }[] = [];

    for (const table of tables) {
      const tableHints = new Set(
        table.cobolCopybookHint
          .split('/')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
      const tableStemScore = Math.max(
        diceSimilarity(stem, table.tableName),
        ...table.ddNames.map((d) => diceSimilarity(stem, d.replace(/file$/i, ''))),
      );

      for (const meta of cpyMeta) {
        const { cpy } = meta;
        let preScore = 0;
        if (tableHints.has(meta.base)) preScore += 0.3;
        if (cpy.ddHints.some((dd) => table.ddNames.includes(dd))) preScore += 0.15;

        if (detectedLineLength !== undefined) {
          if (detectedLineLength === cpy.recordLength) preScore += 0.25;
          else if (meta.lengthMatches) preScore += 0.18;
          else preScore -= 0.35;
        }

        preScore += Math.max(tableStemScore, meta.ddStemScore, meta.recStemScore) * 0.5;
        if (preScore >= 0.12) {
          candidates.push({ copybook: cpy, table, preScore, nonFiller: meta.nonFiller });
        }
      }
    }

    candidates.sort((a, b) => b.preScore - a.preScore);
    const topCandidates = candidates.slice(0, 12);

    let bestPair: { copybook: CopybookLayout; table: TargetTableSchema; score: number } | undefined;
    let runnerUpScore = 0;

    for (const cand of topCandidates) {
      let score = cand.preScore;
      const colNames = cand.table.columns.map((c) => normalizeToken(c.name));
      const matchedCols = cand.nonFiller.filter((f) => {
        const tok = normalizeToken(f.normalizedColumnHint);
        return colNames.some((cTok) => cTok === tok || diceSimilarity(tok, cTok) >= 0.8);
      }).length;
      if (cand.nonFiller.length > 0) {
        score += (matchedCols / Math.max(cand.nonFiller.length, 1)) * 0.2;
      }

      if (!bestPair || score > bestPair.score) {
        runnerUpScore = bestPair ? bestPair.score : 0;
        bestPair = { copybook: cand.copybook, table: cand.table, score };
      } else if (score > runnerUpScore) {
        runnerUpScore = score;
      }
    }

    if (!bestPair || bestPair.score < 0.25) return undefined;

    const rules = this.buildFieldMappings(bestPair.copybook, bestPair.table);
    const ambiguous = bestPair.score - runnerUpScore < 0.08;
    const confidence: MappingConfidence =
      bestPair.score >= 0.72 && !ambiguous
        ? 'HIGH'
        : bestPair.score >= 0.45
        ? 'MEDIUM'
        : 'LOW';

    return {
      copybookId: bestPair.copybook.id,
      copybookName: bestPair.copybook.name,
      copybookFingerprint: bestPair.copybook.fingerprint,
      targetTableName: bestPair.table.tableName,
      targetSchemaFingerprint: bestPair.table.fingerprint,
      confidence,
      stale: false,
      formatMode: detectedFormat,
      allowTrimmedTrailingFiller: true,
      duplicatePolicy: 'REJECT_ON_CONFLICT',
      fieldMappings: rules,
    };
  }

  buildFieldMappings(copybook: CopybookLayout, table: TargetTableSchema): FieldMappingRule[] {
    const usedFields = new Set<string>();
    const rules: FieldMappingRule[] = [];
    const nonFiller = copybook.fields.filter((f) => !f.isFiller);

    for (const col of table.columns) {
      if (col.defaultExpr && !nonFiller.some((f) => diceSimilarity(f.normalizedColumnHint, col.name) >= 0.82)) {
        rules.push({
          sourceFieldName: '__DEFAULT__',
          targetColumnName: col.name,
          targetSqlType: col.sqlType,
          transform: 'CONSTANT_DEFAULT',
          trimPadding: false,
          sensitive: false,
          nullable: col.nullable,
        });
        continue;
      }

      let bestField = nonFiller
        .filter((f) => !usedFields.has(f.name))
        .map((f) => ({ field: f, sim: diceSimilarity(f.normalizedColumnHint, col.name) }))
        .sort((a, b) => b.sim - a.sim)[0];

      if (!bestField || bestField.sim < 0.45) {
        // Fallback positional match if same ordinal column count matches cleanly
        const colIdx = table.columns.filter((c) => !c.defaultExpr).findIndex((c) => c.name === col.name);
        if (colIdx >= 0 && colIdx < nonFiller.length && !usedFields.has(nonFiller[colIdx].name)) {
          bestField = { field: nonFiller[colIdx], sim: 0.45 };
        }
      }

      if (bestField) {
        usedFields.add(bestField.field.name);
        rules.push({
          sourceFieldName: bestField.field.name,
          sourceByteOffset: bestField.field.byteOffset,
          sourceByteLength: bestField.field.byteLength,
          sourcePic: bestField.field.pic,
          targetColumnName: col.name,
          targetSqlType: col.sqlType,
          transform: inferTransform(col.sqlType),
          trimPadding: true,
          sensitive: bestField.field.sensitive || /(ssn|password|cvv|card_num|phone)/i.test(col.name),
          nullable: col.nullable,
        });
      }
    }

    return rules;
  }

  buildCsvFieldMappings(headers: string[], table: TargetTableSchema): FieldMappingRule[] {
    const rules: FieldMappingRule[] = [];
    for (const col of table.columns) {
      if (col.defaultExpr && !headers.some((h) => diceSimilarity(h, col.name) >= 0.75)) {
        rules.push({
          sourceFieldName: '__DEFAULT__',
          targetColumnName: col.name,
          targetSqlType: col.sqlType,
          transform: 'CONSTANT_DEFAULT',
          trimPadding: false,
          sensitive: false,
          nullable: col.nullable,
        });
        continue;
      }

      const best = headers
        .map((h) => ({ h, sim: diceSimilarity(h, col.name) }))
        .sort((a, b) => b.sim - a.sim)[0];

      if (best && best.sim >= 0.55) {
        rules.push({
          sourceFieldName: best.h,
          targetColumnName: col.name,
          targetSqlType: col.sqlType,
          transform: inferTransform(col.sqlType),
          trimPadding: true,
          sensitive: /(ssn|password|cvv|card_num|phone)/i.test(col.name),
          nullable: col.nullable,
        });
      }
    }
    return rules;
  }

  evaluateMappingStaleness(
    mapping: DatasetMappingConfig | undefined,
    copybooks: CopybookLayout[],
    tables: TargetTableSchema[],
  ): { stale: boolean; staleReason?: string } {
    if (!mapping) return { stale: false };
    const targetTable = tables.find((t) => t.tableName === mapping.targetTableName);
    if (!targetTable) {
      return {
        stale: true,
        staleReason: `Target PostgreSQL table "${mapping.targetTableName}" no longer exists in project schema`,
      };
    }
    if (targetTable.fingerprint !== mapping.targetSchemaFingerprint) {
      return {
        stale: true,
        staleReason: `Target PostgreSQL schema for "${mapping.targetTableName}" changed after mapping was saved`,
      };
    }
    if (mapping.formatMode !== 'CSV') {
      const cpy = copybooks.find((c) => c.id === mapping.copybookId);
      if (!cpy) {
        return {
          stale: true,
          staleReason: `Source copybook "${mapping.copybookName}" is missing from project sources`,
        };
      }
      if (cpy.fingerprint !== mapping.copybookFingerprint) {
        return {
          stale: true,
          staleReason: `Copybook "${mapping.copybookName}" layout changed after mapping was saved`,
        };
      }
    }
    return { stale: false };
  }
}
