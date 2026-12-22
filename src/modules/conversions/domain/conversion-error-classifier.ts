import { CopybookDependencyBlockedError } from './copybook-dependency-blocked.error';

export type ClassifiedConversionErrorCode =
  | 'COPYBOOK_DEPENDENCY_BLOCKED'
  | 'COBOL_SYNTAX_ERROR'
  | 'COBOL_TRANSLATION_FAILED'
  | 'CONVERSION_TIMEOUT'
  | 'CONVERSION_ENGINE_UNAVAILABLE';

export interface ClassifiedConversionError {
  code: ClassifiedConversionErrorCode;
  remediableByAi: boolean;
  retryable: boolean;
}

const SYNTAX_ERROR_PATTERN =
  /ParseException|TokenMgrError|Lexical error|Encountered\s+"|syntax error/i;

const TRANSLATION_FAILURE_PATTERN =
  /COBOL translation failed|No program could be converted|No Java files were generated|COBOL program did not resolve uniquely/i;

const COPYBOOK_ERROR_PATTERN =
  /Blocked by unresolved copybook|copybook\s+.*not\s+found|missing copybook/i;

const TIMEOUT_PATTERN = /timed out|timeout/i;

/**
 * Classifies conversion engine failures into accurate domain error codes instead of
 * collapsing COBOL parser/syntax errors into CONVERSION_ENGINE_UNAVAILABLE.
 */
export function classifyConversionError(error: unknown): ClassifiedConversionError {
  if (error instanceof CopybookDependencyBlockedError) {
    return {
      code: 'COPYBOOK_DEPENDENCY_BLOCKED',
      remediableByAi: false,
      retryable: false,
    };
  }

  const message = error instanceof Error ? error.message : String(error ?? '');

  if (COPYBOOK_ERROR_PATTERN.test(message)) {
    return {
      code: 'COPYBOOK_DEPENDENCY_BLOCKED',
      remediableByAi: false,
      retryable: false,
    };
  }

  if (SYNTAX_ERROR_PATTERN.test(message)) {
    return {
      code: 'COBOL_SYNTAX_ERROR',
      remediableByAi: true,
      retryable: false,
    };
  }

  if (TRANSLATION_FAILURE_PATTERN.test(message)) {
    return {
      code: 'COBOL_TRANSLATION_FAILED',
      remediableByAi: true,
      retryable: false,
    };
  }

  if (TIMEOUT_PATTERN.test(message)) {
    return {
      code: 'CONVERSION_TIMEOUT',
      remediableByAi: false,
      retryable: true,
    };
  }

  return {
    code: 'CONVERSION_ENGINE_UNAVAILABLE',
    remediableByAi: false,
    retryable: true,
  };
}

/**
 * Determines whether a failed conversion job is eligible for AI Remediation.
 * Blocks infrastructure/engine-offline/timeout failures from triggering AI Fix.
 */
export function isErrorRemediableByAi(errorCode?: string, errorMessage?: string): boolean {
  const code = (errorCode ?? '').toUpperCase();
  if (code === 'COBOL_SYNTAX_ERROR' || code === 'COBOL_TRANSLATION_FAILED') {
    return true;
  }
  if (code === 'CONVERSION_TIMEOUT' || code === 'COPYBOOK_DEPENDENCY_BLOCKED') {
    return false;
  }
  if (code === 'CONVERSION_ENGINE_UNAVAILABLE') {
    const msg = errorMessage ?? '';
    return SYNTAX_ERROR_PATTERN.test(msg) || TRANSLATION_FAILURE_PATTERN.test(msg);
  }
  if (!code && errorMessage) {
    return SYNTAX_ERROR_PATTERN.test(errorMessage) || TRANSLATION_FAILURE_PATTERN.test(errorMessage);
  }
  return false;
}
