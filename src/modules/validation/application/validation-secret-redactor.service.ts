import { Injectable } from '@nestjs/common';

export interface SecretRedactionFinding {
  category: string;
  count: number;
  highConfidence: boolean;
}

export interface SecretRedactionResult {
  content: string;
  redactionCount: number;
}

export interface DetailedSecretRedactionResult extends SecretRedactionResult {
  findings: SecretRedactionFinding[];
  hasHighConfidenceSecret: boolean;
}

interface SecretRule {
  category: string;
  highConfidence: boolean;
  pattern: RegExp;
  replace: string | ((...args: string[]) => string);
}

const RULES: SecretRule[] = [
  {
    category: 'PRIVATE_KEY',
    highConfidence: true,
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: (match: string) =>
      '[REDACTED:PRIVATE_KEY]' + '\n'.repeat((match.match(/\n/g) || []).length),
  },
  {
    category: 'EXEC_SQL_CREDENTIALS',
    highConfidence: true,
    pattern:
      /\b(EXEC\s+SQL\s+CONNECT\s+)(?::?[A-Za-z0-9_$-]+|'[^']+'|"[^"]+")(\s+IDENTIFIED\s+BY\s+)(?::?[A-Za-z0-9_$-]+|'[^']+'|"[^"]+")/gi,
    replace: (_m, prefix, byKw) =>
      `${prefix}[REDACTED:SQL_USER]${byKw}[REDACTED:SQL_CREDENTIAL]`,
  },
  {
    category: 'COBOL_CREDENTIAL_LITERAL',
    highConfidence: true,
    pattern:
      /\b([A-Z0-9-]*(?:PASS|PASSWORD|PASSWD|PWD|SECRET|TOKEN|API-KEY|APIKEY|AUTH-KEY|CREDENTIAL|PIN-CODE|PRIVATE-KEY|SIGNING-KEY)[A-Z0-9-]*\b[^\n.]{0,60}\bVALUE\s+)(['"])([^'"\r\n]{2,})\2/gi,
    replace: (_m, prefix, quote) => `${prefix}${quote}[REDACTED:COBOL_CREDENTIAL]${quote}`,
  },
  {
    category: 'PROVIDER_API_KEY',
    highConfidence: true,
    pattern:
      /\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35,}|AKIA[0-9A-Z]{16,}|ASIA[0-9A-Z]{16,}|ghp_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,}|glpat-[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|(?:sk|rk)_live_[0-9A-Za-z]{16,})\b/g,
    replace: '[REDACTED:PROVIDER_KEY]',
  },
  {
    category: 'JWT_TOKEN',
    highConfidence: true,
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '[REDACTED:JWT_TOKEN]',
  },
  {
    category: 'AUTH_HEADER',
    highConfidence: true,
    pattern:
      /(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`]+/gi,
    replace: '$1[REDACTED:BEARER_TOKEN]',
  },
  {
    category: 'URI_CREDENTIALS',
    highConfidence: true,
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:\s/@]+:[^@\s/@]+)@/g,
    replace: '$1[REDACTED:URI_CREDENTIALS]@',
  },
  {
    category: 'JDBC_QUERY_SECRET',
    highConfidence: true,
    pattern: /((?:password|passwd|pwd|secret|token)=)([^;&\s"'`]{3,})/gi,
    replace: '$1[REDACTED:SECRET]',
  },
  {
    category: 'QUOTED_ASSIGNMENT_SECRET',
    highConfidence: false,
    pattern:
      /\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)(["'])(?!\[REDACTED:)([^\r\n"']{1,})\2/gi,
    replace: (_m, prefix, quote) => `${prefix}${quote}[REDACTED:SECRET]${quote}`,
  },
];

@Injectable()
export class ValidationSecretRedactorService {
  redact(input: string): SecretRedactionResult {
    const detailed = this.redactDetailed(input);
    return {
      content: detailed.content,
      redactionCount: detailed.redactionCount,
    };
  }

  redactDetailed(input: string): DetailedSecretRedactionResult {
    let content = input;
    let redactionCount = 0;
    const findings: SecretRedactionFinding[] = [];

    for (const rule of RULES) {
      let ruleCount = 0;
      content = content.replace(rule.pattern, (...args: string[]) => {
        ruleCount += 1;
        redactionCount += 1;
        if (typeof rule.replace === 'function') {
          return rule.replace(...args);
        }
        return rule.replace.replace(/\$1/g, args[1] ?? '');
      });
      if (ruleCount > 0) {
        findings.push({
          category: rule.category,
          count: ruleCount,
          highConfidence: rule.highConfidence,
        });
      }
    }

    return {
      content,
      redactionCount,
      findings,
      hasHighConfidenceSecret: findings.some((f) => f.highConfidence),
    };
  }
}
