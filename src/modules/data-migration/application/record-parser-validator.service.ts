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
        return { ok: false, error: `Expected integer value, got "${trimmed}"` };
      }
      const normInt = unsigned.replace(/^0+(?=\d)/, '') || '0';
      return { ok: true, value: `${sign === '-' && normInt !== '0' ? '-' : ''}${normInt}` };
    }
    const [intRaw, fracRaw = ''] = unsigned.split('.');
    const intClean = intRaw.replace(/^0+(?=\d)/, '') || '0';
    if (decimalScale > 0) {
      const paddedFrac = fracRaw.padEnd(decimalScale, '0').slice(0, decimalScale);
      return {
        ok: true,
        value: `${sign === '-' && (intClean !== '0' || !/^0+$/.test(paddedFrac)) ? '-' : ''}${intClean}.${paddedFrac}`,
      };
    }
    return { ok: true, value: fracRaw ? `${sign}${intClean}.${fracRaw}` : `${sign}${intClean}` };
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
    return { ok: false, error: `Invalid numeric characters in value "${rawInput}"` };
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
    return { ok: false, error: `Invalid date format "${trimmed}" (expected YYYY-MM-DD or YYYYMMDD)` };
  }

  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return { ok: false, error: `Invalid calendar date "${iso}"` };
  }
  return { ok: true, value: iso };
}

/** Splits an RFC-4180 CSV line cleanly (supports quoted fields and escaped quotes `""`). */
export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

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
      } else if (ch === ',') {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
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

@Injectable()
export class RecordParserValidatorService {
  detectFileSample(filePath: string, totalSizeBytes: number): DetectedFileSample {
    const sampleSize = Math.min(65536, totalSizeBytes);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(sampleSize);
    try {
      fs.readSync(fd, buf, 0, sampleSize, 0);
    } finally {
      fs.closeSync(fd);
    }

    // Check binary / EBCDIC density before assuming ASCII text
    let controlOrNonAsciiCount = 0;
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i];
      if (b === 0x00 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b >= 0x80) {
        controlOrNonAsciiCount++;
      }
    }
    if (buf.length > 0 && controlOrNonAsciiCount / buf.length > 0.08) {
      return {
        format: 'AUTO',
        encodingStatus: 'UNSUPPORTED_BINARY_OR_EBCDIC',
        estimatedRecordCount: 0,
        diagnosticMessage:
          'Dataset contains binary, packed COMP-3, or raw EBCDIC bytes. Convert to ASCII/UTF-8 text extract or CSV before uploading.',
      };
    }

    const textSample = buf.toString('utf8');
    const ext = path.extname(filePath).toLowerCase();
    const lines = textSample.split(/\r?\n/).filter((l) => l.length > 0);

    if (ext === '.csv') {
      const headers = lines[0] ? parseCsvLine(lines[0]).map((h) => h.trim()) : [];
      const avgLineBytes = lines.length > 0 ? Math.max(1, Math.round(sampleSize / lines.length)) : 1;
      return {
        format: 'CSV',
        encodingStatus: 'UTF8_ASCII_OK',
        detectedLineLength: lines[0]?.length,
        csvHeaders: headers,
        estimatedRecordCount: Math.max(0, Math.round(totalSizeBytes / avgLineBytes) - 1),
      };
    }

    if (lines.length > 1 || (lines.length === 1 && /\r?\n/.test(textSample))) {
      const detectedLineLength = lines[0]?.length;
      const avgBytesPerLine = lines.length > 0 ? sampleSize / lines.length : totalSizeBytes;
      const estimatedRecordCount =
        sampleSize === totalSizeBytes
          ? lines.length
          : Math.max(lines.length, Math.round(totalSizeBytes / Math.max(1, avgBytesPerLine)));
      return {
        format: 'FIXED_WIDTH_LINE',
        encodingStatus: 'UTF8_ASCII_OK',
        detectedLineLength,
        estimatedRecordCount,
      };
    }

    return {
      format: 'FIXED_WIDTH_CONTINUOUS',
      encodingStatus: 'UTF8_ASCII_OK',
      detectedLineLength: lines[0]?.length,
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

    const pkColNames = options.targetTable.primaryKeyColumns;
    const csvHeaderIndex = new Map<string, number>();

    const processRawRow = (rawRow: string, rowNum: number, csvValues?: string[]) => {
      totalRecords++;
      const rowIssues: ValidationIssue[] = [];
      const parsedCols: Record<string, string | null> = {};

      if (options.mapping.formatMode !== 'CSV' && options.copybook) {
        const expectedLen = options.copybook.recordLength;
        const minLen = options.mapping.allowTrimmedTrailingFiller
          ? options.copybook.minMeaningfulLength
          : expectedLen;
        if (rawRow.length < minLen) {
          truncationRiskCount++;
          rowIssues.push({
            rowNumber: rowNum,
            code: 'RECORD_TOO_SHORT',
            message: `Record length ${rawRow.length} is shorter than minimum required length ${minLen} (declared ${expectedLen})`,
          });
        } else if (rawRow.length > expectedLen) {
          truncationRiskCount++;
          rowIssues.push({
            rowNumber: rowNum,
            code: 'RECORD_TOO_LONG',
            message: `Record length ${rawRow.length} exceeds copybook record length ${expectedLen}`,
          });
        }
      }

      for (const rule of options.mapping.fieldMappings) {
        if (rule.transform === 'CONSTANT_DEFAULT') {
          parsedCols[rule.targetColumnName] = null;
          continue;
        }

        let rawSlice = '';
        if (options.mapping.formatMode === 'CSV' && csvValues) {
          const colIdx = csvHeaderIndex.get(rule.sourceFieldName.toLowerCase());
          rawSlice = colIdx !== undefined ? (csvValues[colIdx] ?? '') : '';
        } else {
          const offset = rule.sourceByteOffset ?? 0;
          const length = rule.sourceByteLength ?? 0;
          rawSlice = rawRow.slice(offset, offset + length);
        }

        const cpyField = options.copybook?.fields.find((f) => f.name === rule.sourceFieldName);
        const colSpec = options.targetTable.columns.find((c) => c.name === rule.targetColumnName);
        const decoded = this.decodeFieldValue(rawSlice, rule, cpyField?.decimalScale ?? 0, colSpec);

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

      // Check primary key presence + duplicate key tracking
      const pkVal = pkColNames.map((k) => parsedCols[k] ?? '').join('|');
      if (pkColNames.length > 0 && pkColNames.some((k) => parsedCols[k] === null || parsedCols[k] === '')) {
        rowIssues.push({
          rowNumber: rowNum,
          targetColumn: pkColNames.join(','),
          code: 'NULL_PRIMARY_KEY',
          message: `Primary key column(s) (${pkColNames.join(', ')}) cannot be empty`,
        });
      } else if (pkColNames.length > 0) {
        if (seenPks.has(pkVal)) {
          duplicateKeyCount++;
          duplicateKeys.add(pkVal);
          if (options.mapping.duplicatePolicy === 'REJECT_ON_CONFLICT') {
            rowIssues.push({
              rowNumber: rowNum,
              targetColumn: pkColNames.join(','),
              code: 'DUPLICATE_PRIMARY_KEY',
              message: `Duplicate primary key "${pkVal}" conflicts with target PK (${pkColNames.join(', ')})`,
            });
          }
        } else {
          seenPks.add(pkVal);
        }
      }

      if (rowIssues.length > 0) {
        invalidRecords++;
        rowIssues.forEach(recordIssue);
      } else {
        validRecords++;
      }

      if (previewRows.length < maxPreview) {
        const maskedCols: Record<string, string | null> = {};
        for (const rule of options.mapping.fieldMappings) {
          const val = parsedCols[rule.targetColumnName] ?? null;
          maskedCols[rule.targetColumnName] =
            val !== null && rule.sensitive ? maskSensitiveValue(val, rule.targetColumnName) : val;
        }
        const safeSnippet = rawRow.slice(0, 64).replace(/[^\x20-\x7e]/g, '?');
        const hasSensitiveRule = options.mapping.fieldMappings.some((r) => r.sensitive);
        previewRows.push({
          rowNumber: rowNum,
          rawMaskedSnippet: hasSensitiveRule ? `${safeSnippet.slice(0, 20)}... [masked preview]` : safeSnippet,
          parsedColumns: maskedCols,
          issues: rowIssues.map((i) => `${i.code}: ${i.message}`),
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
          processRawRow(chunk.slice(0, bytesRead).toString('utf8'), rowNum);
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
        if (!line) continue;
        lineIndex++;
        if (options.mapping.formatMode === 'CSV' && lineIndex === 1) {
          const headers = parseCsvLine(line);
          headers.forEach((h, idx) => csvHeaderIndex.set(h.trim().toLowerCase(), idx));
          continue;
        }
        const rowNum = options.mapping.formatMode === 'CSV' ? lineIndex - 1 : lineIndex;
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
    colSpec?: { maxLength?: number; nullable?: boolean },
  ): { ok: true; value: string | null } | { ok: false; code: string; message: string } {
    const trimmed = rule.trimPadding ? rawSlice.trim() : rawSlice;
    const isEmpty = trimmed.length === 0;

    if (isEmpty) {
      if (!rule.nullable && colSpec?.nullable === false) {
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
      if (rule.transform === 'INTEGER') {
        const asBig = BigInt(decoded.value);
        if (rule.targetSqlType.startsWith('INTEGER') && (asBig > 2147483647n || asBig < -2147483648n)) {
          return {
            ok: false,
            code: 'NUMERIC_OVERFLOW',
            message: `Value ${decoded.value} exceeds PostgreSQL INTEGER range for "${rule.targetColumnName}"`,
          };
        }
      }
      return { ok: true, value: decoded.value };
    }

    if (rule.transform === 'DATE_ISO') {
      const normalized = normalizeDateValue(trimmed);
      if (!normalized.ok) {
        return { ok: false, code: 'INVALID_DATE', message: normalized.error };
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
