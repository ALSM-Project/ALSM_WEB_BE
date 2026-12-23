import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AiValidationInput,
  AiValidationResult,
  AiValidatorMetadata,
  AiValidatorPort,
} from '../domain/ai-validator.port';
import {
  buildAiValidationJsonSchema,
  normalizeAiValidationOutput,
  validateAiValidationOutput,
} from './ai-validation-output.validator';
import { buildAiValidationPrompt, SEMANTIC_COBOL_JAVA_PROMPT_VERSION } from './ai-validation.prompt';
import { ValidationExecutionOutcome } from '../domain/validation-execution-metadata';
import { OpenAiResponsesClient } from './openai-responses.client';

@Injectable()
export class OpenAiValidatorAdapter implements AiValidatorPort {
  private readonly logger = new Logger(OpenAiValidatorAdapter.name);

  constructor(
    private readonly config: ConfigService,
    @Optional()
    private readonly openAiClient: OpenAiResponsesClient = new OpenAiResponsesClient(config),
  ) {}

  getMetadata(): AiValidatorMetadata {
    return {
      provider: 'openai',
      model: this.config.getOrThrow<string>('OPENAI_MODEL'),
      promptVersion: SEMANTIC_COBOL_JAVA_PROMPT_VERSION,
    };
  }

  async validate(input: AiValidationInput): Promise<AiValidationResult> {
    const metadata = this.getMetadata();
    const configuredMax = this.config.getOrThrow<number>('AI_MAX_FINDINGS');
    const maxFindings = Math.min(Math.max(1, configuredMax), 8);
    const prompt = buildAiValidationPrompt(input, metadata.promptVersion);
    // The answer is checked inside the model loop: a model that returns a malformed or schema-invalid answer
    // makes the client try the next model of the pool instead of ending the run on heuristics.
    const { output: checked, model: usedModel } = await this.openAiClient.generateJson(
      {
        model: metadata.model,
        usePool: true,
        instructions: prompt.instructions,
        input: prompt.input,
        schemaName: 'alsm_semantic_validation_findings',
        schema: buildAiValidationJsonSchema(maxFindings),
      },
      (raw) => {
        const normalized = normalizeAiValidationOutput(raw, input, maxFindings);
        return {
          repairs: normalized.repairs,
          findings: validateAiValidationOutput(normalized.value, input, maxFindings),
        };
      },
    );

    if (checked.repairs.length > 0) {
      this.logger.warn(`AI validation output repaired before validation: ${checked.repairs.join('; ')}`);
    }
    return {
      findings: checked.findings,
      // The model that really answered: with OPENAI_MODEL_POOL this can differ from the configured one.
      execution: {
        outcome: ValidationExecutionOutcome.AI_COMPLETED,
        provider: metadata.provider,
        model: typeof usedModel === 'string' && usedModel ? usedModel : metadata.model,
      },
    };
  }
}
