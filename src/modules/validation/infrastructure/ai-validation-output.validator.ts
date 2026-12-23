import * as Joi from 'joi';
import { AiValidationFindingDraft, AiValidationInput } from '../domain/ai-validator.port';
import { AiValidatorError } from '../domain/ai-validator.error';
import {
  ValidationFindingCategory,
  ValidationFindingSeverity,
} from '../domain/validation-finding.types';

// The persistence enum also contains BMS categories; they are not COBOL output categories.
const COBOL_JAVA_CATEGORIES = [
  ValidationFindingCategory.DATA_TYPE_MISMATCH,
  ValidationFindingCategory.LOGIC_MISMATCH,
  ValidationFindingCategory.VARIABLE_MAPPING_MISMATCH,
  ValidationFindingCategory.CONTROL_FLOW_MISMATCH,
  ValidationFindingCategory.FILE_IO_MISMATCH,
  ValidationFindingCategory.DATABASE_MISMATCH,
  ValidationFindingCategory.ENCODING_MISMATCH,
  ValidationFindingCategory.MISSING_OPERATION,
  ValidationFindingCategory.UNSUPPORTED_CONSTRUCT,
  ValidationFindingCategory.POTENTIAL_BEHAVIOR_CHANGE,
  ValidationFindingCategory.OTHER,
] as const;

interface RawLocation {
  file: string;
  startLine: number;
  endLine: number;
}

interface RawFinding {
  category: ValidationFindingCategory;
  severity: ValidationFindingSeverity;
  title: string;
  explanation: string;
  expectedBehavior: string | null;
  actualBehavior: string | null;
  suggestion: string | null;
  sourceLocation: RawLocation | null;
  targetLocation: RawLocation | null;
  confidence: number | null;
}

interface RawOutput {
  findings: RawFinding[];
}

const locationJsonSchema = {
  type: 'object',
  properties: {
    file: { type: 'string' },
    startLine: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
  },
  required: ['file', 'startLine', 'endLine'],
  additionalProperties: false,
};

export function buildAiValidationJsonSchema(maxFindings: number): Record<string, unknown> {
  const nullableText = { anyOf: [{ type: 'string' }, { type: 'null' }] };
  const nullableLocation = { anyOf: [locationJsonSchema, { type: 'null' }] };

  return {
    type: 'object',
    properties: {
      findings: {
        type: 'array',
        maxItems: maxFindings,
        items: {
          type: 'object',
          properties: {
            category: { type: 'string', enum: COBOL_JAVA_CATEGORIES },
            severity: { type: 'string', enum: Object.values(ValidationFindingSeverity) },
            title: { type: 'string' },
            explanation: { type: 'string' },
            expectedBehavior: nullableText,
            actualBehavior: nullableText,
            suggestion: nullableText,
            sourceLocation: nullableLocation,
            targetLocation: nullableLocation,
            confidence: {
              anyOf: [{ type: 'number', minimum: 0, maximum: 1 }, { type: 'null' }],
            },
          },
          required: [
            'category',
            'severity',
            'title',
            'explanation',
            'expectedBehavior',
            'actualBehavior',
            'suggestion',
            'sourceLocation',
            'targetLocation',
            'confidence',
          ],
          additionalProperties: false,
        },
      },
    },
    required: ['findings'],
    additionalProperties: false,
  };
}

export function validateAiValidationOutput(
  value: unknown,
  input: AiValidationInput,
  maxFindings: number,
  categories: readonly ValidationFindingCategory[] = COBOL_JAVA_CATEGORIES,
): AiValidationFindingDraft[] {
  const location = Joi.object({
    file: Joi.string().min(1).required(),
    startLine: Joi.number().integer().min(1).required(),
    endLine: Joi.number().integer().min(1).required(),
  }).unknown(false);
  const nullableText = Joi.alternatives()
    .try(Joi.string().trim().min(1).max(4_000), Joi.valid(null))
    .required();
  const finding = Joi.object({
    category: Joi.string()
      .valid(...categories)
      .required(),
    severity: Joi.string()
      .valid(...Object.values(ValidationFindingSeverity))
      .required(),
    title: Joi.string().trim().min(1).max(300).required(),
    explanation: Joi.string().trim().min(1).max(4_000).required(),
    expectedBehavior: nullableText,
    actualBehavior: nullableText,
    suggestion: nullableText,
    sourceLocation: Joi.alternatives().try(location, Joi.valid(null)).required(),
    targetLocation: Joi.alternatives().try(location, Joi.valid(null)).required(),
    confidence: Joi.alternatives().try(Joi.number().min(0).max(1), Joi.valid(null)).required(),
  }).unknown(false);
  const schema = Joi.object({
    findings: Joi.array().items(finding).max(maxFindings).required(),
  }).unknown(false);
  const validation = schema.validate(value, { abortEarly: false, convert: false });

  if (validation.error) {
    throw invalidOutput(describeJoiFailure(validation.error));
  }

  const output = validation.value as RawOutput;
  const drafts = output.findings.map((raw) => ({
    category: raw.category,
    severity: raw.severity,
    title: raw.title,
    explanation: raw.explanation,
    ...(raw.expectedBehavior === null ? {} : { expectedBehavior: raw.expectedBehavior }),
    ...(raw.actualBehavior === null ? {} : { actualBehavior: raw.actualBehavior }),
    ...(raw.suggestion === null ? {} : { suggestion: raw.suggestion }),
    ...(raw.sourceLocation === null
      ? {}
      : { sourceLocation: validateLocation(raw.sourceLocation, input.sourceFiles) }),
    ...(raw.targetLocation === null
      ? {}
      : { targetLocation: validateLocation(raw.targetLocation, input.targetFiles) }),
    ...(raw.confidence === null ? {} : { confidence: raw.confidence }),
  }));
  // Only the COBOL->Java contract is screened this way; other contracts (BMS) pass their own categories.
  return categories === COBOL_JAVA_CATEGORIES ? dropSpeculativeFindings(drafts) : drafts;
}

/** Findings below this model confidence are treated as guesses and not stored. */
export const MIN_FINDING_CONFIDENCE = 0.7;

const HEDGING =
  /\b(may|might|could|possibly|potentially|perhaps|probably|likely|unclear|unknown|appears? to|seems?|assum(?:e|es|ed|ing)|not (?:shown|visible|provided|included)|cannot (?:be )?(?:verified|determined|confirmed|seen)|unable to (?:verify|determine|confirm)|if (?:the|this|it|that))\b/i;
/** A finding whose own text concludes the Java is right ("which is equivalent", "matches COBOL behavior"). */
const SELF_REFUTING =
  /\b(?:(?:is|are|was|were|being) (?:functionally |logically |semantically |effectively )?(?:equivalent|the same|identical|faithful|correct)|(?:which|that) (?:is )?(?:equivalent|the same)|(?:matches|mirrors|reproduces|preserves) (?:the )?(?:COBOL|original)(?: behou?r| logic| semantics)?|behaves? the same|no (?:actual )?(?:difference|mismatch|discrepancy))\b/i;
const GENERIC_TITLE = /^(verify|ensure|confirm|check|review|consider|validate)\b/i;

/**
 * Drops findings that are not backed by evidence: a guess, a hedge ("may", "might", "not visible"),
 * a generic "verify ..." remark, or a claim that cites no COBOL or Java line. The prompt asks the model
 * not to produce these; this keeps them out even when it does.
 */
export function dropSpeculativeFindings(drafts: AiValidationFindingDraft[]): AiValidationFindingDraft[] {
  return drafts.filter((draft) => {
    if (draft.category === ValidationFindingCategory.POTENTIAL_BEHAVIOR_CHANGE) return false;
    if (draft.confidence !== undefined && draft.confidence < MIN_FINDING_CONFIDENCE) return false;
    if (!draft.sourceLocation && !draft.targetLocation) return false;
    if (GENERIC_TITLE.test(draft.title.trim())) return false;
    if (HEDGING.test(`${draft.title} ${draft.explanation} ${draft.actualBehavior ?? ''}`)) return false;
    if (SELF_REFUTING.test(`${draft.explanation} ${draft.actualBehavior ?? ''}`)) return false;
    return true;
  });
}

function validateLocation(
  location: RawLocation,
  files: AiValidationInput['sourceFiles'],
): RawLocation {
  const file = files.find((candidate) => candidate.path === location.file);
  if (
    !file ||
    location.endLine < location.startLine ||
    location.startLine > file.lineCount ||
    location.endLine > file.lineCount
  ) {
    throw invalidOutput(
      !file
        ? 'location names a file that was not sent to the model'
        : `location lines ${location.startLine}-${location.endLine} are outside the ${file.lineCount} lines sent for that file`,
    );
  }
  return location;
}

/** Field paths and rule names only: provider-controlled values never reach the stored reason. */
function describeJoiFailure(error: Joi.ValidationError): string {
  const reasons = error.details.slice(0, 4).map((item) => {
    const where = item.path.map((part) => String(part)).join('.').replace(/[^\w.-]/g, '?').slice(0, 60);
    return `${where || 'root'}: ${item.type}`;
  });
  const more = error.details.length > reasons.length ? ` (+${error.details.length - reasons.length} more)` : '';
  return `${reasons.join('; ')}${more}`.slice(0, 300);
}

function invalidOutput(detail?: string): AiValidatorError {
  return new AiValidatorError(
    'AI_PROVIDER_RESPONSE_INVALID',
    'AI provider returned an invalid validation response',
    undefined,
    detail,
  );
}

type Plain = Record<string, unknown>;
const isPlain = (value: unknown): value is Plain =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const FINDING_KEYS = [
  'category', 'severity', 'title', 'explanation', 'expectedBehavior', 'actualBehavior',
  'suggestion', 'sourceLocation', 'targetLocation', 'confidence',
] as const;
const NULLABLE_KEYS = [
  'expectedBehavior', 'actualBehavior', 'suggestion', 'sourceLocation', 'targetLocation', 'confidence',
] as const;

/**
 * Repairs the harmless slips models make when the gateway only enforces "a JSON object": a missing nullable
 * field becomes null, extra keys are dropped (they were never persisted), an unknown category becomes OTHER,
 * a location that points outside the files we sent is dropped (or its end is pulled back to the last line),
 * an out-of-range confidence becomes null and surplus findings are cut. Wrong severity, missing title or
 * explanation, and non-JSON output are still rejected by validateAiValidationOutput.
 */
export function normalizeAiValidationOutput(
  value: unknown,
  input: AiValidationInput,
  maxFindings: number,
  categories: readonly ValidationFindingCategory[] = COBOL_JAVA_CATEGORIES,
): { value: unknown; repairs: string[] } {
  const repairs: string[] = [];
  const note = (message: string) => {
    if (!repairs.includes(message)) repairs.push(message);
  };
  const root: unknown = Array.isArray(value) ? { findings: value } : value;
  if (Array.isArray(value)) note('top-level array wrapped in findings');
  if (!isPlain(root) || !Array.isArray(root.findings)) return { value, repairs };

  const repairLocation = (raw: unknown, files: AiValidationInput['sourceFiles'], label: string) => {
    if (raw === null || raw === undefined) return null;
    if (!isPlain(raw)) return raw;
    const file = files.find((candidate) => candidate.path === raw.file);
    const start = raw.startLine;
    const end = raw.endLine;
    if (!file || !Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 1) {
      note(`${label} dropped: does not match a file sent to the model`);
      return null;
    }
    if ((start as number) > file.lineCount) {
      note(`${label} dropped: starts past the end of the file`);
      return null;
    }
    let endLine = end as number;
    if (endLine > file.lineCount) {
      note(`${label} end clamped to the last line`);
      endLine = file.lineCount;
    }
    if (endLine < (start as number)) {
      note(`${label} dropped: ends before it starts`);
      return null;
    }
    return { file: file.path, startLine: start, endLine };
  };

  const findings = root.findings.slice(0, maxFindings).map((item) => {
    if (!isPlain(item)) return item;
    const out: Plain = {};
    for (const key of FINDING_KEYS) if (key in item) out[key] = item[key];
    for (const key of Object.keys(item)) if (!(FINDING_KEYS as readonly string[]).includes(key)) note('unexpected keys dropped');
    for (const key of NULLABLE_KEYS) {
      if (out[key] === undefined) {
        out[key] = null;
        note('missing nullable fields set to null');
      }
    }
    if (typeof out.category === 'string' && !categories.includes(out.category as ValidationFindingCategory)) {
      note('unknown category mapped to OTHER');
      out.category = ValidationFindingCategory.OTHER;
    }
    for (const key of ['expectedBehavior', 'actualBehavior', 'suggestion'] as const) {
      if (typeof out[key] === 'string' && (out[key] as string).trim() === '') out[key] = null;
    }
    if (typeof out.title === 'string' && out.title.length > 300) out.title = out.title.slice(0, 300);
    if (typeof out.explanation === 'string' && out.explanation.length > 4000) out.explanation = out.explanation.slice(0, 4000);
    out.sourceLocation = repairLocation(out.sourceLocation, input.sourceFiles, 'sourceLocation');
    out.targetLocation = repairLocation(out.targetLocation, input.targetFiles, 'targetLocation');
    if (typeof out.confidence === 'number' && (out.confidence < 0 || out.confidence > 1)) {
      note('out-of-range confidence set to null');
      out.confidence = null;
    }
    return out;
  });
  if (root.findings.length > findings.length) note(`findings cut to the first ${maxFindings}`);
  const extra = Object.keys(root).filter((key) => key !== 'findings');
  if (extra.length) note('unexpected top-level keys dropped');
  return { value: { findings }, repairs };
}
