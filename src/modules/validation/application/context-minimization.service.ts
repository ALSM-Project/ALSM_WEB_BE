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
  originalCharCount: number;
  minimizedCharCount: number;
  wasMinimized: boolean;
}

export interface ContextMinimizationOptions {
  focusPath?: string;
  focusLineStart?: number;
  focusLineEnd?: number;
  focusSymbols?: string[];
  maxSnippetCharsPerFile?: number;
  fullFileThresholdLines?: number;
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

    const isFocusedFile =
      !options?.focusPath ||
      file.path === options.focusPath ||
      file.path.endsWith(`/${options.focusPath}`);

    if (lineCount <= threshold && normalized.length <= maxChars) {
      const numbered = lines.map((line, i) => `${i + 1} | ${line}`).join('\n');
      return {
        path: file.path,
        numberedSnippet: numbered,
        rawSnippet: normalized,
        lineCount,
        originalCharCount: normalized.length,
        minimizedCharCount: normalized.length,
        wasMinimized: false,
      };
    }

    const selectedIndices = new Set<number>();
    const lowerSymbols = (options?.focusSymbols ?? [])
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 2);

    // 1. Always preserve structural headers (first 15 lines) without full file body.
    for (let i = 0; i < Math.min(15, lineCount); i++) {
      selectedIndices.add(i);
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
    if (selectedIndices.size <= 20) {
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

    const sorted = [...selectedIndices].sort((a, b) => a - b);
    const outNumbered: string[] = [];
    const outRaw: string[] = [];
    let currentChars = 0;

    for (const idx of sorted) {
      const numberedLine = `${idx + 1} | ${lines[idx]}`;
      if (currentChars + lines[idx].length + 1 > maxChars) {
        break;
      }
      outNumbered.push(numberedLine);
      outRaw.push(lines[idx]);
      currentChars += lines[idx].length + 1;
    }

    const rawSnippet = outRaw.join('\n');
    return {
      path: file.path,
      numberedSnippet: outNumbered.join('\n'),
      rawSnippet,
      lineCount,
      originalCharCount: normalized.length,
      minimizedCharCount: rawSnippet.length,
      wasMinimized: sorted.length < lineCount || rawSnippet.length < normalized.length,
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
