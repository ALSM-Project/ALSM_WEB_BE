import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ValidationExecutionError } from '../domain/validation-execution.error';
import { BmsSanitizerService } from './bms-sanitizer.service';
import {
  SecretRedactionFinding,
  ValidationSecretRedactorService,
} from './validation-secret-redactor.service';

export interface SanitizedPayloadResult {
  content: string;
  redactionCount: number;
  piiRedactionCount: number;
  findings: SecretRedactionFinding[];
  blockedReason?: string;
}

const RESIDUAL_HIGH_RISK_PATTERNS: Array<{ category: string; pattern: RegExp }> = [
  {
    category: 'RESIDUAL_PRIVATE_KEY',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  },
  {
    category: 'RESIDUAL_EXEC_SQL_IDENTIFIED_BY',
    pattern: /\bEXEC\s+SQL\s+CONNECT\b[\s\S]{0,80}\bIDENTIFIED\s+BY\s+(?!\[REDACTED:SQL_CREDENTIAL\])\S+/i,
  },
  {
    category: 'RESIDUAL_PROVIDER_KEY',
    pattern: /\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35,}|AKIA[0-9A-Z]{16,}|ghp_[0-9A-Za-z]{20,})\b/,
  },
];

@Injectable()
export class UniversalAiSanitizerService {
  constructor(
    private readonly secretRedactor: ValidationSecretRedactorService,
    private readonly bmsSanitizer: BmsSanitizerService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  sanitizeCode(
    input: string,
    options?: {
      filePath?: string;
      stripStandaloneCommentLines?: boolean;
      allowBlocking?: boolean;
    },
  ): SanitizedPayloadResult {
    const detailed = this.secretRedactor.redactDetailed(input);
    const normalized = options?.stripStandaloneCommentLines
      ? this.bmsSanitizer.sanitize(options.filePath ?? 'source.bms', detailed.content)
      : this.maskUniversalPiiPreservingLines(detailed.content);

    const piiRedactionCount = this.countMasks(normalized);

    const configuredMode =
      typeof (this.config as { get?: unknown })?.get === 'function'
        ? this.config!.get<string>('AI_SECRET_BLOCK_MODE')
        : undefined;
    const blockMode = configuredMode || 'BLOCK_HIGH_CONFIDENCE';

    const residualHit = RESIDUAL_HIGH_RISK_PATTERNS.find((entry) =>
      entry.pattern.test(normalized),
    );
    const shouldBlockHighConfidence =
      blockMode === 'BLOCK_HIGH_CONFIDENCE' &&
      (detailed.hasHighConfidenceSecret || Boolean(residualHit));
    const shouldBlockAll =
      blockMode === 'BLOCK_ALL' && (detailed.findings.length > 0 || Boolean(residualHit));

    if (options?.allowBlocking !== false && (shouldBlockHighConfidence || shouldBlockAll)) {
      const categories = detailed.findings.map((f) => f.category);
      if (residualHit) categories.push(residualHit.category);
      throw new ValidationExecutionError(
        'VALIDATION_PROHIBITED_SECRET_DETECTED',
        `External AI transmission blocked because sensitive credential patterns were detected (${categories.join(', ') || 'SECRET'})`,
        false,
      );
    }

    return {
      content: normalized,
      redactionCount: detailed.redactionCount,
      piiRedactionCount,
      findings: detailed.findings,
    };
  }

  sanitizeFreeText(input: string): SanitizedPayloadResult {
    return this.sanitizeCode(input, {
      stripStandaloneCommentLines: false,
      allowBlocking: true,
    });
  }

  private maskUniversalPiiPreservingLines(input: string): string {
    let out = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // Emails
    out = out.replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      '***EMAIL_MASKED***',
    );
    // Phone numbers (excluding simple numeric constants <= 6 digits and COBOL line numbers)
    out = out.replace(
      /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g,
      '***PHONE_MASKED***',
    );
    // US SSN & dashed Tax / National IDs
    out = out.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '***TAX_ID_MASKED***');
    // 16-digit PAN/card-like literals
    out = out.replace(/\b\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{4}\b/g, '***CARD_MASKED***');
    // Internal Windows paths & developer home paths
    out = out.replace(/\b[A-Za-z]:\\[^\s'"`;)]{3,}/g, '[INTERNAL_PATH]');
    out = out.replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s'"`;)]+/g, '[INTERNAL_PATH]');

    return out;
  }

  private countMasks(text: string): number {
    const matches = text.match(
      /\*\*\*(?:EMAIL|PHONE|TAX_ID|CARD|PII)_MASKED\*\*\*|\[INTERNAL_PATH\]/g,
    );
    return matches ? matches.length : 0;
  }
}
