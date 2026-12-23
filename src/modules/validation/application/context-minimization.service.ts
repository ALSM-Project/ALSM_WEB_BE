import { Injectable } from '@nestjs/common';

export interface MinimizableFile {
  path: string;
  content: string;
}

export interface MinimizedCodeFile {
  path: string;
  /** Focused snippet lines prefixed with original 1-based line numbers: `<lineNo> | <text>`. */
  numberedSnippet: string;
  /** Raw snippet text without line numbers (for metrics). */
  rawSnippet: string;
  lineCount: number;
  analyzedLineCount: number;
  analyzedRangesCount: number;
  skippedRangesCount: number;
  coverageRatio: number;
  originalCharCount: number;
  minimizedCharCount: number;
  wasMinimized: boolean;
  /** Lines that carry meaning: the file's lines minus omitted generated boilerplate. Coverage is measured on these. */
  relevantLineCount?: number;
  /** Generated boilerplate lines left out on purpose (setter overloads); their line numbers are skipped. */
  omittedBoilerplateLineCount?: number;
}

export interface ContextMinimizationOptions {
  focusPath?: string;
  focusLineStart?: number;
  focusLineEnd?: number;
  focusSymbols?: string[];
  maxSnippetCharsPerFile?: number;
  fullFileThresholdLines?: number;
  /**
   * For a generated Java model: leave out the repeated `public void setX(...) {...}` overloads and blank
   * lines. The fields, their PIC formats, offsets, initial values and getters (the facts that matter for a
   * COBOL comparison) stay, with their original line numbers.
   */
  omitJavaBoilerplate?: boolean;
}

/**
 * Second, stricter pass for a very large generated Model: also leave out getter bodies (`return x.toInt();`) and
 * lone closing braces. The declarations, PIC formats and getter signatures (which show each field's Java type)
 * are what a COBOL comparison needs.
 */
export function javaGetterBodyIndices(lines: string[], already: Set<number>): Set<number> {
  const omitted = new Set(already);
  lines.forEach((line, i) => {
    if (omitted.has(i)) return;
    if (/^\s*return\b.*;\s*$/.test(line) || /^\s*}\s*$/.test(line)) omitted.add(i);
  });
  return omitted;
}

/** Indexes of generated setter-overload blocks and blank lines in a Java file. */
export function javaBoilerplateIndices(lines: string[]): Set<number> {
  const omitted = new Set<number>();
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') {
      omitted.add(i);
      continue;
    }
    // Setter overloads and the getXxxRaw() accessors (the stored text of a numeric item) are generated
    // for every field and say nothing the field declaration and its getter do not.
    const header = /^(\s*)public (?:void set\w+\(|String get\w+Raw\(\))/.exec(lines[i]);
    if (!header) continue;
    const indent = header[1];
    for (let j = i; j < lines.length; j += 1) {
      omitted.add(j);
      if (lines[j] === `${indent}}`) {
        i = j;
        break;
      }
    }
  }
  return omitted;
}

const DEFAULT_THRESHOLD_LINES = 60;
const DEFAULT_MAX_SNIPPET_CHARS = 16_000;

@Injectable()
export class ContextMinimizationService {
  minimizeFile(
    file: MinimizableFile,
    options?: ContextMinimizationOptions,
  ): MinimizedCodeFile {
    const normalized = file.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    const lineCount = lines.length;
    const threshold = options?.fullFileThresholdLines ?? DEFAULT_THRESHOLD_LINES;
    const maxChars = options?.maxSnippetCharsPerFile ?? DEFAULT_MAX_SNIPPET_CHARS;

    let omitted = options?.omitJavaBoilerplate ? javaBoilerplateIndices(lines) : new Set<number>();
    if (omitted.size > 0) {
      let kept = 0;
      for (let i = 0; i < lineCount; i += 1) if (!omitted.has(i)) kept += lines[i].length + 1;
      if (kept > maxChars) omitted = javaGetterBodyIndices(lines, omitted);
    }
    const relevantLineCount = lineCount - omitted.size;

    const isFocusedFile =
      !options?.focusPath ||
      file.path === options.focusPath ||
      file.path.endsWith(`/${options.focusPath}`);

    if (omitted.size === 0 && lineCount <= threshold && normalized.length <= maxChars) {
      const numbered = lines.map((line, i) => `${i + 1} | ${line}`).join('\n');
      return {
        path: file.path,
        numberedSnippet: numbered,
        rawSnippet: normalized,
        lineCount,
        analyzedLineCount: lineCount,
        analyzedRangesCount: lineCount > 0 ? 1 : 0,
        skippedRangesCount: 0,
        coverageRatio: 1,
        originalCharCount: normalized.length,
        minimizedCharCount: normalized.length,
        wasMinimized: false,
      };
    }

    const selectedIndices = new Set<number>();
    if (omitted.size > 0) {
      // Every meaningful line goes in, in file order; the character budget below cuts only what still does not fit.
      for (let i = 0; i < lineCount; i += 1) if (!omitted.has(i)) selectedIndices.add(i);
    }
    const lowerSymbols = (options?.focusSymbols ?? [])
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 2);

    // 1. Always preserve structural headers (first 15 lines) without full file body.
    for (let i = 0; i < Math.min(15, lineCount); i++) {
      if (!omitted.has(i)) selectedIndices.add(i);
    }

    // 2. Include targeted finding line range (+/- 15 lines) when this is the focused file.
    if (isFocusedFile && options?.focusLineStart) {
      const start = Math.max(0, options.focusLineStart - 16);
      const end = Math.min(lineCount - 1, (options.focusLineEnd ?? options.focusLineStart) + 14);
      for (let i = start; i <= end; i++) {
        selectedIndices.add(i);
      }
    }

    // 3. Match symbols across declarations, paragraphs, Java methods, BMS fields, or JSX handlers.
    if (lowerSymbols.length > 0) {
      lines.forEach((line, idx) => {
        const lower = line.toLowerCase();
        if (lowerSymbols.some((sym) => lower.includes(sym))) {
          const from = Math.max(0, idx - 6);
          const to = Math.min(lineCount - 1, idx + 12);
          for (let j = from; j <= to; j++) selectedIndices.add(j);
        }
      });
    }

    // 4. Fallback for large validation files without a specific line target: key declarations & division headers.
    if (selectedIndices.size <= 20 && omitted.size === 0) {
      const structuralPattern =
        /\b(IDENTIFICATION DIVISION|DATA DIVISION|PROCEDURE DIVISION|DFHMSD|DFHMDI|DFHMDF|EXEC SQL|PERFORM |EVALUATE |COMPUTE |public class |@Entity|@Service|export function |export const |interface |return \()\b|<(?:div|form|span|input|button|label|GridItem|select|textarea)\b|onKeyDown|onClick/i;
      lines.forEach((line, idx) => {
        if (structuralPattern.test(line)) {
          const from = Math.max(0, idx - 2);
          const to = Math.min(lineCount - 1, idx + 8);
          for (let j = from; j <= to; j++) selectedIndices.add(j);
        }
      });
    }

    const sorted = [...selectedIndices].filter((i) => !omitted.has(i)).sort((a, b) => a - b);
    const outNumbered: string[] = [];
    const outRaw: string[] = [];
    let currentChars = 0;

    const includedIndices: number[] = [];
    for (const idx of sorted) {
      const numberedLine = `${idx + 1} | ${lines[idx]}`;
      if (currentChars + lines[idx].length + 1 > maxChars) {
        break;
      }
      includedIndices.push(idx);
      outNumbered.push(numberedLine);
      outRaw.push(lines[idx]);
      currentChars += lines[idx].length + 1;
    }

    let analyzedRangesCount = 0;
    let skippedRangesCount = 0;
    // A gap made only of omitted boilerplate does not break a range: nothing meaningful is missing there.
    const onlyOmitted = (from: number, to: number): boolean => {
      for (let k = from; k <= to; k += 1) if (!omitted.has(k)) return false;
      return true;
    };
    let prevIdx = -2;
    for (const idx of includedIndices) {
      if (idx !== prevIdx + 1 && !(prevIdx >= 0 && onlyOmitted(prevIdx + 1, idx - 1))) {
        analyzedRangesCount += 1;
        if (prevIdx >= 0 || idx > 0) skippedRangesCount += 1;
      }
      prevIdx = idx;
    }
    if (
      includedIndices.length > 0 &&
      includedIndices[includedIndices.length - 1] < lineCount - 1 &&
      !onlyOmitted(includedIndices[includedIndices.length - 1] + 1, lineCount - 1)
    ) {
      skippedRangesCount += 1;
    }

    const rawSnippet = outRaw.join('\n');
    const coverageRatio =
      relevantLineCount > 0 ? Number((includedIndices.length / relevantLineCount).toFixed(4)) : 1;
    return {
      path: file.path,
      numberedSnippet: outNumbered.join('\n'),
      rawSnippet,
      lineCount,
      analyzedLineCount: includedIndices.length,
      analyzedRangesCount,
      skippedRangesCount,
      coverageRatio,
      originalCharCount: normalized.length,
      minimizedCharCount: rawSnippet.length,
      wasMinimized: includedIndices.length < relevantLineCount,
      relevantLineCount,
      omittedBoilerplateLineCount: omitted.size,
    };
  }

  selectMinimalFiles<T extends MinimizableFile>(
    files: T[],
    focusPath?: string,
    maxFiles = 12,
  ): T[] {
    if (!focusPath) return files.slice(0, maxFiles);
    const matching = files.filter(
      (f) => f.path === focusPath || f.path.endsWith(`/${focusPath}`),
    );
    if (matching.length > 0) return matching.slice(0, maxFiles);
    return files.slice(0, maxFiles);
  }
}
