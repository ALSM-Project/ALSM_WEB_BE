import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as path from 'path';
import { AiValidationCodeFile, AiValidationInput } from '../domain/ai-validator.port';
import { ValidationCodeFile, ValidationContext } from '../domain/validation-context.types';
import { ValidationSecretRedactorService } from './validation-secret-redactor.service';
import { BmsSanitizerService } from './bms-sanitizer.service';
import { ContextMinimizationService } from './context-minimization.service';
import { UniversalAiSanitizerService } from './universal-ai-sanitizer.service';

import { ConversionType } from '../../projects/domain/project.types';

const COBOL_SOURCE_EXTENSIONS = new Set(['.cob', '.cbl', '.cpy']);
const JAVA_TARGET_EXTENSIONS = new Set(['.java']);

const BMS_SOURCE_EXTENSIONS = new Set(['.bms', '.mac', '.txt', '.dspf', '.dds']);
const REACT_TARGET_EXTENSIONS = new Set(['.tsx', '.jsx', '.ts', '.js']);

export interface PreparedAiValidationContext {
  truncatedFileCount?: number;
  coverageRatio?: number;
  analyzedRangesCount?: number;
  skippedRangesCount?: number;
  input: AiValidationInput;
  redactionCount: number;
  selectedFileCount: number;
  inputCharacterCount: number;
}

interface ContextLimits {
  maxFiles: number;
  maxFileCharacters: number;
  maxTotalCharacters: number;
}

/** Per-file limits for what is sent to the AI (characters). Overridable only here, by design. */
const LOGIC_FILE_MAX_SNIPPET_CHARS = 120_000;
const LOGIC_FILE_FULL_THRESHOLD_LINES = 3_000;
const JAVA_MODEL_MAX_SNIPPET_CHARS = 90_000;

@Injectable()
export class PrepareAiValidationContextService {
  private readonly effectiveSanitizer: UniversalAiSanitizerService;
  private readonly effectiveMinimizer: ContextMinimizationService;

  constructor(
    private readonly redactor: ValidationSecretRedactorService,
    private readonly config: ConfigService,
    @Optional() private readonly bmsSanitizer: BmsSanitizerService = new BmsSanitizerService(),
    @Optional() sanitizer?: UniversalAiSanitizerService,
    @Optional() minimizer?: ContextMinimizationService,
  ) {
    this.effectiveSanitizer =
      sanitizer ?? new UniversalAiSanitizerService(redactor, bmsSanitizer, config);
    this.effectiveMinimizer = minimizer ?? new ContextMinimizationService();
  }

  execute(context: ValidationContext): PreparedAiValidationContext {
    const limits = this.getLimits();
    const isBmsOrDspf =
      context.conversionType === ConversionType.BMS_DSPF_TO_FRONTEND ||
      context.conversionType === ConversionType.BMS_DSPF_TO_REACT;
    const sourceExts = isBmsOrDspf ? BMS_SOURCE_EXTENSIONS : COBOL_SOURCE_EXTENSIONS;
    const targetExts = isBmsOrDspf ? REACT_TARGET_EXTENSIONS : JAVA_TARGET_EXTENSIONS;
    const sourceFiles = this.select(context.sourceFiles, sourceExts, 'source');
    const targetFiles = this.select(context.targetFiles, targetExts, 'target');
    const selectedFileCount = sourceFiles.length + targetFiles.length;

    if (selectedFileCount > limits.maxFiles) {
      this.contextTooLarge('Selected file count exceeds the configured AI validation limit');
    }

    let redactionCount = 0;
    let truncatedFileCount = 0;
    let totalLines = 0;
    let analyzedLines = 0;
    let analyzedRangesCount = 0;
    let skippedRangesCount = 0;
    const wholeFiles = new Map<string, AiValidationCodeFile>();
    const prepare = (file: ValidationCodeFile): AiValidationCodeFile => {
      if (file.content.length > limits.maxFileCharacters) {
        this.contextTooLarge('A selected file exceeds the configured AI validation size limit');
      }
      if (this.looksBinary(file.content)) {
        throw new BadRequestException({
          code: 'VALIDATION_UNSUPPORTED_FILE_CONTENT',
          message: 'A selected validation file does not contain supported text content',
        });
      }

      const sanitized = this.effectiveSanitizer.sanitizeCode(file.content, {
        filePath: file.path,
        stripStandaloneCommentLines: true,
        allowBlocking: true,
      });
      redactionCount += sanitized.redactionCount;

      const isJavaModel = !isBmsOrDspf && /Model\.java$/i.test(file.path);
      // The program logic (COBOL source, Java tasklet) is sent whole; a file is cut only when it is huge.
      // A generated Model is mostly repeated setter overloads: those are left out (line numbers are kept) so
      // the field declarations, PIC formats and getters fit instead of being cut off.
      const maxSnippetCharsPerFile = isBmsOrDspf
        ? limits.maxFileCharacters
        : isJavaModel
          ? Math.min(limits.maxFileCharacters, JAVA_MODEL_MAX_SNIPPET_CHARS)
          : Math.min(limits.maxFileCharacters, LOGIC_FILE_MAX_SNIPPET_CHARS);
      const fullFileThresholdLines = isBmsOrDspf ? 2_000 : isJavaModel ? 0 : LOGIC_FILE_FULL_THRESHOLD_LINES;

      const minimized = this.effectiveMinimizer.minimizeFile(
        { path: file.path, content: sanitized.content },
        {
          maxSnippetCharsPerFile,
          fullFileThresholdLines,
          ...(isJavaModel ? { omitJavaBoilerplate: true } : {}),
        },
      );
      if (minimized.wasMinimized) truncatedFileCount++;
      totalLines += minimized.relevantLineCount ?? minimized.lineCount;
      analyzedLines += minimized.analyzedLineCount;
      analyzedRangesCount += minimized.analyzedRangesCount;
      skippedRangesCount += minimized.skippedRangesCount;

      wholeFiles.set(file.path, { path: file.path, content: sanitized.content, lineCount: minimized.lineCount });
      return {
        path: file.path,
        content: minimized.numberedSnippet,
        lineCount: minimized.lineCount,
      };
    };

    const preparedSourceFiles = sourceFiles.map(prepare);
    const preparedTargetFiles = targetFiles.map(prepare);
    const inputCharacterCount = [...preparedSourceFiles, ...preparedTargetFiles].reduce(
      (total, file) => total + file.content.length,
      0,
    );

    if (inputCharacterCount > limits.maxTotalCharacters) {
      this.contextTooLarge('Prepared context exceeds the configured AI validation size limit');
    }

    const coverageRatio = totalLines > 0 ? Number((analyzedLines / totalLines).toFixed(4)) : 1;

    return {
      ...(truncatedFileCount ? { truncatedFileCount } : {}),
      coverageRatio,
      analyzedRangesCount,
      skippedRangesCount,
      input: {
        conversionJobId: context.conversionJobId,
        sourceFiles: preparedSourceFiles,
        targetFiles: preparedTargetFiles,
        ruleSourceFiles: preparedSourceFiles.map((file) => wholeFiles.get(file.path) ?? file),
        ruleTargetFiles: preparedTargetFiles.map((file) => wholeFiles.get(file.path) ?? file),
      },
      redactionCount,
      selectedFileCount,
      inputCharacterCount,
    };
  }

  private select(
    files: ValidationCodeFile[],
    extensions: ReadonlySet<string>,
    kind: 'source' | 'target',
  ): ValidationCodeFile[] {
    const selected = files
      .filter((file) => extensions.has(path.extname(file.path).toLowerCase()))
      .map((file) => ({ path: file.path.replace(/\\/g, '/'), content: file.content }))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

    if (selected.length === 0) {
      throw new BadRequestException({
        code: 'VALIDATION_CONTEXT_MISSING_SUPPORTED_FILES',
        message: `AI validation requires at least one supported ${kind} file`,
      });
    }

    for (let index = 0; index < selected.length; index += 1) {
      const file = selected[index];
      if (
        path.posix.isAbsolute(file.path) ||
        path.win32.isAbsolute(file.path) ||
        file.path.includes(':') ||
        [...file.path].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) ||
        file.path.split('/').some((segment) => segment === '..' || segment === '.' || !segment)
      ) {
        throw new BadRequestException({
          code: 'VALIDATION_UNSAFE_FILE_PATH',
          message: 'A selected validation file has an unsafe path',
        });
      }
      if (index > 0 && selected[index - 1].path === file.path) {
        throw new BadRequestException({
          code: 'VALIDATION_DUPLICATE_FILE_PATH',
          message: 'Selected validation files must have unique relative paths',
        });
      }
    }

    return selected;
  }

  private getLimits(): ContextLimits {
    return {
      maxFiles: this.config.getOrThrow<number>('AI_MAX_FILES'),
      maxFileCharacters: this.config.getOrThrow<number>('AI_MAX_FILE_CHARS'),
      maxTotalCharacters: this.config.getOrThrow<number>('AI_MAX_TOTAL_CHARS'),
    };
  }

  private looksBinary(content: string): boolean {
    return content.includes('\0');
  }

  private contextTooLarge(message: string): never {
    throw new BadRequestException({ code: 'VALIDATION_CONTEXT_TOO_LARGE', message });
  }
}
