import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import {
  classifyConversionError,
  isErrorRemediableByAi,
} from '../src/modules/conversions/domain/conversion-error-classifier';
import { CopybookDependencyBlockedError } from '../src/modules/conversions/domain/copybook-dependency-blocked.error';
import {
  buildCobolRemediationContext,
  computeSourceHash,
  parseConversionDiagnostic,
  tryDeterministicCobolFix,
  validateAndApplyCobolPatches,
} from '../src/modules/conversions/application/cobol-remediation-helpers';
import { OpenAiResponsesClient } from '../src/modules/validation/infrastructure/openai-responses.client';

describe('AI Remediation Hardening Suite', () => {
  describe('Conversion Error Classification', () => {
    it('classifies ParseException and TokenMgrError as COBOL_SYNTAX_ERROR (remediableByAi=true)', () => {
      const parseErr = new Error(
        'COBOL translation failed: COACTUPC: com.res.cobol.parser.ParseException: Encountered " "set" "SET "" at line 326, column 12.',
      );
      expect(classifyConversionError(parseErr)).toEqual({
        code: 'COBOL_SYNTAX_ERROR',
        remediableByAi: true,
        retryable: false,
      });

      const lexErr = new Error(
        'COBOL translation failed: COACTUPC: TokenMgrError: Lexical error at line 1103, column 29.',
      );
      expect(classifyConversionError(lexErr)).toEqual({
        code: 'COBOL_SYNTAX_ERROR',
        remediableByAi: true,
        retryable: false,
      });
    });

    it('classifies timeout, copybook blocker, and offline engine accurately (remediableByAi=false)', () => {
      expect(classifyConversionError(new Error('tool2java timed out after 120000ms'))).toEqual({
        code: 'CONVERSION_TIMEOUT',
        remediableByAi: false,
        retryable: true,
      });
      expect(
        classifyConversionError(new CopybookDependencyBlockedError('Blocked by unresolved copybook')),
      ).toEqual({
        code: 'COPYBOOK_DEPENDENCY_BLOCKED',
        remediableByAi: false,
        retryable: false,
      });
      expect(
        classifyConversionError(new Error('TOOL2JAVA_JAR_PATH is not configured')),
      ).toEqual({
        code: 'CONVERSION_ENGINE_UNAVAILABLE',
        remediableByAi: false,
        retryable: true,
      });

      expect(isErrorRemediableByAi('COBOL_SYNTAX_ERROR', 'ParseException')).toBe(true);
      expect(isErrorRemediableByAi('CONVERSION_TIMEOUT', 'timed out')).toBe(false);
      expect(isErrorRemediableByAi('CONVERSION_ENGINE_UNAVAILABLE', 'JAR missing')).toBe(false);
      expect(
        isErrorRemediableByAi(
          'CONVERSION_ENGINE_UNAVAILABLE',
          'COBOL translation failed: ParseException at line 326',
        ),
      ).toBe(true);
    });
  });

  describe('COBOL Context Builder & Line-Shift Handling', () => {
    it('builds a compact context window on real COACTUPC.cbl when available and detects line shifts', () => {
      const samplePath = path.resolve(
        __dirname,
        '../storage/sources/6b28d6a3aecd9c4e0d162293/23db7e34-cac7-4b6f-be0a-698ea93fa638/COACTUPC.cbl',
      );
      if (!fs.existsSync(samplePath)) {
        return;
      }
      const source = fs.readFileSync(samplePath, 'utf8');
      const diagnostic = parseConversionDiagnostic(
        'COBOL translation failed: COACTUPC: com.res.cobol.parser.ParseException: Encountered " "set" "SET "" at line 326, column 12.',
      );
      const ctx = buildCobolRemediationContext(source, diagnostic);

      expect(ctx.totalLines).toBeGreaterThan(4000);
      expect(ctx.lineShiftDetected).toBe(true);
      expect(ctx.ambiguousLocation).toBe(true);
      expect(ctx.anchorReason).toMatch(/^ambiguous-token-in-procedure:SET\(\d+\)$/);
      expect(ctx.excerpt.split(/\r?\n/).length).toBeLessThanOrEqual(125);
      expect(ctx.excerptStartLine).toBeGreaterThan(700);
    });
  });

  describe('Deterministic Rules & Patch Validation', () => {
    it('fixes redundant EVALUATE WHEN parentheses deterministically without LLM', () => {
      const cobol = [
        '       IDENTIFICATION DIVISION.',
        '       PROGRAM-ID. TESTPGM.',
        '       PROCEDURE DIVISION.',
        '           EVALUATE TRUE',
        '               WHEN (WS-FLAG = 1 AND WS-OK = 1)',
        '                   CONTINUE',
        '           END-EVALUATE.',
      ].join('\n');
      const diag = parseConversionDiagnostic('ParseException at line 5');
      const res = tryDeterministicCobolFix(cobol, 'TESTPGM.cbl', diag);
      expect(res).not.toBeNull();
      expect(res!.appliedCount).toBe(1);
      expect(res!.fixedSource).toContain('WHEN WS-FLAG = 1 AND WS-OK = 1');
    });

    it('detects source version conflicts, rejects full-file rewrites, and flags financial semantic impact', () => {
      const lines = Array.from({ length: 300 }, (_, i) => `       MOVE ${i} TO WS-X.`);
      const cobol = lines.join('\n');
      const hash = computeSourceHash(cobol);

      expect(() =>
        validateAndApplyCobolPatches(cobol, 'wrong-hash', [{ search: 'MOVE 1', replace: 'MOVE 2' }]),
      ).toThrow(/SOURCE_VERSION_CONFLICT/);

      const bigSearch = lines.slice(0, 150).join('\n');
      const bigReplace = lines.slice(0, 150).map((l) => `${l} `).join('\n');
      expect(() =>
        validateAndApplyCobolPatches(cobol, hash, [{ search: bigSearch, replace: bigReplace }]),
      ).toThrow(/AI_PATCH_SCOPE_EXCEEDED/);

      const financialCobol = [
        '           IF FUNCTION TEST-NUMVAL-C(ACUP-NEW-CREDIT-LIMIT-X) = 0',
        '              COMPUTE ACUP-NEW-CREDIT-LIMIT-N = 1',
        '           END-IF',
      ].join('\n');
      const finHash = computeSourceHash(financialCobol);
      const finApplied = validateAndApplyCobolPatches(financialCobol, finHash, [
        {
          search: '           IF FUNCTION TEST-NUMVAL-C(ACUP-NEW-CREDIT-LIMIT-X) = 0',
          replace: '           IF ACUP-NEW-CREDIT-LIMIT-X IS NUMERIC',
        },
      ]);
      expect(finApplied.appliedCount).toBe(1);
      expect(finApplied.requiresReview).toBe(true);
      expect(finApplied.semanticWarnings.length).toBeGreaterThan(0);
    });
  });

  describe('OpenAiResponsesClient Diagnostics & Proxy Handling', () => {
    const configValues: Record<string, unknown> = {
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'https://proxy.example.com/v1',
      AI_TIMEOUT_MS: 5000,
      AI_MAX_RETRIES: 0,
    };
    const mockConfig = {
      get: jest.fn((k: string) => configValues[k]),
      getOrThrow: jest.fn((k: string) => configValues[k]),
    } as unknown as ConfigService;

    beforeEach(() => {
      jest.restoreAllMocks();
    });

    it('rejects non-JSON conversational prose from proxy with AI_PROVIDER_RESPONSE_INVALID', async () => {
      const client = new OpenAiResponsesClient(mockConfig);
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: 'Here is a minimal COBOL program:\n```cobol\nDISPLAY "HI".\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await expect(
        client.generateJson({ model: 'claude-haiku-5-5', input: 'test' }),
      ).rejects.toMatchObject({ code: 'AI_PROVIDER_RESPONSE_INVALID' });
    });

    it('detects HTML proxy error pages as AI_PROVIDER_UNAVAILABLE', async () => {
      const client = new OpenAiResponsesClient(mockConfig);
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

      await expect(
        client.generateJson({ model: 'claude-haiku-5-5', input: 'test' }),
      ).rejects.toMatchObject({ code: 'AI_PROVIDER_UNAVAILABLE' });
    });
  });
});
