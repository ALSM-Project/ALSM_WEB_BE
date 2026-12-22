import { createHash } from 'node:crypto';

export interface ParsedCobolDiagnostic {
  programId?: string;
  line?: number;
  column?: number;
  encounteredToken?: string;
  isLexicalError: boolean;
  isParseException: boolean;
  rawMessage: string;
}

export interface CobolRemediationContext {
  sourceHash: string;
  totalLines: number;
  excerptStartLine: number;
  excerptEndLine: number;
  excerpt: string;
  dataDeclarationsExcerpt?: string;
  relatedOccurrences?: Array<{ line: number; snippet: string }>;
  rootCauseGroup?: string;
  copybookReferences: string[];
  lineShiftDetected: boolean;
  ambiguousLocation: boolean;
  anchorReason: string;
}

export interface CobolPatchEdit {
  search: string;
  replace: string;
  explanation?: string;
  semanticImpact?: string;
}

export interface AppliedPatchSummary {
  appliedCount: number;
  requiresReview: boolean;
  semanticWarnings: string[];
  changedLinesEstimate: number;
  fixedSource: string;
  appliedEdits: Array<{
    search: string;
    replace: string;
    explanation?: string;
    semanticImpact?: string;
  }>;
}

const SEMANTIC_SENSITIVE_PATTERN =
  /TEST-NUMVAL-C|NUMVAL-C|IS\s+NUMERIC|COMP-3|COMPUTE\b|EXEC\s+CICS|REDEFINES\b|SIGN\s+IS/i;

export function computeSourceHash(sourceContent: string): string {
  return createHash('sha256').update(sourceContent, 'utf8').digest('hex');
}

export function parseConversionDiagnostic(errorMessage?: string): ParsedCobolDiagnostic {
  const raw = errorMessage ?? '';
  const lineMatch = raw.match(/\bat line\s+(\d+)\b/i);
  const colMatch = raw.match(/\bcolumn\s+(\d+)\b/i);
  const tokenMatch =
    raw.match(/Encountered\s+"\s*"([^"]+)"(?:\s+"([^"]+)")?/i) ??
    raw.match(/Encountered\s+"([^"]+)"(?:\s+"([^"]+)")?/i) ??
    raw.match(/Encountered:\s*"([^"]+)"/i);
  const programMatch = raw.match(/COBOL translation failed:\s*([A-Z0-9_-]+):/i);

  const encounteredToken =
    (tokenMatch?.[2] || tokenMatch?.[1] || '').replace(/["\s]/g, '').trim() || undefined;

  return {
    programId: programMatch?.[1],
    line: lineMatch ? Number(lineMatch[1]) : undefined,
    column: colMatch ? Number(colMatch[1]) : undefined,
    encounteredToken,
    isLexicalError: /TokenMgrError|Lexical error/i.test(raw),
    isParseException: /ParseException/i.test(raw),
    rawMessage: raw,
  };
}

/**
 * Selects a compact, dependency-aware COBOL context window (~120-200 lines) rather than
 * sending up to 1200+ lines. Handles line-number shifts caused by CicsNormalizer or COPY expansion.
 */
export function buildCobolRemediationContext(
  sourceContent: string,
  diagnostic: ParsedCobolDiagnostic,
): CobolRemediationContext {
  const lines = sourceContent.split(/\r?\n/);
  const sourceHash = computeSourceHash(sourceContent);
  const totalLines = lines.length;

  const copybookReferences = Array.from(
    new Set(
      lines
        .map((l) => l.match(/^\s{0,6}\s+COPY\s+([A-Z0-9_-]+)/i)?.[1]?.toUpperCase())
        .filter((v): v is string => Boolean(v)),
    ),
  ).slice(0, 30);

  if (totalLines <= 220) {
    return {
      sourceHash,
      totalLines,
      excerptStartLine: 1,
      excerptEndLine: totalLines,
      excerpt: sourceContent,
      copybookReferences,
      lineShiftDetected: false,
      ambiguousLocation: false,
      anchorReason: 'compact-file',
    };
  }

  const procDivIdx = lines.findIndex((l) => /^\s{0,6}\s*PROCEDURE\s+DIVISION\b/i.test(l));
  const token = diagnostic.encounteredToken?.replace(/[^A-Z0-9_-]/gi, '') || '';

  let anchorIdx: number | undefined;
  let lineShiftDetected = false;
  let ambiguousLocation = false;
  let anchorReason = 'diagnostic-line';

  if (diagnostic.line && diagnostic.line >= 1 && diagnostic.line <= totalLines) {
    const candidateIdx = diagnostic.line - 1;
    const windowSlice = lines.slice(Math.max(0, candidateIdx - 5), Math.min(totalLines, candidateIdx + 6));
    const tokenMatchesNearLine =
      !token || windowSlice.some((l) => l.toUpperCase().includes(token.toUpperCase()));
    const lineInProcedure = procDivIdx < 0 || candidateIdx >= procDivIdx;

    if (tokenMatchesNearLine && lineInProcedure) {
      anchorIdx = candidateIdx;
    } else {
      lineShiftDetected = true;
    }
  }

  if (anchorIdx === undefined && token && procDivIdx >= 0) {
    const searchStart = procDivIdx;
    const tokenUpper = token.toUpperCase();
    const matchingIndices: number[] = [];
    for (let i = searchStart; i < totalLines; i += 1) {
      if (!/^\s{6}\*/.test(lines[i]) && lines[i].toUpperCase().includes(tokenUpper)) {
        matchingIndices.push(i);
      }
    }
    if (matchingIndices.length === 1) {
      anchorIdx = matchingIndices[0];
      anchorReason = `token-search-in-procedure:${tokenUpper}`;
    } else if (matchingIndices.length > 1) {
      ambiguousLocation = true;
      // Pick the match closest to diagnostic.line if within PROCEDURE DIVISION, otherwise first match
      const target = diagnostic.line ? diagnostic.line - 1 : searchStart;
      anchorIdx = matchingIndices.reduce((best, cur) =>
        Math.abs(cur - target) < Math.abs(best - target) ? cur : best,
      );
      anchorReason = `ambiguous-token-in-procedure:${tokenUpper}(${matchingIndices.length})`;
    }
  }

  if (anchorIdx === undefined) {
    anchorIdx = procDivIdx >= 0 ? Math.min(totalLines - 1, procDivIdx + 40) : 0;
    anchorReason = procDivIdx >= 0 ? 'procedure-division-head' : 'file-head';
  }

  const startIdx = Math.max(0, anchorIdx - 60);
  const endIdx = Math.min(totalLines, anchorIdx + 61);
  const excerptLines = lines.slice(startIdx, endIdx);

  // Extract relevant DATA DIVISION declarations for identifiers referenced in the excerpt
  const dataEndIdx = procDivIdx >= 0 ? procDivIdx : Math.floor(totalLines * 0.5);
  const identifiers = new Set(
    excerptLines
      .join(' ')
      .match(/\b[A-Z][A-Z0-9-]{2,}\b/g)
      ?.map((id) => id.toUpperCase()) ?? [],
  );
  const declLines: string[] = [];
  for (let i = 0; i < dataEndIdx && declLines.length < 40; i += 1) {
    const line = lines[i];
    if (/^\s{6}\*/.test(line)) continue;
    const match = line.match(/^\s{0,6}\s*(?:01|05|10|15|20|77|88)\s+([A-Z0-9-]+)\b/i);
    if (match && identifiers.has(match[1].toUpperCase())) {
      declLines.push(`${i + 1}: ${line}`);
    }
  }

  const relatedOccurrences: Array<{ line: number; snippet: string }> = [];
  let rootCauseGroup: string | undefined;
  const searchStartIdx = procDivIdx >= 0 ? procDivIdx : 0;

  // Group repeated root-cause constructs across PROCEDURE DIVISION so AI fixes all occurrences in 1 call
  const patternGroups: Array<{ group: string; regex: RegExp }> = [
    { group: 'IBM_INTRINSIC_NUMVAL_C', regex: /\bFUNCTION\s+(?:TEST-)?NUMVAL-C\b/i },
    { group: 'INTRINSIC_CURRENT_DATE_SUBSTR', regex: /\bFUNCTION\s+CURRENT-DATE\s*\(/i },
    { group: 'MAINFRAME_SET_ADDRESS', regex: /\bSET\s+ADDRESS\s+OF\b/i },
    { group: 'EVALUATE_WHEN_PARENS', regex: /^\s*WHEN\s+\([^()]+\)\s*$/i },
  ];

  for (const { group, regex } of patternGroups) {
    const matched = excerptLines.some((l) => !/^\s{6}\*/.test(l) && regex.test(l));
    if (matched) {
      rootCauseGroup = group;
      for (let i = searchStartIdx; i < totalLines && relatedOccurrences.length < 8; i += 1) {
        if (/^\s{6}\*/.test(lines[i])) continue;
        if (regex.test(lines[i])) {
          const s = Math.max(0, i - 2);
          const e = Math.min(totalLines, i + 4);
          relatedOccurrences.push({
            line: i + 1,
            snippet: lines.slice(s, e).join('\n'),
          });
        }
      }
      break;
    }
  }

  return {
    sourceHash,
    totalLines,
    excerptStartLine: startIdx + 1,
    excerptEndLine: endIdx,
    excerpt: excerptLines.join('\n'),
    ...(declLines.length > 0 ? { dataDeclarationsExcerpt: declLines.join('\n') } : {}),
    ...(relatedOccurrences.length > 1 ? { relatedOccurrences, rootCauseGroup } : {}),
    copybookReferences,
    lineShiftDetected,
    ambiguousLocation,
    anchorReason,
  };
}

function isFixedFormatCobol(lines: string[]): boolean {
  const sample = lines.filter((l) => l.trim().length > 0).slice(0, 40);
  if (sample.length === 0) return false;
  const fixedCount = sample.filter(
    (l) => /^(\s{6}|\d{6})[\s*\-/Dd]/.test(l) && !/^\s*>>SOURCE\s+FORMAT\s+FREE/i.test(l),
  ).length;
  return fixedCount / sample.length >= 0.7;
}

/**
 * Applies safe, deterministic ANSI-85 / parser compatibility normalizations before
 * incurring LLM latency or cost. Never alters business logic or financial semantics.
 */
export function tryDeterministicCobolFix(
  sourceContent: string,
  fileName: string,
  diagnostic: ParsedCobolDiagnostic,
): AppliedPatchSummary | null {
  if (/\.(bms|dspf|txt)$/i.test(fileName)) {
    return null;
  }

  const eol = sourceContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = sourceContent.replace(/\r\n/g, '\n').split('\n');
  const edits: CobolPatchEdit[] = [];

  // Rule 1: Unwrap redundant outer parentheses in EVALUATE WHEN (...) conditions
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s{6}\*/.test(line)) continue;
    const whenMatch = line.match(/^(\s{7,}WHEN\s+)\(([^()]+)\)\s*$/i);
    if (whenMatch) {
      edits.push({
        search: line,
        replace: `${whenMatch[1]}${whenMatch[2]}`,
        explanation: 'Unwrapped redundant outer parentheses in EVALUATE WHEN clause for ANSI-85 parser compatibility.',
      });
    }
  }

  // Rule 2: Strip non-code identification area beyond column 72 ONLY in fixed-format COBOL
  if (
    isFixedFormatCobol(lines) &&
    diagnostic.isLexicalError &&
    /unterminated|column\s+72|lexical/i.test(diagnostic.rawMessage)
  ) {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 72 && !/^\s{6}\*/.test(line)) {
        const prefix = line.slice(0, 72);
        const suffix = line.slice(72);
        if (/^[0-9\s]+$/.test(suffix)) {
          edits.push({
            search: line,
            replace: prefix.trimEnd(),
            explanation: 'Trimmed sequence/identification area characters past fixed-format column 72.',
          });
        }
      }
    }
  }

  // Rule 3: Fix missing `TO` in `ADD <number|id> <identifier>[.]` (e.g. `ADD 1 WS-COUNT.`)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s{6}\*/.test(line)) continue;
    const addMatch = line.match(/^(\s{7,}ADD\s+)([+-]?\d+(?:\.\d+)?)\s+([A-Z][A-Z0-9-]*)(\s*\.?\s*)$/i);
    if (addMatch && !/^(TO|GIVING)$/i.test(addMatch[3])) {
      edits.push({
        search: line,
        replace: `${addMatch[1]}${addMatch[2]} TO ${addMatch[3]}${addMatch[4]}`,
        explanation: `Inserted missing TO keyword in ADD ${addMatch[2]} TO ${addMatch[3]}.`,
      });
    }
  }

  // Rule 4: Fix missing `TO` in `MOVE <literal|id> <identifier>[.]` near diagnostic line
  if (diagnostic.line) {
    const startIdx = Math.max(0, diagnostic.line - 6);
    const endIdx = Math.min(lines.length - 1, diagnostic.line + 5);
    for (let i = startIdx; i <= endIdx; i += 1) {
      const line = lines[i];
      if (/^\s{6}\*/.test(line)) continue;
      const moveMatch = line.match(
        /^(\s{7,}MOVE\s+)('[^']*'|"[^"]*"|[+-]?\d+(?:\.\d+)?|[A-Z][A-Z0-9-]*)\s+([A-Z][A-Z0-9-]*)(\s*\.?\s*)$/i,
      );
      if (moveMatch && !/^(TO|CORR|CORRESPONDING)$/i.test(moveMatch[3])) {
        edits.push({
          search: line,
          replace: `${moveMatch[1]}${moveMatch[2]} TO ${moveMatch[3]}${moveMatch[4]}`,
          explanation: `Inserted missing TO keyword in MOVE ${moveMatch[2]} TO ${moveMatch[3]}.`,
        });
      }
      const subMatch = line.match(
        /^(\s{7,}SUBTRACT\s+)([+-]?\d+(?:\.\d+)?)\s+([A-Z][A-Z0-9-]*)(\s*\.?\s*)$/i,
      );
      if (subMatch && !/^(FROM|GIVING)$/i.test(subMatch[3])) {
        edits.push({
          search: line,
          replace: `${subMatch[1]}${subMatch[2]} FROM ${subMatch[3]}${subMatch[4]}`,
          explanation: `Inserted missing FROM keyword in SUBTRACT ${subMatch[2]} FROM ${subMatch[3]}.`,
        });
      }
    }
  }

  if (edits.length === 0) {
    return null;
  }

  const hash = computeSourceHash(sourceContent);
  const applied = validateAndApplyCobolPatches(sourceContent, hash, edits);
  if (!applied.appliedCount) return null;
  return {
    ...applied,
    fixedSource: eol === '\r\n' ? applied.fixedSource.replace(/\r?\n/g, '\r\n') : applied.fixedSource,
  };
}

/**
 * Validates structured patches against sourceHash, overlap, and scope limits,
 * then applies them to an in-memory copy without mutating the file on disk.
 */
export function validateAndApplyCobolPatches(
  sourceContent: string,
  expectedHash: string,
  edits: CobolPatchEdit[],
): AppliedPatchSummary {
  const actualHash = computeSourceHash(sourceContent);
  if (actualHash !== expectedHash) {
    throw new Error('SOURCE_VERSION_CONFLICT: Source file changed while remediation was running');
  }

  const eol = sourceContent.includes('\r\n') ? '\r\n' : '\n';
  let updated = sourceContent.replace(/\r\n/g, '\n');
  const totalLines = updated.split('\n').length;

  const appliedRanges: Array<{ start: number; end: number }> = [];
  const appliedEdits: AppliedPatchSummary['appliedEdits'] = [];
  const semanticWarnings: string[] = [];
  let changedLinesEstimate = 0;

  for (const item of edits) {
    if (!item || typeof item.search !== 'string' || typeof item.replace !== 'string') continue;
    const normSearch = item.search.replace(/\r\n/g, '\n');
    const normReplace = item.replace.replace(/\r\n/g, '\n');
    if (!normSearch.trim()) continue;
    if (normSearch === normReplace) continue;

    let matchStart = updated.indexOf(normSearch);
    let matchEnd = matchStart >= 0 ? matchStart + normSearch.length : -1;
    let resolvedSearch = normSearch;

    if (matchStart < 0) {
      // Fallback: line-trimmed match for minor whitespace differences
      const searchLines = normSearch.split('\n').map((l) => l.trimEnd());
      const fileLines = updated.split('\n');
      for (let idx = 0; idx <= fileLines.length - searchLines.length; idx += 1) {
        const slice = fileLines.slice(idx, idx + searchLines.length);
        if (slice.every((l, j) => l.trim() === searchLines[j].trim())) {
          resolvedSearch = slice.join('\n');
          matchStart = updated.indexOf(resolvedSearch);
          matchEnd = matchStart + resolvedSearch.length;
          break;
        }
      }
    }

    if (matchStart < 0 || matchEnd < 0) continue;

    // Prevent overlapping edits
    const overlaps = appliedRanges.some((r) => !(matchEnd <= r.start || matchStart >= r.end));
    if (overlaps) continue;

    const searchLineCount = resolvedSearch.split('\n').length;
    const replaceLineCount = normReplace.split('\n').length;
    changedLinesEstimate += Math.max(searchLineCount, replaceLineCount);

    // Prevent full-file rewrites on multi-hundred-line files
    const maxAllowedChangedLines = Math.max(120, Math.floor(totalLines * 0.35));
    if (totalLines > 200 && changedLinesEstimate > maxAllowedChangedLines) {
      throw new Error(
        `AI_PATCH_SCOPE_EXCEEDED: Patch modifies ${changedLinesEstimate} lines (limit ${maxAllowedChangedLines})`,
      );
    }

    if (
      SEMANTIC_SENSITIVE_PATTERN.test(resolvedSearch) ||
      SEMANTIC_SENSITIVE_PATTERN.test(normReplace) ||
      (item.semanticImpact && item.semanticImpact.trim().length > 0)
    ) {
      semanticWarnings.push(
        item.semanticImpact?.trim() ||
          'Patch modifies numeric, currency, COMPUTE, REDEFINES, or EXEC CICS logic — verify business equivalence.',
      );
    }

    updated = updated.slice(0, matchStart) + normReplace + updated.slice(matchEnd);
    appliedRanges.push({ start: matchStart, end: matchStart + normReplace.length });
    appliedEdits.push({
      search: resolvedSearch,
      replace: normReplace,
      ...(item.explanation ? { explanation: item.explanation } : {}),
      ...(item.semanticImpact ? { semanticImpact: item.semanticImpact } : {}),
    });
  }

  return {
    appliedCount: appliedEdits.length,
    requiresReview: semanticWarnings.length > 0,
    semanticWarnings: Array.from(new Set(semanticWarnings)),
    changedLinesEstimate,
    fixedSource: eol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated,
    appliedEdits,
  };
}
