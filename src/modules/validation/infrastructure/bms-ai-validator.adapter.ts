import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BmsRuleValidationService } from '../application/bms-rule-validation.service';
import {
  BMS_VALIDATION_JSON_SCHEMA,
  BmsValidationCategory,
  BmsValidationFinding,
} from '../domain/bms-validation-taxonomy';
import {
  buildBmsAiValidationPrompt,
  SEMANTIC_BMS_REACT_PROMPT_VERSION,
} from './bms-ai-validation.prompt';
import {
  ValidationFindingCategory,
  ValidationFindingSeverity,
} from '../domain/validation-finding.types';
import {
  AiValidationFindingDraft,
  AiValidationInput,
  AiValidationResult,
  AiValidatorMetadata,
  AiValidatorPort,
} from '../domain/ai-validator.port';
import { AiValidatorError } from '../domain/ai-validator.error';
import { validateBmsAiValidationOutput } from './bms-ai-validation-output.validator';
import { ValidationExecutionOutcome } from '../domain/validation-execution-metadata';
import { withAiResponseMetadata } from '../domain/ai-response-metadata';
import { GeminiJsonClient } from './gemini-json.client';
import { createGeminiValidationSchema } from './gemini-validation-schema';
import { OpenAiResponsesClient } from './openai-responses.client';
import { isAiOutboundControlError } from './ai-outbound-accounting.service';

export type BmsAiValidationInput = AiValidationInput;

export interface BmsAiValidationResult extends AiValidationResult {
  provider: string;
  model: string;
  promptVersion: string;
  findings: (AiValidationFindingDraft & { fieldName: string })[];
  durationMs: number;
}

interface BmsProviderResponse {
  output: unknown;
  model: string;
  modelVersion?: unknown;
}

/**
 * BƯỚC 6: Tích Hợp Hệ Thống & Cơ Chế Phòng Thủ (Defensive Integration)
 * - Adapter Pattern (Clean Architecture): Cách ly logic gọi LLM
 * - Timeout: AbortController ngắt kết nối sau timeout cấu hình (AI_TIMEOUT_MS)
 * - Graceful Degradation: Bắt lỗi mạng / API quota sập -> ghi log và trả về [] an toàn
 * - Deduplication: Loại bỏ các phát hiện trùng lặp
 */
@Injectable()
export class BmsAiValidatorAdapter implements AiValidatorPort {
  private readonly logger = new Logger(BmsAiValidatorAdapter.name);

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly geminiClient: GeminiJsonClient = new GeminiJsonClient(config),
    @Optional() private readonly ruleEngine: BmsRuleValidationService = new BmsRuleValidationService(),
    @Optional()
    private readonly openAiClient: OpenAiResponsesClient = new OpenAiResponsesClient(config),
  ) {}

  getMetadata(): AiValidatorMetadata {
    const provider = this.config.get<string>('AI_PROVIDER') || 'fake';
    return {
      provider,
      model:
        provider === 'gemini'
          ? this.config.getOrThrow<string>('GEMINI_MODEL')
          : provider === 'openai'
            ? this.config.getOrThrow<string>('OPENAI_MODEL')
            : 'heuristic-rules',
      promptVersion: SEMANTIC_BMS_REACT_PROMPT_VERSION,
    };
  }

  async validate(input: BmsAiValidationInput): Promise<BmsAiValidationResult> {
    const startTime = Date.now();
    const rawEnabled = this.config.get('AI_VALIDATION_ENABLED');
    const enabled = rawEnabled === true || rawEnabled === 'true';
    const provider = this.config.get<string>('AI_PROVIDER') || 'fake';
    const timeoutMs = this.config.get<number>('AI_TIMEOUT_MS') || 90000;

    // 1. Nếu tắt AI Validation -> Trả về danh sách rỗng ngay lập tức
    if (!enabled || provider === 'fake') {
      this.logger.log('BMS AI Validator is disabled or using fake provider.');
      return {
        provider: 'fake',
        model: 'heuristic-rules',
        promptVersion: 'semantic-bms-react-v1',
        findings: this.mapFindings(this.runHeuristicChecks(input)),
        execution: {
          outcome: ValidationExecutionOutcome.HEURISTIC_ONLY,
          provider: 'fake',
          model: 'heuristic-rules',
        },
        durationMs: Date.now() - startTime,
      };
    }

    const metadata = this.getMetadata();
    const model = metadata.model;

    // 2. Tiền xử lý & Khử PII (chỉ lấy code TSX/JSX, bỏ file JSON metadata)
    // Input is already selected, redacted and numbered by the shared gateway.
    const asPromptFile = (file: AiValidationInput['sourceFiles'][number]) => ({
      path: file.path,
      lineCount: file.lineCount,
      sanitizedContent: file.content,
      numberedContent: file.content,
    });
    const sanitizedSources = input.sourceFiles.map(asPromptFile);
    const sanitizedTargets = input.targetFiles.map(asPromptFile);

    const { systemPrompt, userPrompt } = buildBmsAiValidationPrompt(
      sanitizedSources,
      sanitizedTargets,
    );

    // 3. Cơ chế phòng thủ: Timeout với AbortController
    const controller = new AbortController();
    const timeoutHandle =
      provider === 'gemini' ? undefined : setTimeout(() => controller.abort(), timeoutMs);

    try {
      let response: BmsProviderResponse;

      if (provider === 'gemini') {
        this.logger.log(
          `Calling Gemini API (${model})... SystemPrompt: ${systemPrompt.length} chars, UserPrompt: ${userPrompt.length} chars.`,
        );
        response = await this.callGemini(systemPrompt, userPrompt, model);
      } else if (provider === 'openai') {
        response = await this.callOpenAi(systemPrompt, userPrompt, controller.signal, model);
      } else {
        throw new AiValidatorError('AI_PROVIDER_REQUEST_REJECTED', 'AI provider is unsupported');
      }

      const maxFindings = this.config.getOrThrow<number>('AI_MAX_FINDINGS');
      const rawFindings = validateBmsAiValidationOutput(
        response.output,
        input,
        maxFindings,
      ).filter((finding) => !this.isHiddenAskipBmsFinding(finding, input.sourceFiles));

      const ruleFindings = this.runRuleEngineChecks(input);

      // 4. Kết hợp kết quả AI + Rule Engine và khử trùng lặp (Deduplication)
      const deduplicated = this.deduplicateFindings([...rawFindings, ...ruleFindings]).slice(
        0,
        maxFindings,
      );

      return withAiResponseMetadata(
        {
          provider,
          model: response.model,
          promptVersion: metadata.promptVersion,
          findings: this.mapFindings(deduplicated),
          execution: {
            outcome: ValidationExecutionOutcome.AI_COMPLETED,
            provider,
            model: response.model,
          },
          durationMs: Date.now() - startTime,
        },
        response.model,
        provider === 'gemini' ? response.modelVersion : undefined,
      );
    } catch (error: unknown) {
      if (isAiOutboundControlError(error)) throw error;
      const code = controller.signal.aborted
        ? 'AI_PROVIDER_TIMEOUT'
        : error instanceof AiValidatorError
          ? error.code
          : 'AI_PROVIDER_UNAVAILABLE';
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.warn(`BMS AI Validation failed (${code}: ${detail}); using heuristic validation.`);
      return {
        provider: 'heuristic-fallback',
        model: 'heuristic-rules-v1',
        promptVersion: 'semantic-bms-react-v1',
        findings: this.mapFindings(this.runHeuristicChecks(input)),
        execution: {
          outcome: ValidationExecutionOutcome.HEURISTIC_FALLBACK,
          provider: 'heuristic-fallback',
          model: 'heuristic-rules-v1',
          providerFailureCode: code,
          ...(error instanceof AiValidatorError && error.detail ? { providerFailureDetail: error.detail } : {}),
        },
        durationMs: Date.now() - startTime,
      };
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }

  /**
   * Gọi Google Gemini API với JSON Schema ép buộc và cơ chế tự động thử lại (Retry)
   */
  private async callGemini(
    systemPrompt: string,
    userPrompt: string,
    model: string,
  ): Promise<BmsProviderResponse> {
    const response = await this.geminiClient.generateJson(model, {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        candidateCount: 1,
        responseMimeType: 'application/json',
        responseSchema: createGeminiValidationSchema(BMS_VALIDATION_JSON_SCHEMA),
        temperature: 0.0,
      },
    });
    return { output: response.output, model, modelVersion: response.modelVersion };
  }

  private async callOpenAi(
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal,
    model: string,
  ): Promise<BmsProviderResponse> {
    const result = await this.openAiClient.generateJson({
      model,
      instructions: systemPrompt,
      input: userPrompt,
      signal,
      maxRetriesOverride: 0,
    });
    return { output: result.output, model };
  }

  private mapFindings(findings: BmsValidationFinding[]): BmsAiValidationResult['findings'] {
    return findings.map((finding) => ({
      ...finding,
      category: ValidationFindingCategory[finding.category],
      title: `[${finding.category}] ${finding.fieldName}`,
    }));
  }

  private parseOutput(content: string): unknown {
    try {
      return JSON.parse(content);
    } catch {
      throw this.invalidResponse();
    }
  }

  private invalidResponse(): AiValidatorError {
    return new AiValidatorError(
      'AI_PROVIDER_RESPONSE_INVALID',
      'AI provider returned an invalid validation response',
    );
  }

  /**
   * Quy tắc Heuristic dự phòng khi AI offline hoặc kết hợp khi AI bật (hỗ trợ cả BMS và DSPF)
   */
  private runRuleEngineChecks(input: BmsAiValidationInput): BmsValidationFinding[] {
    if (!this.ruleEngine) return [];
    const findings: BmsValidationFinding[] = [];
    for (const sourceFile of input.sourceFiles) {
      const srcBase = sourceFile.path.replace(/^.*[/\\]/, '').replace(/\.[^/.]+$/, '').toLowerCase();
      const targetFile =
        input.targetFiles.find(
          (t) =>
            t.path.replace(/^.*[/\\]/, '').replace(/\.[^/.]+$/, '').toLowerCase() === srcBase,
        ) ?? (input.sourceFiles.length === 1 ? input.targetFiles[0] : undefined);
      if (!targetFile) continue;
      const res = this.ruleEngine.validate(
        { path: sourceFile.path, content: sourceFile.content },
        { path: targetFile.path, content: targetFile.content },
      );
      findings.push(...res.findings);
    }
    return findings;
  }

  private isHiddenAskipBmsFinding(
    finding: BmsValidationFinding,
    sourceFiles: BmsAiValidationInput['sourceFiles'],
  ): boolean {
    if (finding.category !== BmsValidationCategory.MISSING_FIELD) return false;
    const srcFile =
      sourceFiles.find((f) => f.path === finding.sourceLocation.file) ?? sourceFiles[0];
    if (!srcFile) return false;
    const lines = srcFile.content.split(/\r?\n/);
    const startIdx = Math.max(0, finding.sourceLocation.startLine - 1);
    const endIdx = Math.min(lines.length - 1, Math.max(startIdx, finding.sourceLocation.endLine + 2));
    const windowText = lines.slice(startIdx, endIdx + 1).join(' ').toUpperCase();
    return /\bASKIP\b/.test(windowText) && /\bDRK\b/.test(windowText) && !/\bUNPROT\b/.test(windowText);
  }

  private runHeuristicChecks(input: BmsAiValidationInput): BmsValidationFinding[] {
    const ruleFindings = this.runRuleEngineChecks(input);
    if (ruleFindings.length > 0) {
      return ruleFindings;
    }

    const sourceFile = input.sourceFiles[0];
    const targetFile = input.targetFiles[0];
    const findings: BmsValidationFinding[] = [];
    const source = sourceFile?.content || '';
    const target = targetFile?.content || '';

    // Check 1: Thuộc tính NUM nhưng React thiếu numeric (BMS)
    if (source.includes('ATTRB=(UNPROT,NUM)') && !target.includes('inputMode="numeric"')) {
      findings.push({
        category: BmsValidationCategory.ATTRIBUTE_MISMATCH,
        severity: ValidationFindingSeverity.MEDIUM,
        fieldName: 'NUMERIC_INPUT',
        sourceLocation: {
          file: sourceFile?.path || 'source.bms',
          startLine: 1,
          endLine: 1,
        },
        targetLocation: {
          file: targetFile?.path || 'target.tsx',
          startLine: 1,
          endLine: 1,
        },
        explanation:
          'BMS specifies numeric attribute (NUM) but React component does not declare inputMode="numeric".',
        suggestion: 'Add inputMode="numeric" to the relevant <input /> element.',
      });
    }

    return findings;
  }

  /**
   * Khử các lỗi trùng lặp (Deduplication)
   */
  private deduplicateFindings(findings: BmsValidationFinding[]): BmsValidationFinding[] {
    const seen = new Set<string>();
    const seenFieldSource = new Set<string>();
    return findings.filter((f) => {
      const exactKey = JSON.stringify([
        f.category,
        f.fieldName.toUpperCase(),
        f.sourceLocation,
        f.targetLocation,
      ]);
      const fieldSourceKey = JSON.stringify([
        f.category,
        f.fieldName.toUpperCase(),
        f.sourceLocation.file,
        f.sourceLocation.startLine,
      ]);
      if (seen.has(exactKey) || seenFieldSource.has(fieldSourceKey)) return false;
      seen.add(exactKey);
      seenFieldSource.add(fieldSourceKey);
      return true;
    });
  }
}
