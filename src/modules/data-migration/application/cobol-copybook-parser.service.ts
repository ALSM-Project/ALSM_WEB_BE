import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { CobolFieldLayout, CopybookLayout } from '../domain/data-migration.types';

const SENSITIVE_FIELD_RE =
  /(SSN|SIN|TAX|PWD|PASS|SECRET|CARD[-_]?NUM|PAN\b|CVV|CVC|PIN\b|GOVT|PHONE|MOBILE|EMAIL|DOB|BIRTH)/i;

const COPYBOOK_EXT_RE = /\.(cpy|cbl|cob)$/i;

interface RawCobolLine {
  lineNo: number;
  text: string;
}

interface ParsedItem {
  level: number;
  name: string;
  hasPic: boolean;
  pic: string;
  usage: CobolFieldLayout['usage'];
  signSeparate: boolean;
  signPosition?: 'LEADING' | 'TRAILING';
  occursCount?: number;
  redefines?: string;
}

/**
 * Strips fixed-format COBOL sequence numbers (cols 1-6), comment markers (col 7 = '*' or '/'),
 * and identification tags (cols 73-80) when a file matches standard 80-column fixed layout,
 * while remaining compatible with free-format COBOL copybooks.
 */
function preprocessCobolLines(content: string): RawCobolLine[] {
  const rawLines = content.split(/\r?\n/);
  const fixedLikeCount = rawLines.filter(
    (line) =>
      line.length >= 7 &&
      (/^\d{6}/.test(line) || line[6] === '*' || line[6] === '/' || line.slice(0, 6) === '      '),
  ).length;
  const treatAsFixed = rawLines.length > 0 && fixedLikeCount / rawLines.length >= 0.4;

  const cleaned: RawCobolLine[] = [];
  rawLines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    let body = raw;
    if (treatAsFixed) {
      if (raw.length > 6 && (raw[6] === '*' || raw[6] === '/')) {
        return;
      }
      if (raw.length > 6) {
        const sliced = raw.length > 72 ? raw.slice(6, 72) : raw.slice(6);
        body = sliced;
      }
    } else {
      const trimmed = body.trimStart();
      if (trimmed.startsWith('*>') || trimmed.startsWith('*')) return;
    }

    const inlineIdx = body.indexOf('*>');
    if (inlineIdx >= 0) {
      body = body.slice(0, inlineIdx);
    }
    if (body.trim().length > 0) {
      cleaned.push({ lineNo, text: body });
    }
  });
  return cleaned;
}

/** Splits preprocessed lines into period-terminated COBOL clauses. */
function collectClauses(lines: RawCobolLine[]): string[] {
  const joined = lines.map((l) => l.text).join(' ');
  const clauses: string[] = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '.' && !inSingle && !inDouble) {
      const next = joined[i + 1];
      // Decimal point inside PIC 9(3).99 is not a period terminator unless followed by whitespace or EOF
      if (next === undefined || /\s/.test(next)) {
        const trimmed = buf.trim();
        if (trimmed) clauses.push(trimmed);
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  const leftover = buf.trim();
  if (leftover) clauses.push(leftover);
  return clauses;
}

/**
 * Evaluates a single COBOL PIC string (after PIC/PICTURE [IS]) into byte length (assuming DISPLAY),
 * numeric/signed metadata, and decimal scale.
 */
export function parsePicClause(rawPic: string): {
  byteLength: number;
  numeric: boolean;
  signed: boolean;
  decimalScale: number;
  unsupportedReason?: string;
} {
  let normalized = rawPic.toUpperCase().replace(/\s+/g, '');
  if (!normalized) {
    return { byteLength: 0, numeric: false, signed: false, decimalScale: 0 };
  }

  let signed = false;
  if (normalized.startsWith('S')) {
    signed = true;
    normalized = normalized.slice(1);
  }

  // Expand repeat counts: X(10) -> XXXXXXXXXX, 9(04) -> 9999, etc.
  const expanded = normalized.replace(/([A-Z9ZBVPS+\-*$,/.])\s*\((\d+)\)/g, (_m, ch, cnt) =>
    ch.repeat(Number(cnt)),
  );

  // Check for unsupported floating-edit masks if mixed non-V editing
  if (/[CRDB]/i.test(expanded) && !/^[AX9VPSZ+\-$.,]+$/.test(expanded)) {
    return {
      byteLength: expanded.replace(/V/g, '').length,
      numeric: false,
      signed,
      decimalScale: 0,
      unsupportedReason: `Unsupported PICTURE symbols in "${rawPic}"`,
    };
  }

  const parts = expanded.split('V');
  if (parts.length > 2) {
    return {
      byteLength: expanded.replace(/V/g, '').length,
      numeric: true,
      signed,
      decimalScale: 0,
      unsupportedReason: `Multiple implied decimal positions in PICTURE "${rawPic}"`,
    };
  }

  const intPart = parts[0] ?? '';
  const fracPart = parts[1] ?? '';
  const byteLength = intPart.length + fracPart.length;
  const decimalScale = fracPart.replace(/[^9Z]/g, '').length;
  const numeric = /^[9SZVP+\-]+$/i.test(expanded) && expanded.includes('9');

  return {
    byteLength,
    numeric,
    signed,
    decimalScale,
  };
}

function parseDataItemClause(clause: string): ParsedItem | null {
  const match = clause.match(/^\s*(\d{1,2})\s+([A-Za-z0-9-]+)(?:\s+(.*))?$/i);
  if (!match) return null;

  const level = Number(match[1]);
  const name = match[2].toUpperCase();
  const rest = (match[3] ?? '').trim();

  if (level === 88 || level === 66) return null;

  const picMatch = rest.match(/\bPIC(?:TURE)?(?:\s+IS)?\s+([^\s]+)/i);
  const hasPic = Boolean(picMatch);
  const pic = picMatch ? picMatch[1] : '';

  let usage: CobolFieldLayout['usage'] = 'DISPLAY';
  if (/\b(COMP-3|COMPUTATIONAL-3|PACKED-DECIMAL)\b/i.test(rest)) usage = 'COMP-3';
  else if (/\b(COMP-4|COMP-5|COMP\b|COMPUTATIONAL\b|BINARY)\b/i.test(rest)) usage = 'COMP';

  const signMatch = rest.match(/\bSIGN(?:\s+IS)?\s+(LEADING|TRAILING)(?:\s+(SEPARATE)(?:\s+CHARACTER)?)?/i);
  const signSeparate = Boolean(signMatch && signMatch[2]);
  const signPosition = signMatch ? (signMatch[1].toUpperCase() as 'LEADING' | 'TRAILING') : undefined;

  const occursMatch = rest.match(/\bOCCURS\s+(\d+)/i);
  const redefinesMatch = rest.match(/\bREDEFINES\s+([A-Za-z0-9-]+)/i);

  return {
    level,
    name,
    hasPic,
    pic,
    usage,
    signSeparate,
    signPosition,
    occursCount: occursMatch ? Number(occursMatch[1]) : undefined,
    redefines: redefinesMatch ? redefinesMatch[1].toUpperCase() : undefined,
  };
}

function normalizeColumnHint(cobolFieldName: string): string {
  return cobolFieldName
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9]+-/, (prefix) => {
      // Preserve meaningful prefixes except short record abbreviations like ACCT-, CUST-, XREF-, TRAN-, SEC-USR-, TRANCAT-, PA8-
      if (/^(acct|cust|card|xref|tran|trancat|sec-usr|fd|out|ws|pa8|pa9)-$/i.test(prefix)) {
        return '';
      }
      return prefix;
    })
    .replace(/-/g, '_')
    .replace(/^_+|_+$/g, '');
}

@Injectable()
export class CobolCopybookParserService {
  /**
   * Scans COBOL program sources (.cbl/.cob) to discover SELECT <file> ASSIGN TO <ddName>
   * and FD -> COPY links so copybooks can be associated with DD names dynamically.
   */
  extractProgramFdHints(files: { name: string; content: string }[]): Map<string, Set<string>> {
    const hintsByCopybook = new Map<string, Set<string>>();

    for (const file of files) {
      if (!/\.(cbl|cob)$/i.test(file.name)) continue;
      const lines = preprocessCobolLines(file.content);
      const clauses = collectClauses(lines);

      const selectToDd = new Map<string, string>();
      let currentFdFile: string | undefined;

      for (const clause of clauses) {
        const selectMatch = clause.match(/\bSELECT\s+([A-Za-z0-9-]+)\s+ASSIGN\s+(?:TO\s+)?(?:[A-Z]+-)?([A-Za-z0-9-]+)/i);
        if (selectMatch) {
          const selectName = selectMatch[1].toUpperCase();
          const ddName = selectMatch[2].toUpperCase().replace(/^['"]|['"]$/g, '');
          selectToDd.set(selectName, ddName);
          continue;
        }

        const fdMatch = clause.match(/^\s*FD\s+([A-Za-z0-9-]+)/i);
        if (fdMatch) {
          currentFdFile = fdMatch[1].toUpperCase();
          continue;
        }

        if (/\bWORKING-STORAGE\s+SECTION\b|\bPROCEDURE\s+DIVISION\b/i.test(clause)) {
          currentFdFile = undefined;
          continue;
        }

        const copyMatch = clause.match(/\bCOPY\s+([A-Za-z0-9-]+)/i);
        if (copyMatch && currentFdFile) {
          const dd = selectToDd.get(currentFdFile);
          if (dd) {
            const cpyName = copyMatch[1].toUpperCase();
            if (!hintsByCopybook.has(cpyName)) hintsByCopybook.set(cpyName, new Set());
            hintsByCopybook.get(cpyName)!.add(dd);
          }
        }
      }
    }

    return hintsByCopybook;
  }

  /**
   * Parses all copybooks (and any inline FD 01 layouts if copybook absent) from uploaded source files.
   */
  parseSourceFiles(files: { name: string; content: string }[]): CopybookLayout[] {
    const fdHints = this.extractProgramFdHints(files);
    const layouts: CopybookLayout[] = [];

    for (const file of files) {
      if (!COPYBOOK_EXT_RE.test(file.name)) continue;
      const ext = path.extname(file.name).toLowerCase();
      const baseNoExt = path.basename(file.name, ext).toUpperCase();

      // Skip BMS symbolic map copybooks or UI screen message copybooks that contain no persistent records
      // unless explicitly record-bearing. We still parse all .cpy files, prioritizing 01 record layouts.
      if (ext === '.cpy') {
        const parsed = this.parseCopybookContent(
          baseNoExt,
          file.name,
          file.content,
          Array.from(fdHints.get(baseNoExt) ?? []),
        );
        layouts.push(...parsed);
      } else {
        // Check if COBOL program defines standalone FD record layouts without an external COPY
        const inlineLayouts = this.parseInlineFdLayouts(file.name, file.content);
        layouts.push(...inlineLayouts);
      }
    }

    return layouts;
  }

  parseCopybookContent(
    baseName: string,
    sourceFile: string,
    content: string,
    ddHints: string[] = [],
  ): CopybookLayout[] {
    const lines = preprocessCobolLines(content);
    const clauses = collectClauses(lines);
    const parsedItems: ParsedItem[] = [];
    for (const clause of clauses) {
      const item = parseDataItemClause(clause);
      if (item) parsedItems.push(item);
    }
    if (parsedItems.length === 0) return [];

    // Group items by level-01 roots; if copybook has no 01 root (starts at 02/05 like VPARBA8.CPY),
    // treat all items sequentially as fields of one synthetic root record.
    const hasLevel01 = parsedItems.some((i) => i.level === 1);
    const recordGroups: { recordName: string; items: ParsedItem[] }[] = [];
    if (!hasLevel01) {
      recordGroups.push({
        recordName: `${baseName}-RECORD`,
        items: parsedItems,
      });
    } else {
      let currentGroup: { recordName: string; items: ParsedItem[] } | null = null;
      for (const item of parsedItems) {
        if (item.level === 1) {
          if (currentGroup) recordGroups.push(currentGroup);
          currentGroup = {
            recordName: item.name,
            items: item.hasPic ? [item] : [],
          };
        } else if (currentGroup) {
          currentGroup.items.push(item);
        }
      }
      if (currentGroup) recordGroups.push(currentGroup);
    }

    const layouts: CopybookLayout[] = [];
    for (const group of recordGroups) {
      // Filter items that are elementary leaves (either have PIC, or are unsupported REDEFINES/OCCURS)
      let offset = 0;
      const fields: CobolFieldLayout[] = [];
      const unsupportedFeatures: string[] = [];

      // Track group level stack for USAGE inheritance or OCCURS/REDEFINES detection
      let blockedGroupLevel: number | null = null;

      for (let i = 0; i < group.items.length; i++) {
        const item = group.items[i];

        if (blockedGroupLevel !== null) {
          if (item.level > blockedGroupLevel) {
            continue;
          }
          blockedGroupLevel = null;
        }

        if (item.redefines) {
          unsupportedFeatures.push(
            `REDEFINES on "${item.name}" REDEFINES "${item.redefines}" is not supported for automatic flat migration`,
          );
          if (!item.hasPic) blockedGroupLevel = item.level;
          continue;
        }

        if (item.occursCount && item.occursCount > 1) {
          unsupportedFeatures.push(
            `OCCURS ${item.occursCount} TIMES on "${item.name}" requires explicit flattening before migration`,
          );
          if (!item.hasPic) blockedGroupLevel = item.level;
          continue;
        }

        const nextItem = group.items[i + 1];
        const isGroupHeader = !item.hasPic && nextItem && nextItem.level > item.level;
        if (isGroupHeader || !item.hasPic) {
          continue;
        }

        const picInfo = parsePicClause(item.pic);
        let byteLength = picInfo.byteLength;
        let unsupportedReason = picInfo.unsupportedReason;

        if (item.signSeparate && picInfo.signed) {
          byteLength += 1;
        }

        if (item.usage === 'COMP-3' || item.usage === 'PACKED-DECIMAL') {
          byteLength = Math.ceil((picInfo.byteLength + 1) / 2);
          unsupportedReason = `Packed-decimal (${item.usage}) on field "${item.name}" requires prior ASCII/text unpacking`;
        } else if (item.usage === 'COMP' || item.usage === 'BINARY') {
          byteLength = picInfo.byteLength <= 4 ? 2 : picInfo.byteLength <= 9 ? 4 : 8;
          unsupportedReason = `Binary (${item.usage}) on field "${item.name}" is not supported for text extract parsing`;
        }

        if (unsupportedReason) {
          unsupportedFeatures.push(unsupportedReason);
        }

        const isFiller = item.name === 'FILLER' || item.name.endsWith('-FILLER');
        fields.push({
          name: item.name,
          normalizedColumnHint: isFiller ? 'filler' : normalizeColumnHint(item.name),
          level: item.level,
          pic: item.pic,
          usage: item.usage,
          byteOffset: offset,
          byteLength,
          signed: picInfo.signed,
          signSeparate: item.signSeparate,
          signPosition: item.signPosition,
          decimalScale: picInfo.decimalScale,
          numeric: picInfo.numeric,
          isFiller,
          sensitive: !isFiller && SENSITIVE_FIELD_RE.test(item.name),
          unsupportedReason,
        });

        offset += byteLength;
      }

      if (fields.length === 0 || offset <= 0) continue;

      let minMeaningfulLength = offset;
      for (let idx = fields.length - 1; idx >= 0; idx--) {
        if (fields[idx].isFiller) {
          minMeaningfulLength -= fields[idx].byteLength;
        } else {
          break;
        }
      }

      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            recordName: group.recordName,
            recordLength: offset,
            fields: fields.map((f) => `${f.name}:${f.pic}:${f.byteOffset}:${f.byteLength}:${f.usage}`),
          }),
        )
        .digest('hex')
        .slice(0, 16);

      const id =
        recordGroups.length === 1
          ? baseName
          : `${baseName}:${group.recordName}`;

      layouts.push({
        id,
        name: recordGroups.length === 1 ? baseName : `${baseName} (${group.recordName})`,
        sourceFile,
        recordName: group.recordName,
        recordLength: offset,
        minMeaningfulLength: Math.max(1, minMeaningfulLength),
        ddHints,
        fields,
        unsupportedFeatures,
        fingerprint,
      });
    }

    return layouts;
  }

  private parseInlineFdLayouts(sourceFile: string, content: string): CopybookLayout[] {
    const lines = preprocessCobolLines(content);
    const clauses = collectClauses(lines);
    const selectToDd = new Map<string, string>();
    const keyByFile = new Map<string, string>();
    const results: CopybookLayout[] = [];

    let currentFd: string | undefined;
    let capturing = false;
    let fdBlock: string[] = [];

    const flushFdBlock = () => {
      if (!currentFd || fdBlock.length === 0) return;
      const dd = selectToDd.get(currentFd) ?? currentFd;
      const parsed = this.parseCopybookContent(
        `${path.basename(sourceFile, path.extname(sourceFile)).toUpperCase()}:${currentFd}`,
        sourceFile,
        fdBlock.join('.\n') + '.',
        [dd],
      );
      const keyName = keyByFile.get(currentFd);
      if (keyName) {
        const items = fdBlock.map(parseDataItemClause).filter((item): item is ParsedItem => item !== null);
        const index = items.findIndex((item) => item.name === keyName);
        const key = items[index];
        if (key) {
          const end = items.findIndex((item, i) => i > index && item.level <= key.level);
          const keyFields = key.hasPic ? [key] : items.slice(index + 1, end === -1 ? undefined : end).filter((item) => item.hasPic);
          const names = keyFields.map((item) => item.name);
          for (const layout of parsed) {
            if (names.length && names.every((name) => layout.fields.some((field) => field.name === name && !field.isFiller))) {
              layout.recordKeyFields = names;
            }
          }
        }
      }
      results.push(...parsed);
      fdBlock = [];
    };

    for (const clause of clauses) {
      const selectMatch = clause.match(/\bSELECT\s+([A-Za-z0-9-]+)\s+ASSIGN\s+(?:TO\s+)?(?:[A-Z]+-)?([A-Za-z0-9-]+)/i);
      if (selectMatch) {
        const file = selectMatch[1].toUpperCase();
        selectToDd.set(file, selectMatch[2].toUpperCase());
        const keyMatch = clause.match(/\bRECORD\s+KEY\s+(?:IS\s+)?([A-Za-z0-9-]+)/i);
        if (keyMatch) keyByFile.set(file, keyMatch[1].toUpperCase());
        continue;
      }

      const fdMatch = clause.match(/^\s*FD\s+([A-Za-z0-9-]+)/i);
      if (fdMatch) {
        flushFdBlock();
        currentFd = fdMatch[1].toUpperCase();
        capturing = true;
        continue;
      }

      if (/\b(WORKING-STORAGE|LINKAGE|LOCAL-STORAGE|PROCEDURE)\s+(SECTION|DIVISION)\b/i.test(clause)) {
        flushFdBlock();
        capturing = false;
        currentFd = undefined;
        continue;
      }

      if (capturing && /^\s*\d{1,2}\s+/.test(clause)) {
        fdBlock.push(clause);
      }
    }
    flushFdBlock();

    return results;
  }
}
