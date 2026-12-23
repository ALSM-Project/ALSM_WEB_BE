import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiSecurityGatewayService } from '../src/modules/validation/application/ai-security-gateway.service';
import { ExecuteAiValidationService } from '../src/modules/validation/application/execute-ai-validation.service';
import { AiValidationRuntimeGuard } from '../src/modules/validation/application/ai-validation-runtime.guard';
import { BuildValidationContextService } from '../src/modules/validation/application/build-validation-context.service';
import { PrepareAiValidationContextService } from '../src/modules/validation/application/prepare-ai-validation-context.service';
import { ReconcileValidationRunService } from '../src/modules/validation/application/reconcile-validation-run.service';
import { AiValidatorError } from '../src/modules/validation/domain/ai-validator.error';
import { AiValidatorPort } from '../src/modules/validation/domain/ai-validator.port';
import { ValidationExecutionError } from '../src/modules/validation/domain/validation-execution.error';
import { ValidationFindingRepository } from '../src/modules/validation/domain/validation-finding.repository';
import {
  ValidationFindingCategory,
  ValidationFindingSeverity,
  ValidationFindingSource,
  ValidationFindingStatus,
} from '../src/modules/validation/domain/validation-finding.types';
import { ValidationRunRepository } from '../src/modules/validation/domain/validation-run.repository';
import { ValidationRunStatus } from '../src/modules/validation/domain/validation-run.types';
import { ConversionType } from '../src/modules/projects/domain/project.types';
import { ValidationExecutionOutcome } from '../src/modules/validation/domain/validation-execution-metadata';
import { withAiResponseMetadata } from '../src/modules/validation/domain/ai-response-metadata';
import { AiOutboundAccountingService } from '../src/modules/validation/infrastructure/ai-outbound-accounting.service';

describe('ExecuteAiValidationService', () => {
  const buildContext = { execute: jest.fn() };
  const prepareContext = { execute: jest.fn() };
  const runtimeGuard = { assertAvailable: jest.fn() };
  const reconcileRun = { execute: jest.fn() };
  const validator = { getMetadata: jest.fn(), validate: jest.fn() };
  const validationRuns = {
    findById: jest.fn(),
    markResultsPersisted: jest.fn(),
    claimProviderExecution: jest.fn(),
    findReusableByContentHash: jest.fn(),
  };
  const validationFindings = {
    countByRun: jest.fn(),
    upsertManyForRun: jest.fn(),
    listByRun: jest.fn(),
  };
  const bmsAiValidator = {
    validate: jest.fn(),
  };
  const makeService = (gateway?: AiSecurityGatewayService) => new ExecuteAiValidationService(
    buildContext as unknown as BuildValidationContextService,
    prepareContext as unknown as PrepareAiValidationContextService,
    runtimeGuard as unknown as AiValidationRuntimeGuard,
    reconcileRun as unknown as ReconcileValidationRunService,
    bmsAiValidator as unknown as AiValidatorPort,
    validator as unknown as AiValidatorPort,
    validationRuns as unknown as ValidationRunRepository,
    validationFindings as unknown as ValidationFindingRepository,
    gateway,
  );
  const service = makeService();

  function makeRateLimitedGateway() {
    return new AiSecurityGatewayService(
      new ConfigService({ AI_RATE_LIMIT_MAX_PER_MIN: 1 }),
      runtimeGuard as unknown as AiValidationRuntimeGuard,
      prepareContext as unknown as PrepareAiValidationContextService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }
  function mockedOutbound(permits: Array<[number, number]>) {
    const config = new ConfigService({
      AI_RATE_LIMIT_MAX_PER_MIN: 1,
      AI_APPROVED_PROVIDER_PROFILE: JSON.stringify({ provider: 'openai', model: 'test-model', project: 'qa',
        approvalReference: 'synthetic', dataRegion: 'local', retentionPolicyReference: 'synthetic',
        projectRpm: 40, modelRpm: 40, inputTpm: 50000, concurrency: 2, maxOutputTokens: 100,
        globalDailyMicroUsd: 10000, orgDailyMicroUsd: 10000, inputMicroUsdPerMillion: 1000,
        outputMicroUsdPerMillion: 1000 }),
    });
    const collection = { insertOne: jest.fn().mockResolvedValue({}), updateOne: jest.fn().mockResolvedValue({}) };
    const accounting = new AiOutboundAccountingService(config, { collection: () => collection } as never);
    const redis = {
      eval: jest.fn(async (script: string) => script.includes('return {1, now}')
        ? permits.shift() : 1),
      zrem: jest.fn().mockResolvedValue(1),
      pttl: jest.fn().mockResolvedValue(-2),
    };
    jest.spyOn(accounting as never as { client(): unknown }, 'client').mockReturnValue(redis);
    const wire = jest.fn().mockResolvedValue(new Response('{}'));
    validator.validate.mockImplementation(async () => {
      await accounting.send('openai', 'test-model', { body: '{}' }, wire);
      return { findings: [finding] };
    });
    return wire;
  }
  const input = {
    validationRunId: 'run-1',
    organizationId: 'org-1',
    projectId: 'project-1',
    conversionJobId: 'job-1',
  };
  const run = {
    id: 'run-1',
    organizationId: 'org-1',
    projectId: 'project-1',
    conversionJobId: 'job-1',
    screenId: 'screen-1',
    status: ValidationRunStatus.PROCESSING,
    ruleValidationEnabled: false,
    aiValidationEnabled: true,
    findingCount: 0,
    provider: 'openai',
    model: 'test-model',
    promptVersion: 'semantic-cobol-java-v1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const context = {
    organizationId: 'org-1',
    projectId: 'project-1',
    conversionJobId: 'job-1',
    screenId: 'screen-1',
    conversionType: ConversionType.COBOL_TO_JAVA,
    sourceFiles: [{ path: 'PROGRAM.cob', content: 'IDENTIFICATION DIVISION.' }],
    targetFiles: [{ path: 'Program.java', content: 'class Program {}' }],
  };
  const prepared = {
    input: {
      conversionJobId: 'job-1',
      sourceFiles: [{ path: 'PROGRAM.cob', content: '1 | IDENTIFICATION DIVISION.', lineCount: 1 }],
      targetFiles: [{ path: 'Program.java', content: '1 | class Program {}', lineCount: 1 }],
    },
    redactionCount: 1,
    selectedFileCount: 2,
    inputCharacterCount: 60,
  };
  const finding = {
    category: ValidationFindingCategory.LOGIC_MISMATCH,
    severity: ValidationFindingSeverity.HIGH,
    title: 'Branch differs',
    explanation: 'The generated branch differs from the source behavior.',
    sourceLocation: { file: 'PROGRAM.cob', startLine: 1, endLine: 1 },
    confidence: 0.8,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    validationRuns.findById.mockResolvedValue(run);
    validationRuns.claimProviderExecution.mockResolvedValue(true);
    validationFindings.countByRun.mockResolvedValue(0);
    buildContext.execute.mockResolvedValue(context);
    prepareContext.execute.mockReturnValue(prepared);
    runtimeGuard.assertAvailable.mockReturnValue({
      provider: 'openai',
      model: 'test-model',
      promptVersion: 'semantic-cobol-java-v1',
    });
    validator.validate.mockResolvedValue({ findings: [finding] });
    validationFindings.upsertManyForRun.mockResolvedValue(undefined);
    validationRuns.markResultsPersisted.mockResolvedValue(true);
    reconcileRun.execute.mockResolvedValue(1);
    validationRuns.findReusableByContentHash.mockResolvedValue(null);
  });

  it('uses the existing run and persists deterministic application-owned fingerprints', async () => {
    await expect(service.execute(input)).resolves.toEqual({
      validationRunId: 'run-1',
      findingCount: 1,
    });

    expect(validationRuns.findById).toHaveBeenCalledWith('run-1', 'project-1', 'org-1');
    expect(validationFindings.upsertManyForRun).toHaveBeenCalledWith([
      expect.objectContaining({
        validationRunId: 'run-1',
        source: ValidationFindingSource.AI,
        status: ValidationFindingStatus.PENDING,
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ]);
    expect(validationRuns.markResultsPersisted).toHaveBeenCalledWith(
      'run-1',
      'project-1',
      'org-1',
      expect.objectContaining({ findingCount: 1, resultsPersistedAt: expect.any(Date) }),
    );
    expect(reconcileRun.execute).toHaveBeenCalledWith(
      expect.objectContaining({ expectedFindingCount: 1, resultsPersistedAt: expect.any(Date) }),
    );
  });

  it('prevents provider replay when a previous execution was already claimed', async () => {
    validationRuns.claimProviderExecution.mockResolvedValue(false);
    await expect(service.execute(input)).rejects.toMatchObject({
      code: 'VALIDATION_PROVIDER_EXECUTION_UNCONFIRMED',
      retryable: false,
    });
    expect(validator.validate).not.toHaveBeenCalled();
    expect(bmsAiValidator.validate).not.toHaveBeenCalled();
  });

  it('only charges provider execution and leaves a throttled run unclaimed until the next window', async () => {
    const gateway = makeRateLimitedGateway();
    const limitedService = makeService(gateway);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100_000);
    const wire = mockedOutbound([[1, 100_000], [0, 60_000], [1, 160_000]]);
    const nextRun = { ...run, id: 'run-2' };
    const nextInput = { ...input, validationRunId: nextRun.id };
    try {
      await gateway.assertPolicy({
        organizationId: run.organizationId,
        conversionType: context.conversionType,
        operation: 'COBOL_VALIDATION',
      });
      await limitedService.execute(input);
      validationRuns.findById.mockResolvedValue(nextRun);

      await expect(limitedService.execute(nextInput)).rejects.toMatchObject({
        code: 'AI_RATE_LIMIT_EXCEEDED',
        retryAt: 160_000,
      });
      expect(validationRuns.claimProviderExecution).toHaveBeenCalledTimes(1);
      expect(wire).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(160_000);
      await expect(limitedService.execute(nextInput)).resolves.toMatchObject({
        validationRunId: 'run-2',
      });
      expect(validationRuns.claimProviderExecution).toHaveBeenLastCalledWith(
        'run-2', 'project-1', 'org-1',
      );
      expect(wire).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('returns the reserved slot when execution was already claimed', async () => {
    const limitedService = makeService(makeRateLimitedGateway());
    const wire = mockedOutbound([[1, 100_000], [1, 100_010]]);
    validationRuns.claimProviderExecution.mockResolvedValueOnce(false);

    await expect(limitedService.execute(input)).rejects.toMatchObject({
      code: 'VALIDATION_PROVIDER_EXECUTION_UNCONFIRMED',
    });
    expect(wire).not.toHaveBeenCalled();

    await expect(limitedService.execute(input)).resolves.toMatchObject({ validationRunId: 'run-1' });
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it('deduplicates normalized findings before idempotent persistence', async () => {
    validator.validate.mockResolvedValue({
      findings: [finding, { ...finding, title: '  BRANCH   DIFFERS ' }],
    });

    await service.execute(input);

    expect(validationFindings.upsertManyForRun.mock.calls[0][0]).toHaveLength(1);
  });

  it('sends exactly the prepared context to BMS instead of raw artifacts', async () => {
    buildContext.execute.mockResolvedValue({
      ...context,
      conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
    });
    validationRuns.findById.mockResolvedValue({ ...run, promptVersion: 'semantic-bms-react-v1' });
    runtimeGuard.assertAvailable.mockReturnValue({
      provider: run.provider,
      model: run.model,
      promptVersion: 'semantic-bms-react-v1',
    });
    bmsAiValidator.validate.mockResolvedValue({ findings: [] });
    await service.execute(input);
    expect(bmsAiValidator.validate).toHaveBeenCalledWith(prepared.input);
    expect(validator.validate).not.toHaveBeenCalled();
  });

  it('persists BMS heuristic attribution without inventing model confidence', async () => {
    buildContext.execute.mockResolvedValue({
      ...context,
      conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
    });
    validationRuns.findById.mockResolvedValue({ ...run, promptVersion: 'semantic-bms-react-v1' });
    runtimeGuard.assertAvailable.mockReturnValue({
      provider: run.provider,
      model: run.model,
      promptVersion: 'semantic-bms-react-v1',
    });
    bmsAiValidator.validate.mockResolvedValue({
      findings: [
        {
          ...finding,
          category: ValidationFindingCategory.ATTRIBUTE_MISMATCH,
          title: '[ATTRIBUTE_MISMATCH] NUMERIC_INPUT',
          fieldName: 'NUMERIC_INPUT',
          confidence: undefined,
        },
      ],
      execution: {
        outcome: ValidationExecutionOutcome.HEURISTIC_FALLBACK,
        provider: 'heuristic-fallback',
        model: 'heuristic-rules-v1',
        providerFailureCode: 'AI_PROVIDER_RESPONSE_INVALID',
      },
    });
    await service.execute(input);
    expect(validationFindings.upsertManyForRun).toHaveBeenCalledWith([
      expect.objectContaining({
        source: ValidationFindingSource.RULE,
        modelProvider: 'heuristic-fallback',
        modelName: 'heuristic-rules-v1',
        fieldName: 'NUMERIC_INPUT',
        confidence: undefined,
        status: ValidationFindingStatus.PENDING,
      }),
    ]);
    expect(validationRuns.markResultsPersisted).toHaveBeenCalledWith(
      'run-1',
      'project-1',
      'org-1',
      expect.objectContaining({
        executionOutcome: 'HEURISTIC_FALLBACK',
        resultProvider: 'heuristic-fallback',
        resultModel: 'heuristic-rules-v1',
        providerFailureCode: 'AI_PROVIDER_RESPONSE_INVALID',
      }),
    );
    expect(reconcileRun.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'openai',
        model: 'test-model',
        executionOutcome: 'HEURISTIC_FALLBACK',
      }),
    );
  });

  it('persists zero-finding fallback evidence and reconciles without another provider call', async () => {
    buildContext.execute.mockResolvedValue({
      ...context,
      conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
    });
    validationRuns.findById.mockResolvedValue({ ...run, promptVersion: 'semantic-bms-react-v1' });
    runtimeGuard.assertAvailable.mockReturnValue({
      provider: run.provider,
      model: run.model,
      promptVersion: 'semantic-bms-react-v1',
    });
    bmsAiValidator.validate.mockResolvedValue({
      findings: [],
      execution: {
        outcome: ValidationExecutionOutcome.HEURISTIC_FALLBACK,
        provider: 'heuristic-fallback',
        model: 'heuristic-rules-v1',
        providerFailureCode: 'AI_PROVIDER_TIMEOUT',
      },
    });
    reconcileRun.execute.mockRejectedValueOnce(new Error('persistence unavailable'));
    await expect(service.execute(input)).rejects.toMatchObject({ retryable: true });
    const persisted = reconcileRun.execute.mock.calls[0][0];
    expect(persisted).toMatchObject({
      expectedFindingCount: 0,
      executionOutcome: 'HEURISTIC_FALLBACK',
      providerFailureCode: 'AI_PROVIDER_TIMEOUT',
    });
    validationRuns.findById.mockResolvedValue(persisted);
    runtimeGuard.assertAvailable.mockImplementation(() => {
      throw new Error('provider config changed');
    });
    reconcileRun.execute.mockResolvedValueOnce(0);
    await expect(service.execute(input)).resolves.toMatchObject({ findingCount: 0 });
    expect(bmsAiValidator.validate).toHaveBeenCalledTimes(1);
    expect(validator.validate).not.toHaveBeenCalled();
  });

  it('retains only response-reported Gemini identity on the run and findings', async () => {
    validator.validate.mockResolvedValue(
      withAiResponseMetadata({ findings: [finding] }, 'test-model', 'gemini-observed-v1'),
    );
    await service.execute(input);
    expect(validationFindings.upsertManyForRun).toHaveBeenCalledWith([
      expect.objectContaining({ modelName: 'test-model', modelVersion: 'gemini-observed-v1' }),
    ]);
    expect(validationRuns.markResultsPersisted).toHaveBeenCalledWith(
      'run-1',
      'project-1',
      'org-1',
      expect.objectContaining({
        executionOutcome: 'AI_COMPLETED',
        resultModel: 'test-model',
        modelVersion: 'gemini-observed-v1',
      }),
    );
  });

  it.each(['provider', 'model', 'promptVersion'] as const)(
    'rejects queued BMS %s drift before provider execution',
    async (key) => {
      buildContext.execute.mockResolvedValue({
        ...context,
        conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
      });
      validationRuns.findById.mockResolvedValue({ ...run, promptVersion: 'semantic-bms-react-v1' });
      runtimeGuard.assertAvailable.mockReturnValue({
        provider: run.provider,
        model: run.model,
        promptVersion: 'semantic-bms-react-v1',
        [key]: 'changed',
      });
      await expect(service.execute(input)).rejects.toMatchObject({
        code: 'VALIDATION_AI_CONFIGURATION_CHANGED',
        retryable: false,
      });
      expect(bmsAiValidator.validate).not.toHaveBeenCalled();
      expect(validator.validate).not.toHaveBeenCalled();
    },
  );

  it('marks zero-finding provider output as persisted before completion', async () => {
    validator.validate.mockResolvedValue({ findings: [] });
    reconcileRun.execute.mockResolvedValue(0);

    await expect(service.execute(input)).resolves.toEqual({
      validationRunId: 'run-1',
      findingCount: 0,
    });
    expect(validationFindings.upsertManyForRun).toHaveBeenCalledWith([]);
    expect(validationRuns.markResultsPersisted).toHaveBeenCalledWith(
      'run-1',
      'project-1',
      'org-1',
      expect.objectContaining({ findingCount: 0, resultsPersistedAt: expect.any(Date) }),
    );
  });

  it('reconciles an already-persisted result without another provider call', async () => {
    validationRuns.findById.mockResolvedValue({
      ...run,
      findingCount: 1,
      expectedFindingCount: 1,
      resultsPersistedAt: new Date(),
    });

    await service.execute(input);

    expect(buildContext.execute).not.toHaveBeenCalled();
    expect(validator.validate).not.toHaveBeenCalled();
    expect(reconcileRun.execute).toHaveBeenCalledTimes(1);
  });

  it('fails closed when findings exist without a result-persistence marker', async () => {
    validationFindings.countByRun.mockResolvedValue(1);

    await expect(service.execute(input)).rejects.toMatchObject({
      code: 'VALIDATION_RESULT_PERSISTENCE_AMBIGUOUS',
      retryable: false,
    });
    expect(validator.validate).not.toHaveBeenCalled();
  });

  it('fails closed when the result marker loses its PROCESSING compare-and-set', async () => {
    validationRuns.markResultsPersisted.mockResolvedValue(false);

    await expect(service.execute(input)).rejects.toMatchObject({
      code: 'VALIDATION_RUN_STATE_CONFLICT',
      retryable: false,
    });
    expect(reconcileRun.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['AI_PROVIDER_TIMEOUT', false],
    ['AI_PROVIDER_RESPONSE_INVALID', false],
    ['AI_PROVIDER_AUTHENTICATION_FAILED', false],
  ])('classifies provider error %s with retryable=%s', async (code, retryable) => {
    validator.validate.mockRejectedValue(new AiValidatorError(code, 'safe provider failure'));

    await expect(service.execute(input)).rejects.toMatchObject({ code, retryable });
  });

  it('rejects execution when AI becomes disabled after queueing', async () => {
    runtimeGuard.assertAvailable.mockImplementation(() => {
      throw new ServiceUnavailableException({
        code: 'VALIDATION_AI_DISABLED',
        message: 'AI validation is disabled',
      });
    });

    await expect(service.execute(input)).rejects.toMatchObject({
      code: 'VALIDATION_AI_DISABLED',
      retryable: false,
    });
    expect(validator.validate).not.toHaveBeenCalled();
  });

  it('sanitizes an unknown persistence failure as retryable', async () => {
    validationFindings.upsertManyForRun.mockRejectedValue(new Error('mongodb://secret-host'));

    await expect(service.execute(input)).rejects.toEqual(
      new ValidationExecutionError(
        'VALIDATION_EXECUTION_TRANSIENT_FAILURE',
        'AI validation could not be completed',
        true,
      ),
    );
  });

  describe('content-hash cache', () => {
    const earlier = {
      ...run,
      id: 'run-old',
      conversionJobId: 'job-old',
      status: ValidationRunStatus.COMPLETED,
      resultProvider: 'openai',
      resultModel: 'test-model',
    };
    const storedFinding = {
      ...finding,
      id: 'f-1',
      organizationId: 'org-1',
      projectId: 'project-1',
      conversionJobId: 'job-old',
      validationRunId: 'run-old',
      status: ValidationFindingStatus.RESOLVED,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('stores the content hash and calls the AI when nothing identical was analysed before', async () => {
      await service.execute(input);

      expect(validator.validate).toHaveBeenCalledTimes(1);
      expect(validationRuns.findReusableByContentHash).toHaveBeenCalledWith(
        'org-1',
        expect.stringMatching(/^[a-f0-9]{64}$/),
        { provider: 'openai', model: 'test-model', promptVersion: 'semantic-cobol-java-v1' },
      );
      const persisted = validationRuns.markResultsPersisted.mock.calls[0][3];
      expect(persisted.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(persisted.reusedFromRunId).toBeUndefined();
    });

    it('copies findings from an identical earlier run without calling the AI or the provider quota', async () => {
      validationRuns.findReusableByContentHash.mockResolvedValue(earlier);
      validationFindings.listByRun.mockResolvedValue([storedFinding]);

      await expect(service.execute(input)).resolves.toEqual({ validationRunId: 'run-1', findingCount: 1 });

      expect(validator.validate).not.toHaveBeenCalled();
      expect(validationRuns.claimProviderExecution).not.toHaveBeenCalled();
      expect(validationFindings.upsertManyForRun).toHaveBeenCalledWith([
        expect.objectContaining({
          validationRunId: 'run-1',
          conversionJobId: 'job-1',
          title: 'Branch differs',
          // a copied finding starts unreviewed: the earlier reviewer's decision is not inherited
          status: ValidationFindingStatus.PENDING,
        }),
      ]);
      expect(validationRuns.markResultsPersisted.mock.calls[0][3]).toEqual(
        expect.objectContaining({ reusedFromRunId: 'run-old', contentHash: expect.any(String) }),
      );
    });

    it('does not depend on the conversion job id, only on the content sent', async () => {
      await service.execute(input);
      const first = validationRuns.findReusableByContentHash.mock.calls[0][1];

      prepareContext.execute.mockReturnValue({
        ...prepared,
        input: { ...prepared.input, conversionJobId: 'another-job' },
      });
      await service.execute(input);
      expect(validationRuns.findReusableByContentHash.mock.calls[1][1]).toBe(first);

      prepareContext.execute.mockReturnValue({
        ...prepared,
        input: {
          ...prepared.input,
          targetFiles: [{ path: 'Program.java', content: '1 | class Program { int x; }', lineCount: 1 }],
        },
      });
      await service.execute(input);
      expect(validationRuns.findReusableByContentHash.mock.calls[2][1]).not.toBe(first);
    });

    it('falls back to the AI when the cache lookup fails', async () => {
      validationRuns.findReusableByContentHash.mockRejectedValue(new Error('mongo down'));
      await expect(service.execute(input)).resolves.toEqual({ validationRunId: 'run-1', findingCount: 1 });
      expect(validator.validate).toHaveBeenCalledTimes(1);
    });
  });
});
