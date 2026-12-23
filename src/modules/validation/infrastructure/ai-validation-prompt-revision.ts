import { createHash } from 'node:crypto';
import { ConversionType } from '../../projects/domain/project.types';
import { buildAiValidationPrompt, SEMANTIC_COBOL_JAVA_PROMPT_VERSION } from './ai-validation.prompt';
import { buildBmsAiValidationPrompt } from './bms-ai-validation.prompt';

const cache = new Map<ConversionType, string>();

/**
 * A fingerprint of the prompt's instruction text. The prompt version name is not bumped on every wording
 * change, so cached results are keyed by this too: editing the prompt invalidates them automatically.
 */
export function aiPromptRevision(conversionType: ConversionType): string {
  const known = cache.get(conversionType);
  if (known) return known;
  let text: string;
  if (conversionType === ConversionType.COBOL_TO_JAVA) {
    text = buildAiValidationPrompt(
      { conversionJobId: '', sourceFiles: [], targetFiles: [] },
      SEMANTIC_COBOL_JAVA_PROMPT_VERSION,
    ).instructions;
  } else {
    const prompt = buildBmsAiValidationPrompt([], []);
    text = prompt.systemPrompt;
  }
  const revision = createHash('sha256').update(text).digest('hex').slice(0, 16);
  cache.set(conversionType, revision);
  return revision;
}
