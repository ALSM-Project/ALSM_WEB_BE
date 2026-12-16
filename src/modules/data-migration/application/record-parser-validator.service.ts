import { Injectable } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type {
  CopybookLayout,
  DatasetMappingConfig,
  FieldMappingRule,
  MaskedPreviewRow,
  RecordFormatMode,
  TargetColumnSchema,
  TargetTableSchema,
  ValidationIssue,
  ValidationSummary,
} from '../domain/data-migration.types';

const OVERPUNCH_MAP: Record<string, { sign: '+' | '-'; digit: string }> = {
  '{': { sign: '+', digit: '0' },
  A: { sign: '+', digit: '1' },
  B: { sign: '+', digit: '2' },
  C: { sign: '+', digit: '3' },
  D: { sign: '+', digit: '4' },
  E: { sign: '+', digit: '5' },
  F: { sign: '+', digit: '6' },
  G: { sign: '+', digit: '7' },
  H: { sign: '+', digit: '8' },
  I: { sign: '+', digit: '9' },
  '}': { sign: '-', digit: '0' },
  J: { sign: '-', digit: '1' },
  K: { sign: '-', digit: '2' },
  L: { sign: '-', digit: '3' },
  M: { sign: '-', digit: '4' },
  N: { sign: '-', digit: '5' },
  O: { sign: '-', digit: '6' },
  P: { sign: '-', digit: '7' },
  Q: { sign: '-', digit: '8' },
  R: { sign: '-', digit: '9' },
  // MicroFocus / ANSI lowercase negative overpunch
  p: { sign: '-', digit: '0' },
  q: { sign: '-', digit: '1' },
  r: { sign: '-', digit: '2' },
  s: { sign: '-', digit: '3' },
  t: { sign: '-', digit: '4' },
  u: { sign: '-', digit: '5' },
  v: { sign: '-', digit: '6' },
  w: { sign: '-', digit: '7' },
  x: { sign: '-', digit: '8' },
  y: { sign: '-', digit: '9' },
};

const MAX_RECORDED_ISSUES = 200;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sensitiveColumn = /card.*(?:num|number)|\bpan\b|cvv|\bcvc\b|ssn|password|secret|phone|email|birth|\bdob\b|govt|tax|first.?name|last.?name|middle.?name|embossed.?name|addr|customer.?name/i;

export function reportResolution(code: string): string {
  if (code.startsWith('DUPLICATE_')) return 'Verify every primary key column and correct duplicate source records if needed.';
  if (code === 'INVALID_MAPPING') return 'Confirm the mapping for this column against the source layout and target schema.';
  if (code.includes('NUMERIC')) return 'Check the numeric field, sign, decimal scale and target precision.';
  if (code === 'INVALID_DATE') return 'Check the source date and its mapped format.';
  if (code === 'FOREIGN_KEY_VIOLATION') return 'Load the referenced parent record or correct the foreign key.';
  if (code === 'UNIQUE_CONSTRAINT_VIOLATION') return 'Check the named unique constraint and conflicting records.';
  if (code === 'CHECK_CONSTRAINT_VIOLATION') return 'Correct the value that violates the named check constraint.';
  if (code === 'BLANK_RECORD') return 'Remove the empty record from the extract.';
  if (code.includes('ENCODING')) return 'Export the source as valid UTF-8 and check fixed-width byte boundaries.';
  if (code.includes('LONG') || code.includes('SHORT')) return 'Check the copybook and field widths against the source extract.';
  return 'Check the required field and confirm its mapping.';
}

export function maskSensitiveValue(value: string | null | undefined, hintName?: string): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (hintName && /(password|pwd|secret|cvv|pin)/i.test(hintName)) {
    return '[REDACTED]';
  }
  if (trimmed.length <= 4) return '*'.repeat(trimmed.length);
  return `${'*'.repeat(Math.min(12, trimmed.length - 4))}${trimmed.slice(-4)}`;
}

/**
 * Decodes COBOL DISPLAY numeric text (with optional signed overpunch & implied V decimal)
 * into an exact normalized decimal/integer string WITHOUT floating-point rounding.
 */
export function decodeCobolDisplayNumeric(
  rawInput: string,
  decimalScale: number,
  explicitMode: 'INTEGER' | 'DECIMAL' = decimalScale > 0 ? 'DECIMAL' : 'INTEGER',
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: 'Numeric field is empty' };
  }

  // Handle explicit ASCII decimals (from CSV or pre-formatted extracts) cleanly
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed) && (trimmed.includes('.') || explicitMode === 'DECIMAL' && decimalScale === 0)) {
    const sign = trimmed.startsWith('-') ? '-' : '';
    const unsigned = trimmed.replace(/^[+-]/, '');
    if (explicitMode === 'INTEGER') {
      if (unsigned.includes('.')) {
        return { ok: false, error: 'Expected an integer without a decimal point' };
      }
      const normInt = unsigned.replace(/^0+(?=\d)/, '') || '0';
      return { ok: true, value: `${sign === '-' && normInt !== '0' ? '-' : ''}${normInt}` };
    }
    const [intRaw, fracRaw = ''] = unsigned.split('.');
    const intClean = intRaw.replace(/^0+(?=\d)/, '') || '0';
    if (decimalScale > 0) {
      if (/[1-9]/.test(fracRaw.slice(decimalScale))) {
        return { ok: false, error: 'Fractional digits exceed the source decimal scale' };
      }
      const paddedFrac = fracRaw.padEnd(decimalScale, '0').slice(0, decimalScale);
      return {
        ok: true,
        value: `${sign === '-' && (intClean !== '0' || !/^0+$/.test(paddedFrac)) ? '-' : ''}${intClean}.${paddedFrac}`,
      };
    }
    const finalSign = intClean === '0' && !/[1-9]/.test(fracRaw) ? '' : sign;
    return { ok: true, value: fracRaw ? `${finalSign}${intClean}.${fracRaw}` : `${finalSign}${intClean}` };
  }

  let sign: '+' | '-' = '+';
  let work = trimmed;

  if (work.startsWith('+') || work.startsWith('-')) {
    sign = work[0] === '-' ? '-' : '+';
    work = work.slice(1);
  } else if (work.endsWith('+') || work.endsWith('-')) {
    sign = work[work.length - 1] === '-' ? '-' : '+';
    work = work.slice(0, -1);
  } else if (work.length > 0 && OVERPUNCH_MAP[work[work.length - 1]]) {
    const entry = OVERPUNCH_MAP[work[work.length - 1]];
    sign = entry.sign;
    work = work.slice(0, -1) + entry.digit;
  }

  if (!/^\d+$/.test(work)) {
    return { ok: false, error: 'Invalid numeric characters' };
  }

  if (decimalScale <= 0) {
    const intClean = work.replace(/^0+(?=\d)/, '') || '0';
    const finalSign = sign === '-' && intClean !== '0' ? '-' : '';
    return { ok: true, value: `${finalSign}${intClean}` };
  }

  const padded = work.padStart(decimalScale + 1, '0');
  const splitIdx = padded.length - decimalScale;
  const intPart = (padded.slice(0, splitIdx).replace(/^0+(?=\d)/, '') || '0');
  const fracPart = padded.slice(splitIdx);
  const finalSign = sign === '-' && (intPart !== '0' || !/^0+$/.test(fracPart)) ? '-' : '';
  return { ok: true, value: `${finalSign}${intPart}.${fracPart}` };
}

export function normalizeDateValue(rawInput: string): { ok: true; value: string | null } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed || /^0{8}$/.test(trimmed)) return { ok: true, value: null };

  let year: number;
  let month: number;
  let day: number;
  let iso: string;

  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const compactMatch = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
    iso = trimmed;
  } else if (compactMatch) {
    year = Number(compactMatch[1]);
    month = Number(compactMatch[2]);
    day = Number(compactMatch[3]);
    iso = `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
  } else {
    return { ok: false, error: 'Invalid date format (expected YYYY-MM-DD or YYYYMMDD)' };
  }

  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return { ok: false, error: 'Invalid calendar date' };
  }
  return { ok: true, value: iso };
}

/** Splits an RFC-4180 CSV line cleanly (supports quoted fields and escaped quotes `""`). */
export function parseCsvLine(line: string): string[] {
  return parseCsvCells(line).map((cell) => cell.value);
}

export function parsePreparedCsvLine(line: string): (string | null)[] {
  return parseCsvCells(line).map(({ value, quoted }) => !quoted && value === '\\N' ? null : value);
}

function parseCsvCells(line: string): { value: string; quoted: boolean }[] {
  const result: { value: string; quoted: boolean }[] = [];
  let current = '';
  let inQuotes = false;
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        quoted = true;
      } else if (ch === ',') {
        result.push({ value: current, quoted });
        current = '';
        quoted = false;
      } else {
        current += ch;
      }
    }
  }
  result.push({ value: current, quoted });
  return result;
}

export interface DetectedFileSample {
  format: RecordFormatMode;
  encodingStatus: 'UTF8_ASCII_OK' | 'UNSUPPORTED_BINARY_OR_EBCDIC' | 'MIXED_CONTROL_BYTES';
  detectedLineLength?: number;
  csvHeaders?: string[];
  estimatedRecordCount: number;
  diagnosticMessage?: string;
}

export function migrationRowPreview(
  columns: Record<string, string | null>,
  rules: FieldMappingRule[],
  maskAll = false,
): Record<string, string | null> {
  return Object.fromEntries(rules.map((rule) => {
    const column = rule.targetColumnName;
    const value = columns[column] ?? null;
    const sensitive = rule.sensitive || sensitiveColumn.test(column) || sensitiveColumn.test(rule.sourceFieldName);
    return [column, value !== null && (maskAll || sensitive) ? '[masked]' : value];
  }));
}

@Injectable()
export class RecordParserValidatorService {
  parseMappedRecord(
    rawRow: string | Buffer,
    rowNumber: number,
    rules: FieldMappingRule[],
    table: TargetTableSchema,
    allowTrimmedFiller: boolean,
    copybook?: CopybookLayout,
    csv?: { values: string[]; headerIndex: Map<string, number> },
  ): { columns: Record<string, string | null>; issues: ValidationIssue[]; key?: string } {
    const columns: Record<string, string | null> = Object.create(null);
    const issues: ValidationIssue[] = [];
    const bytes = Buffer.isBuffer(rawRow) ? rawRow : Buffer.from(rawRow, 'utf8');
    if (bytes.length === 0 || (typeof rawRow === 'string' && !rawRow.trim())) {
      return { columns, issues: [{ rowNumber, code: 'BLANK_RECORD', message: 'Record is empty' }] };
    }
    if (typeof rawRow === 'string' && hasInvalidControlOrReplacementChar(rawRow)) {
      return { columns, issues: [{ rowNumber, code: 'INVALID_ENCODING', message: 'Record contains invalid UTF-8 or control bytes' }] };
    }

    if (!csv && copybook) {
      const min = allowTrimmedFiller ? copybook.minMeaningfulLength : copybook.recordLength;
      const max = copybook.recordLength;
      if (bytes.length < min || bytes.length > max) {
        return { columns, issues: [{
          rowNumber,
          code: bytes.length < min ? 'RECORD_TOO_SHORT' : 'RECORD_TOO_LONG',
          message: `Record length ${bytes.length} bytes is outside the copybook range ${min}–${max}`,
        }] };
      }
    }
    for (const rule of rules) {
      const col = table.columns.find((candidate) => candidate.name === rule.targetColumnName);
      const field = copybook?.fields.find((candidate) => candidate.name === rule.sourceFieldName);
      const issue = (code: string, message: string) => issues.push({
        rowNumber, fieldName: rule.sourceFieldName, targetColumn: rule.targetColumnName, code, message,
      });
      if (!col) {
        issue('INVALID_MAPPING', 'Mapped target column does not exist');
        continue;
      }
      if (rule.transform === 'CONSTANT_DEFAULT') continue;
      let raw: string;
      if (csv) {
        const index = csv.headerIndex.get(rule.sourceFieldName.toLowerCase());
        if (index === undefined) {
          issue('INVALID_MAPPING', 'Mapped source header does not exist');
          continue;
        }
        if (index >= csv.values.length) {
          issue('RECORD_TOO_SHORT', 'CSV row is missing a mapped field');
          continue;
        }
        raw = csv.values[index];
      } else {
        const { sourceByteOffset: offset, sourceByteLength: length } = rule;
        if (offset === undefined || length === undefined || !Number.isInteger(offset) || !Number.isInteger(length) ||
            offset < 0 || length <= 0 || !field || field.isFiller || offset !== field.byteOffset || length !== field.byteLength) {
          issue('INVALID_MAPPING', 'Mapped byte range does not match a copybook field');
          continue;
        }
        if (offset + length > bytes.length) {
          issue('RECORD_TOO_SHORT', 'Record ends before the mapped field');
          continue;
        }
        try {
          raw = utf8Decoder.decode(bytes.subarray(offset, offset + length));
        } catch {
          issue('INVALID_ENCODING', 'Mapped field splits a character or contains invalid UTF-8');
          continue;
        }
      }
      if (field?.numeric && !field.signed && !/^\d*$/.test(raw.trim()) &&
          (rule.transform === 'INTEGER' || rule.transform === 'DECIMAL')) {
        issue('INVALID_NUMERIC', 'Unsigned DISPLAY field must contain digits');
        continue;
      }
      if (field?.signed && field.signPosition === 'LEADING' && !field.signSeparate && OVERPUNCH_MAP[raw[0]]) {
        const leading = OVERPUNCH_MAP[raw[0]];
        raw = leading.sign + leading.digit + raw.slice(1);
      }
      const decoded = this.decodeFieldValue(raw, rule, field?.decimalScale ?? 0, col);
      if (decoded.ok) columns[col.name] = decoded.value;
      else issue(decoded.code, decoded.message);
    }

    const keyColumns = table.primaryKeyColumns;
    if (issues.length === 0 && keyColumns.some((name) => columns[name] == null || columns[name] === '')) {
      issues.push({
        rowNumber, targetColumn: keyColumns.join(', '), code: 'NULL_PRIMARY_KEY',
        message: 'Every primary key column must be mapped and nonblank', constraint: 'PRIMARY KEY',
      });
    }
    return {
      columns, issues,
      key: issues.length === 0 && keyColumns.length ? JSON.stringify(keyColumns.map((name) => columns[name])) : undefined,
    };
  }

  detectFileSample(filePath: string, totalSizeBytes: number): DetectedFileSample {
    const sampleSize = Math.min(65536, totalSizeBytes);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(sampleSize);
    try {
      fs.readSync(fd, buf, 0, sampleSize, 0);
    } finally {
      fs.closeSync(fd);
    }

    const sampledPart = sampleSize < totalSizeBytes;
    let textSample: string;
    try {
      textSample = new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: sampledPart });
    } catch {
      textSample = buf.toString('utf8');
    }
    const controls = buf.filter((b) => b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d).length;
    const invalidCharacters = (textSample.match(/\uFFFD/g) ?? []).length;
    if (buf.length > 0 && (controls + invalidCharacters) / buf.length > 0.08) {
      return {
        format: 'AUTO',
        encodingStatus: 'UNSUPPORTED_BINARY_OR_EBCDIC',
        estimatedRecordCount: 0,
        diagnosticMessage:
          'Dataset contains binary, packed COMP-3, or raw EBCDIC bytes. Convert to ASCII/UTF-8 text extract or CSV before uploading.',
      };
    }

    const encodingStatus = controls || invalidCharacters ? 'MIXED_CONTROL_BYTES' : 'UTF8_ASCII_OK';
    const ext = path.extname(filePath).toLowerCase();
    const lastNewline = textSample.lastIndexOf('\n');
    const hasLineBreak = lastNewline >= 0;
    const countableText = sampledPart && hasLineBreak ? textSample.slice(0, lastNewline + 1) : textSample;
    const lines = countableText ? countableText.split(/\r?\n/) : [];
    if (countableText.endsWith('\n')) lines.pop();
    const firstDataLine = lines.find((line) => line.length > 0);
    const sampledBytes = sampledPart ? Buffer.byteLength(countableText) : totalSizeBytes;
    const estimate = sampledPart && lines.length
      ? Math.max(lines.length, Math.round((totalSizeBytes * lines.length) / Math.max(1, sampledBytes)))
      : lines.length;

    if (ext === '.csv') {
      const headers = lines[0] ? parseCsvLine(lines[0]).map((h) => h.trim()) : [];
      return {
        format: 'CSV',
        encodingStatus,
        detectedLineLength: lines[0] === undefined ? undefined : Buffer.byteLength(lines[0]),
        csvHeaders: headers,
        estimatedRecordCount: Math.max(0, estimate - 1),
      };
    }

    if (hasLineBreak) {
      const detectedLineLength = firstDataLine === undefined ? undefined : Buffer.byteLength(firstDataLine);
      return {
        format: 'FIXED_WIDTH_LINE',
        encodingStatus,
        detectedLineLength,
        estimatedRecordCount: estimate,
      };
    }

    return {
      format: 'FIXED_WIDTH_CONTINUOUS',
      encodingStatus,
      detectedLineLength: lines[0] === undefined ? undefined : Buffer.byteLength(lines[0]),
      estimatedRecordCount: totalSizeBytes > 0 ? 1 : 0,
    };
  }

  /**
   * Streams any dataset up to `maxRows` rows (or all rows during validation/preview) and evaluates every field mapping.
   */
  async validateDatasetFile(options: {
    filePath: string;
    sizeBytes: number;
    mapping: DatasetMappingConfig;
    copybook?: CopybookLayout;
    targetTable: TargetTableSchema;
    maxPreviewRows?: number;
    rowCap?: number;
  }): Promise<{
    summary: ValidationSummary;
    previewRows: MaskedPreviewRow[];
    duplicateKeys: Set<string>;
  }> {
    const sample = this.detectFileSample(options.filePath, options.sizeBytes);
    if (sample.encodingStatus === 'UNSUPPORTED_BINARY_OR_EBCDIC') {
      return {
        summary: {
          validatedAt: new Date(),
          totalRecords: 0,
          validRecords: 0,
          invalidRecords: 1,
          duplicateKeyCount: 0,
          truncationRiskCount: 0,
          encodingStatus: 'UNSUPPORTED_BINARY_OR_EBCDIC',
          passed: false,
          issues: [
            {
              rowNumber: 1,
              code: 'UNSUPPORTED_BINARY_OR_EBCDIC',
              message: sample.diagnosticMessage ?? 'Unsupported binary or EBCDIC encoding',
            },
          ],
          truncatedIssueCount: 0,
        },
        previewRows: [],
        duplicateKeys: new Set(),
      };
    }

    if (options.copybook && options.copybook.unsupportedFeatures.length > 0) {
      return {
        summary: {
          validatedAt: new Date(),
          totalRecords: 0,
          validRecords: 0,
          invalidRecords: 1,
          duplicateKeyCount: 0,
          truncationRiskCount: 0,
          encodingStatus: sample.encodingStatus,
          passed: false,
          issues: options.copybook.unsupportedFeatures.map((feat) => ({
            rowNumber: 0,
            code: 'UNSUPPORTED_COPYBOOK_CONSTRUCT',
            message: feat,
          })),
          truncatedIssueCount: 0,
        },
        previewRows: [],
        duplicateKeys: new Set(),
      };
    }

    const issues: ValidationIssue[] = [];
    let truncatedIssueCount = 0;
    const recordIssue = (issue: ValidationIssue) => {
      if (issues.length < MAX_RECORDED_ISSUES) issues.push(issue);
      else truncatedIssueCount++;
    };

    const seenPks = new Set<string>();
    const duplicateKeys = new Set<string>();
    let totalRecords = 0;
    let validRecords = 0;
    let invalidRecords = 0;
    let duplicateKeyCount = 0;
    let truncationRiskCount = 0;
    const previewRows: MaskedPreviewRow[] = [];
    const maxPreview = options.maxPreviewRows ?? 25;

    const csvHeaderIndex = new Map<string, number>();
    const processRawRow = (rawRow: string | Buffer, rowNum: number, csvValues?: string[]) => {
      totalRecords++;
      const { columns, issues: rowIssues, key } = this.parseMappedRecord(
        rawRow, rowNum, options.mapping.fieldMappings, options.targetTable,
        options.mapping.allowTrimmedTrailingFiller, options.copybook,
        csvValues ? { values: csvValues, headerIndex: csvHeaderIndex } : undefined,
      );

      if (rowIssues.some(({ code }) => code === 'RECORD_TOO_SHORT' || code === 'RECORD_TOO_LONG')) truncationRiskCount++;
      if (key !== undefined && seenPks.has(key)) {
        duplicateKeyCount++;
        duplicateKeys.add(key);
        if (options.mapping.duplicatePolicy !== 'UPSERT') {
          const skipped = options.mapping.duplicatePolicy === 'SKIP_DUPLICATES';
          rowIssues.push({
            rowNumber: rowNum,
            targetColumn: options.targetTable.primaryKeyColumns.join(', '),
            constraint: 'PRIMARY KEY',
            code: skipped ? 'DUPLICATE_PRIMARY_KEY_SKIPPED' : 'DUPLICATE_PRIMARY_KEY',
            message: skipped ? 'Duplicate full primary key skipped' : 'Duplicate full primary key',
          });
          if (skipped) {
            rowIssues.forEach(recordIssue);
            return;
          }
        }
      } else if (key !== undefined) {
        seenPks.add(key);
      }

      if (rowIssues.length > 0) {
        invalidRecords++;
        rowIssues.forEach(recordIssue);
      } else {
        validRecords++;
      }

      if (previewRows.length < maxPreview) {
        previewRows.push({
          rowNumber: rowNum,
          rawMaskedSnippet: '[masked record]',
          parsedColumns: migrationRowPreview(columns, options.mapping.fieldMappings),
          issues: rowIssues.map((i) => i.code + ': ' + i.message),
        });
      }
    };

    if (options.mapping.formatMode === 'FIXED_WIDTH_CONTINUOUS' && options.copybook) {
      const lrecl = options.copybook.recordLength;
      const fd = fs.openSync(options.filePath, 'r');
      const chunk = Buffer.alloc(lrecl);
      let rowNum = 0;
      try {
        while (true) {
          const bytesRead = fs.readSync(fd, chunk, 0, lrecl, rowNum * lrecl);
          if (bytesRead === 0) break;
          rowNum++;
          processRawRow(chunk.subarray(0, bytesRead), rowNum);
          if (options.rowCap && totalRecords >= options.rowCap) break;
        }
      } finally {
        fs.closeSync(fd);
      }
    } else {
      const rl = readline.createInterface({
        input: fs.createReadStream(options.filePath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
      });
      let lineIndex = 0;
      for await (const line of rl) {
        lineIndex++;
        if (options.mapping.formatMode === 'CSV' && lineIndex === 1) {
          const headers = parseCsvLine(line);
          headers.forEach((h, idx) => csvHeaderIndex.set(h.trim().toLowerCase(), idx));
          continue;
        }
        const rowNum = lineIndex;
        const csvVals = options.mapping.formatMode === 'CSV' ? parseCsvLine(line) : undefined;
        processRawRow(line, rowNum, csvVals);
        if (options.rowCap && totalRecords >= options.rowCap) {
          rl.close();
          break;
        }
      }
    }

    const passed =
      invalidRecords === 0 &&
      (options.mapping.duplicatePolicy !== 'REJECT_ON_CONFLICT' || duplicateKeyCount === 0);

    return {
      summary: {
        validatedAt: new Date(),
        totalRecords,
        validRecords,
        invalidRecords,
        duplicateKeyCount,
        truncationRiskCount,
        encodingStatus: sample.encodingStatus,
        passed,
        issues,
        truncatedIssueCount,
      },
      previewRows,
      duplicateKeys,
    };
  }

  decodeFieldValue(
    rawSlice: string,
    rule: FieldMappingRule,
    decimalScale: number,
    colSpec?: Pick<TargetColumnSchema, 'maxLength' | 'nullable' | 'precision' | 'scale' | 'sqlType'>,
  ): { ok: true; value: string | null } | { ok: false; code: string; message: string } {
    const trimmed = rule.trimPadding ? rawSlice.trim() : rawSlice;
    const isEmpty = trimmed.length === 0;

    if (isEmpty) {
      if (!rule.nullable || colSpec?.nullable === false) {
        return {
          ok: false,
          code: 'REQUIRED_FIELD_EMPTY',
          message: `Required target column "${rule.targetColumnName}" cannot be blank`,
        };
      }
      return { ok: true, value: null };
    }

    if (rule.transform === 'INTEGER' || rule.transform === 'DECIMAL') {
      const decoded = decodeCobolDisplayNumeric(
        trimmed,
        decimalScale,
        rule.transform,
      );
      if (!decoded.ok) {
        return { ok: false, code: 'INVALID_NUMERIC', message: decoded.error };
      }
      const sqlType = (colSpec?.sqlType || rule.targetSqlType).toUpperCase();
      if (rule.transform === 'INTEGER') {
        const asBig = BigInt(decoded.value);
        const max = sqlType === 'BIGINT' ? 9223372036854775807n : sqlType === 'SMALLINT' ? 32767n : 2147483647n;
        if (asBig > max || asBig < -max - 1n) {
          return {
            ok: false,
            code: 'NUMERIC_OVERFLOW',
            message: `Value exceeds PostgreSQL ${sqlType} range`,
          };
        }
      }
      if (colSpec?.precision !== undefined && colSpec.scale !== undefined) {
        const { precision, scale } = colSpec;
        const [whole, fraction = ''] = decoded.value.replace(/^-/, '').split('.');
        const integerDigits = whole.replace(/^0+/, '').length;
        if (integerDigits > precision - scale || /[1-9]/.test(fraction.slice(scale))) {
          return { ok: false, code: 'NUMERIC_OVERFLOW', message: `Value cannot fit NUMERIC(${precision}, ${scale}) exactly` };
        }
        const paddedFraction = fraction.slice(0, scale).padEnd(scale, '0');
        const sign = decoded.value.startsWith('-') && /[1-9]/.test(whole + paddedFraction) ? '-' : '';
        return { ok: true, value: sign + whole + (scale ? '.' + paddedFraction : '') };
      }
      return { ok: true, value: decoded.value };
    }

    if (rule.transform === 'DATE_ISO') {
      const normalized = normalizeDateValue(trimmed);
      if (!normalized.ok) {
        return { ok: false, code: 'INVALID_DATE', message: normalized.error };
      }
      if (normalized.value === null && (!rule.nullable || colSpec?.nullable === false)) {
        return { ok: false, code: 'REQUIRED_FIELD_EMPTY', message: 'Required date cannot be blank or zero' };
      }
      return { ok: true, value: normalized.value };
    }

    const finalStr = rule.trimPadding ? trimmed : rawSlice;
    if (colSpec?.maxLength && finalStr.length > colSpec.maxLength) {
      return {
        ok: false,
        code: 'VALUE_TOO_LONG',
        message: `Value length ${finalStr.length} exceeds column "${rule.targetColumnName}" (${rule.targetSqlType})`,
      };
    }

    return { ok: true, value: finalStr };
  }
}


function hasInvalidControlOrReplacementChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0xfffd || (code >= 0x00 && code <= 0x08) || (code >= 0x0b && code <= 0x1f)) {
      return true;
    }
  }
  return false;
}
