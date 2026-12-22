import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AiValidationInput,
  AiValidationResult,
  AiValidatorMetadata,
  AiValidatorPort,
} from '../domain/ai-validator.port';
import {
  buildAiValidationJsonSchema,
  validateAiValidationOutput,
} from './ai-validation-output.validator';
import { buildAiValidationPrompt, SEMANTIC_COBOL_JAVA_PROMPT_VERSION } from './ai-validation.prompt';
import { OpenAiResponsesClient } from './openai-responses.client';

@Injectable()
export class OpenAiValidatorAdapter implements AiValidatorPort {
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
    const { output } = await this.openAiClient.generateJson({
      model: metadata.model,
      instructions: prompt.instructions,
      input: prompt.input,
      schemaName: 'alsm_semantic_validation_findings',
      schema: buildAiValidationJsonSchema(maxFindings),
    });

    return { findings: validateAiValidationOutput(output, input, maxFindings) };
  }
}
