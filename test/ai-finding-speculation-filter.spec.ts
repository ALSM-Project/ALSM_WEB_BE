import { dropSpeculativeFindings } from '../src/modules/validation/infrastructure/ai-validation-output.validator';
import { AiValidationFindingDraft } from '../src/modules/validation/domain/ai-validator.port';
import {
  ValidationFindingCategory,
  ValidationFindingSeverity,
} from '../src/modules/validation/domain/validation-finding.types';

const loc = { file: 'a.cbl', startLine: 1, endLine: 2 };
function draft(over: Partial<AiValidationFindingDraft> = {}): AiValidationFindingDraft {
  return {
    category: ValidationFindingCategory.LOGIC_MISMATCH,
    severity: ValidationFindingSeverity.HIGH,
    title: 'IF branch is inverted',
    explanation: 'COBOL line 10 tests = 0 but the Java at line 55 tests != 0.',
    sourceLocation: loc,
    targetLocation: loc,
    confidence: 0.9,
    ...over,
  };
}

describe('dropSpeculativeFindings', () => {
  it('keeps a finding that cites lines and states a concrete difference', () => {
    expect(dropSpeculativeFindings([draft()])).toHaveLength(1);
  });

  it.each([
    'Java concatenates without a space, which is equivalent to the COBOL DISPLAY.',
    'Java line 881 matches COBOL behavior here.',
    'The Java does the same: it behaves the same as the paragraph.',
  ])('drops a finding whose own text says the Java is right: %s', (explanation) => {
    expect(dropSpeculativeFindings([draft({ explanation })])).toHaveLength(0);
  });

  it('drops a finding whose actual behavior says the two are equivalent', () => {
    expect(dropSpeculativeFindings([draft({ actualBehavior: 'The Java is equivalent to the COBOL.' })])).toHaveLength(0);
  });

  it('drops a low-confidence guess', () => {
    expect(dropSpeculativeFindings([draft({ confidence: 0.5 })])).toHaveLength(0);
  });

  it('keeps a finding without confidence (advisory field absent)', () => {
    expect(dropSpeculativeFindings([draft({ confidence: undefined })])).toHaveLength(1);
  });

  it.each([
    'The rounding may differ for large values.',
    'This could truncate the key.',
    'The status is not visible in the snippet.',
    'It appears to skip the second READ.',
    'If the file is empty the loop might not end.',
  ])('drops a hedged explanation: %s', (explanation) => {
    expect(dropSpeculativeFindings([draft({ explanation })])).toHaveLength(0);
  });

  it('drops a finding that cites neither COBOL nor Java lines', () => {
    expect(
      dropSpeculativeFindings([draft({ sourceLocation: undefined, targetLocation: undefined })]),
    ).toHaveLength(0);
  });

  it('drops generic "verify ..." remarks and POTENTIAL_BEHAVIOR_CHANGE', () => {
    expect(dropSpeculativeFindings([draft({ title: 'Verify the encoding of the output file' })])).toHaveLength(0);
    expect(
      dropSpeculativeFindings([draft({ category: ValidationFindingCategory.POTENTIAL_BEHAVIOR_CHANGE })]),
    ).toHaveLength(0);
  });
});

import { aiPromptRevision } from '../src/modules/validation/infrastructure/ai-validation-prompt-revision';
import { ConversionType } from '../src/modules/projects/domain/project.types';

describe('aiPromptRevision', () => {
  it('is a stable fingerprint of the prompt text, one per conversion type', () => {
    const cobol = aiPromptRevision(ConversionType.COBOL_TO_JAVA);
    expect(cobol).toMatch(/^[a-f0-9]{16}$/);
    expect(aiPromptRevision(ConversionType.COBOL_TO_JAVA)).toBe(cobol);
    expect(aiPromptRevision(ConversionType.BMS_DSPF_TO_REACT)).not.toBe(cobol);
  });
});
