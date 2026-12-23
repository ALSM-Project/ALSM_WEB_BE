import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import { environmentValidationSchema } from '../src/config/environment.validation';
import { ConversionWorkerRunner } from '../src/modules/conversions/infrastructure/conversion-worker.runner';
import {
  ConversionEnginePort,
  ConversionEngineOutput,
  ConversionJobRepository,
  ConversionQueuePort,
} from '../src/modules/conversions/domain/conversion-job.types';
import { ScreenRepository, ScreenStatus } from '../src/modules/screens/domain/screen.types';
import { ConversionQueuePayload } from '../src/modules/conversions/infrastructure/bullmq-conversion.queue';

type Processor = (job: {
  id?: string;
  data: ConversionQueuePayload;
  attemptsMade?: number;
  opts?: { attempts?: number };
}) => Promise<void>;
let capturedProcessor: Processor | undefined;

jest.mock('bullmq', () => ({
  UnrecoverableError: jest.requireActual('bullmq').UnrecoverableError,
  Worker: jest.fn().mockImplementation((_name: string, processor: Processor) => {
    capturedProcessor = processor;
    return { close: jest.fn(), on: jest.fn() };
  }),
}));

describe('ConversionWorkerRunner', () => {
  const jobs = {
    markProcessing: jest.fn(),
    listDeliveryRecoveryCandidates: jest.fn().mockResolvedValue([]),
    markUndeliveredFailed: jest.fn(),
    markFailed: jest.fn(),
    markCompleted: jest.fn(),
    renewProcessingLease: jest.fn(),
    releaseProcessingForRetry: jest.fn(),
    findByIdAnyOrganization: jest.fn(),
    markAbandonedFailed: jest.fn(),
    listByScreen: jest.fn(),
  };
  const queue = { deliveryState: jest.fn() };
  const engine = { execute: jest.fn(), executeBatch: jest.fn() };
  const screens = { updateStatus: jest.fn(), listStuckProcessing: jest.fn().mockResolvedValue([]) };
  const enabledValues: Record<string, unknown> = {
    CONVERSION_WORKER_ENABLED: true,
    REDIS_HOST: 'localhost',
    REDIS_PORT: 6379,
  };
  const enabledConfig = {
    get: jest.fn((key: string) => enabledValues[key]),
    getOrThrow: jest.fn((key: string) => enabledValues[key]),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    capturedProcessor = undefined;
    jobs.markFailed.mockResolvedValue(true);
    jobs.markCompleted.mockResolvedValue({ id: '0123456789abcdef01234567' });
    jobs.releaseProcessingForRetry.mockResolvedValue(true);
    jobs.findByIdAnyOrganization.mockResolvedValue({ status: 'CANCELLED' });
    jobs.listByScreen.mockResolvedValue([]);
    screens.listStuckProcessing.mockResolvedValue([]);
  });

  function runner() {
    return new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
  }

  it.each([-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid generation %s before Mongo access',
    async (executionGeneration) => {
      const worker = runner();
      worker.start();
      await expect(
        capturedProcessor!({
          data: { conversionJobId: '0123456789abcdef01234567', executionGeneration },
        }),
      ).rejects.toThrow('Invalid conversion queue payload');
      expect(jobs.markProcessing).not.toHaveBeenCalled();
      await worker.onModuleDestroy();
    },
  );

  it('accepts a batch of 25 programs but rejects one over the batch limit', async () => {
    const id = (n: number) => n.toString(16).padStart(24, '0');
    const batch = (count: number) => ({
      deliveries: Array.from({ length: count }, (_, n) => ({ conversionJobId: id(n + 1) })),
    });
    const worker = runner();
    worker.start();
    jobs.markProcessing.mockResolvedValue(null);
    jobs.findByIdAnyOrganization.mockResolvedValue(null);
    await expect(capturedProcessor!({ id: 'b', data: batch(51) })).rejects.toThrow(
      'Invalid conversion queue payload',
    );
    // 25 is a valid delivery: it gets as far as looking the jobs up instead of failing validation.
    await capturedProcessor!({ id: 'b', data: batch(25) }).catch((error: Error) => {
      expect(error.message).not.toBe('Invalid conversion queue payload');
    });
    expect(jobs.markProcessing).toHaveBeenCalled();
    await worker.onModuleDestroy();
  });

  it('rejects malformed IDs and missing records without executing the engine', async () => {
    const worker = runner();
    worker.start();
    await expect(capturedProcessor!({ data: { conversionJobId: 'invalid' } })).rejects.toThrow(
      'Invalid conversion queue payload',
    );
    jobs.markProcessing.mockResolvedValue(null);
    jobs.findByIdAnyOrganization.mockResolvedValue(null);
    await expect(
      capturedProcessor!({ data: { conversionJobId: '0123456789abcdef01234567' } }),
    ).rejects.toThrow('record was not found');
    expect(engine.execute).not.toHaveBeenCalled();
    await worker.onModuleDestroy();
  });

  it('ignores an old generation even when the new generation is processing', async () => {
    const worker = runner();
    worker.start();
    jobs.markProcessing.mockResolvedValue(null);
    jobs.findByIdAnyOrganization.mockResolvedValue({
      status: 'PROCESSING',
      executionGeneration: 2,
    });
    await expect(
      capturedProcessor!({
        data: { conversionJobId: '0123456789abcdef01234567', executionGeneration: 1 },
      }),
    ).resolves.toBeUndefined();
    expect(engine.execute).not.toHaveBeenCalled();
    await worker.onModuleDestroy();
  });

  it('does not report screen failure when Mongo rejects a stale lease', async () => {
    const worker = runner();
    jobs.markProcessing.mockResolvedValue({
      id: '0123456789abcdef01234567',
      organizationId: 'org',
      screenId: 'screen',
    });
    jobs.markFailed.mockResolvedValue(false);
    engine.execute.mockRejectedValue(new Error('fixture failure'));
    worker.start();
    await expect(
      capturedProcessor!({
        data: { conversionJobId: '0123456789abcdef01234567' },
        opts: { attempts: 1 },
        attemptsMade: 0,
      }),
    ).rejects.toThrow('fixture failure');
    expect(screens.updateStatus).not.toHaveBeenCalledWith('screen', 'org', ScreenStatus.FAILED);
    await worker.onModuleDestroy();
  });

  it('renews the lease and fences persistence after renewal is lost', async () => {
    jest.useFakeTimers();
    const worker = runner();
    jobs.markProcessing.mockResolvedValue({ id: '0123456789abcdef01234567' });
    jobs.renewProcessingLease.mockResolvedValueOnce(true).mockResolvedValue(false);
    let finish!: (output: { resultReference: string }) => void;
    engine.execute.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    worker.start();
    try {
      const processing = capturedProcessor!({
        data: { conversionJobId: '0123456789abcdef01234567' },
      });
      const rejected = expect(processing).rejects.toThrow('lease was lost');
      await jest.advanceTimersByTimeAsync(20000);
      expect(jobs.renewProcessingLease).toHaveBeenCalledTimes(2);
      finish({ resultReference: 'fixture-only' });
      await rejected;
      expect(jobs.markCompleted).not.toHaveBeenCalled();
      expect(jobs.markFailed).not.toHaveBeenCalled();
      expect(jobs.releaseProcessingForRetry).not.toHaveBeenCalled();
    } finally {
      await worker.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('starts only one worker and closes it on shutdown', async () => {
    const worker = runner();
    worker.start();
    worker.start();
    expect(Worker).toHaveBeenCalledTimes(1);
    await worker.onModuleDestroy();
  });

  describe('concurrency', () => {
    const concurrencyOf = async (value: unknown): Promise<number | undefined> => {
      const previous = enabledValues.CONVERSION_WORKER_CONCURRENCY;
      if (value === undefined) delete enabledValues.CONVERSION_WORKER_CONCURRENCY;
      else enabledValues.CONVERSION_WORKER_CONCURRENCY = value;
      const worker = runner();
      worker.start();
      const options = (Worker as unknown as jest.Mock).mock.calls[0][2] as { concurrency?: number };
      await worker.onModuleDestroy();
      enabledValues.CONVERSION_WORKER_CONCURRENCY = previous;
      return options.concurrency;
    };

    it('runs two tool executions at once by default', async () => {
      expect(await concurrencyOf(undefined)).toBe(2);
    });

    it('takes CONVERSION_WORKER_CONCURRENCY from the configuration', async () => {
      expect(await concurrencyOf(2)).toBe(2);
    });

    it.each([
      [0, 1],
      [50, 8],
      [Number.NaN, 2],
    ])('keeps %s inside the supported range (%s)', async (value, expected) => {
      expect(await concurrencyOf(value)).toBe(expected);
    });

    it('is validated at startup', () => {
      const { error } = environmentValidationSchema.validate(
        { CONVERSION_WORKER_CONCURRENCY: '3' },
        { allowUnknown: true, abortEarly: false },
      );
      expect(error?.details.some((d) => d.path[0] === 'CONVERSION_WORKER_CONCURRENCY')).toBeFalsy();
      expect(
        environmentValidationSchema
          .validate(
            { CONVERSION_WORKER_CONCURRENCY: '0' },
            { allowUnknown: true, abortEarly: false },
          )
          .error?.details.some((d) => d.path[0] === 'CONVERSION_WORKER_CONCURRENCY'),
      ).toBe(true);
    });
  });

  it('completes successful batch members and retries only the unsettled member', async () => {
    const first = '0123456789abcdef01234567';
    const second = '0123456789abcdef01234568';
    jobs.markProcessing.mockImplementation(async (id: string) => ({ id, organizationId: 'org' }));
    engine.executeBatch.mockResolvedValueOnce(
      new Map<string, ConversionEngineOutput | Error>([
        [first, { resultReference: 'first-version' }],
        [second, new Error('program failed')],
      ]),
    );
    const worker = runner();
    worker.start();
    const delivery = {
      id: 'batch-test',
      data: { deliveries: [{ conversionJobId: first }, { conversionJobId: second }] },
      opts: { attempts: 2 },
    };
    await expect(capturedProcessor!({ ...delivery, attemptsMade: 0 })).rejects.toThrow(
      'deliveries failed',
    );
    expect(jobs.markProcessing).toHaveBeenCalledWith(
      first,
      expect.any(String),
      expect.any(Date),
      0,
      'batch-test',
    );
    expect(jobs.markCompleted).toHaveBeenCalledTimes(1);
    expect(jobs.markCompleted.mock.calls[0][0]).toBe(first);
    expect(jobs.releaseProcessingForRetry).toHaveBeenCalledWith(second, expect.any(String));

    jobs.markProcessing.mockImplementation(async (id: string) =>
      id === first ? null : { id, organizationId: 'org' },
    );
    jobs.findByIdAnyOrganization.mockResolvedValue({ status: 'COMPLETED' });
    engine.executeBatch.mockResolvedValueOnce(
      new Map([[second, new Error('program failed again')]]),
    );
    await expect(capturedProcessor!({ ...delivery, attemptsMade: 1 })).rejects.toThrow(
      'deliveries failed',
    );
    expect(engine.executeBatch.mock.calls[1][0]).toEqual([
      expect.objectContaining({ conversionJobId: second }),
    ]);
    expect(jobs.markFailed).toHaveBeenCalledWith(
      second,
      'CONVERSION_ENGINE_UNAVAILABLE',
      'program failed again',
      expect.any(String),
    );
    expect(jobs.markCompleted).toHaveBeenCalledTimes(1);
    await worker.onModuleDestroy();
  });

  it('fences a batch member whose lease was revoked while its peer finishes', async () => {
    const cancelled = '0123456789abcdef01234567';
    const live = '0123456789abcdef01234568';
    jobs.markProcessing.mockImplementation(async (id: string) => ({
      id,
      screenId: id,
      organizationId: 'org',
    }));
    jobs.markCompleted.mockImplementation(async (id: string) => (id === cancelled ? null : { id }));
    jobs.markFailed.mockResolvedValue(false);
    engine.executeBatch.mockResolvedValueOnce(
      new Map([
        [cancelled, { resultReference: 'discarded' }],
        [live, { resultReference: 'live' }],
      ]),
    );
    const worker = runner();
    worker.start();
    await expect(
      capturedProcessor!({
        id: 'batch-test',
        data: { deliveries: [{ conversionJobId: cancelled }, { conversionJobId: live }] },
        attemptsMade: 0,
        opts: { attempts: 1 },
      }),
    ).rejects.toThrow('deliveries failed');
    expect(screens.updateStatus).not.toHaveBeenCalledWith(cancelled, 'org', ScreenStatus.COMPLETED);
    expect(screens.updateStatus).not.toHaveBeenCalledWith(cancelled, 'org', ScreenStatus.FAILED);
    expect(screens.updateStatus).toHaveBeenCalledWith(live, 'org', ScreenStatus.COMPLETED);
    await worker.onModuleDestroy();
  });

  it.each(['BMS_DSPF_TO_FRONTEND', 'COBOL_TO_JAVA'])(
    'releases its fenced lease for retry after a transient renewal error for %s',
    async (conversionType) => {
      jest.useFakeTimers();
      const worker = runner();
      jobs.markProcessing.mockResolvedValue({ id: '0123456789abcdef01234567', conversionType });
      jobs.renewProcessingLease.mockRejectedValueOnce(new Error('transient Mongo transport error'));
      let fail!: (error: Error) => void;
      engine.execute.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      );
      worker.start();
      try {
        const processing = capturedProcessor!({
          data: { conversionJobId: '0123456789abcdef01234567' },
          attemptsMade: 0,
          opts: { attempts: 3 },
        });
        const rejected = expect(processing).rejects.toThrow('fixture retryable failure');
        await jest.advanceTimersByTimeAsync(10000);
        fail(new Error('fixture retryable failure'));
        await rejected;
        expect(jobs.releaseProcessingForRetry).toHaveBeenCalledWith(
          '0123456789abcdef01234567',
          expect.any(String),
        );
        expect(jobs.markCompleted).not.toHaveBeenCalled();
        expect(jobs.markFailed).not.toHaveBeenCalled();
      } finally {
        await worker.onModuleDestroy();
        jest.useRealTimers();
      }
    },
  );

  it('uses the atomic completion fence after an uncertain renewal', async () => {
    jest.useFakeTimers();
    const worker = runner();
    jobs.markProcessing.mockResolvedValue({ id: '0123456789abcdef01234567' });
    jobs.renewProcessingLease.mockRejectedValueOnce(new Error('transient Mongo transport error'));
    let finish!: (output: { resultReference: string }) => void;
    engine.execute.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    worker.start();
    try {
      const processing = capturedProcessor!({
        data: { conversionJobId: '0123456789abcdef01234567' },
      });
      await jest.advanceTimersByTimeAsync(10000);
      finish({ resultReference: 'fixture-fenced-output' });
      await processing;
      expect(jobs.markCompleted).toHaveBeenCalledWith(
        '0123456789abcdef01234567',
        { resultReference: 'fixture-fenced-output' },
        undefined,
        expect.any(String),
      );
      expect(jobs.releaseProcessingForRetry).not.toHaveBeenCalled();
    } finally {
      await worker.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('fails only unreachable recovery candidates and keeps pending deliveries', async () => {
    jobs.listDeliveryRecoveryCandidates.mockResolvedValueOnce([
      { id: 'orphan', status: 'QUEUED', executionGeneration: 2 },
      { id: 'pending', status: 'QUEUED', executionGeneration: 0 },
      { id: 'expired', status: 'PROCESSING', executionGeneration: 1 },
    ]);
    queue.deliveryState
      .mockResolvedValueOnce('missing')
      .mockResolvedValueOnce('pending')
      .mockResolvedValueOnce('terminal');
    const abandoned = jest.fn();
    const worker = new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      { ...jobs, markAbandonedFailed: abandoned } as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
    worker.start();
    await worker.onModuleDestroy();
    expect(jobs.markUndeliveredFailed).toHaveBeenCalledTimes(1);
    expect(jobs.markUndeliveredFailed).toHaveBeenCalledWith('orphan', 2, expect.any(Date));
    expect(abandoned).toHaveBeenCalledWith('expired', 1);
  });

  describe('screen status after a job ends without the worker reporting it', () => {
    const owner = { projectId: 'proj', screenId: 'scr', organizationId: 'org' };
    const oneRecovery = async () => {
      const worker = runner();
      worker.start();
      await worker.onModuleDestroy();
    };

    it('puts the screen back to Failed when its queue delivery was lost', async () => {
      jobs.listDeliveryRecoveryCandidates.mockResolvedValueOnce([
        { id: 'j1', status: 'QUEUED', executionGeneration: 0, ...owner },
      ]);
      queue.deliveryState.mockResolvedValueOnce('missing');
      jobs.markUndeliveredFailed.mockResolvedValueOnce(true);
      jobs.listByScreen.mockResolvedValueOnce([{ id: 'j1', status: 'FAILED' }]);
      await oneRecovery();
      expect(screens.updateStatus).toHaveBeenCalledWith('scr', 'org', ScreenStatus.FAILED);
    });

    it('does the same for a worker that stalled mid-job', async () => {
      jobs.listDeliveryRecoveryCandidates.mockResolvedValueOnce([
        { id: 'j2', status: 'PROCESSING', executionGeneration: 0, ...owner },
      ]);
      queue.deliveryState.mockResolvedValueOnce('terminal');
      jobs.markAbandonedFailed.mockResolvedValueOnce(true);
      jobs.listByScreen.mockResolvedValueOnce([{ id: 'j2', status: 'FAILED' }]);
      await oneRecovery();
      expect(screens.updateStatus).toHaveBeenCalledWith('scr', 'org', ScreenStatus.FAILED);
    });

    it('leaves the screen alone when a newer job for it is still queued', async () => {
      jobs.listDeliveryRecoveryCandidates.mockResolvedValueOnce([
        { id: 'old', status: 'QUEUED', executionGeneration: 0, ...owner },
      ]);
      queue.deliveryState.mockResolvedValueOnce('missing');
      jobs.markUndeliveredFailed.mockResolvedValueOnce(true);
      jobs.listByScreen.mockResolvedValueOnce([
        { id: 'new', status: 'QUEUED' },
        { id: 'old', status: 'FAILED' },
      ]);
      await oneRecovery();
      expect(screens.updateStatus).not.toHaveBeenCalled();
    });

    it('does not touch the screen when the job was not the one failed here', async () => {
      jobs.listDeliveryRecoveryCandidates.mockResolvedValueOnce([
        { id: 'j3', status: 'QUEUED', executionGeneration: 0, ...owner },
      ]);
      queue.deliveryState.mockResolvedValueOnce('missing');
      jobs.markUndeliveredFailed.mockResolvedValueOnce(false);
      await oneRecovery();
      expect(jobs.listByScreen).not.toHaveBeenCalled();
      expect(screens.updateStatus).not.toHaveBeenCalled();
    });

    it('heals screens already stuck in Processing from the state of their newest job', async () => {
      screens.listStuckProcessing.mockResolvedValueOnce([
        { id: 's-failed', projectId: 'proj', organizationId: 'org' },
        { id: 's-done', projectId: 'proj', organizationId: 'org' },
        { id: 's-running', projectId: 'proj', organizationId: 'org' },
        { id: 's-never', projectId: 'proj', organizationId: 'org' },
      ]);
      jobs.listByScreen
        .mockResolvedValueOnce([{ status: 'FAILED' }])
        .mockResolvedValueOnce([{ status: 'COMPLETED' }])
        .mockResolvedValueOnce([{ status: 'PROCESSING' }])
        .mockResolvedValueOnce([]);
      await oneRecovery();
      expect(screens.updateStatus).toHaveBeenCalledTimes(2);
      expect(screens.updateStatus).toHaveBeenCalledWith('s-failed', 'org', ScreenStatus.FAILED);
      expect(screens.updateStatus).toHaveBeenCalledWith('s-done', 'org', ScreenStatus.COMPLETED);
    });
  });

  it('does not create a worker when CONVERSION_WORKER_ENABLED is false', () => {
    const disabledConfig = { get: jest.fn(() => false), getOrThrow: jest.fn() };
    const runner = new ConversionWorkerRunner(
      disabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );

    runner.start();

    expect(capturedProcessor).toBeUndefined();
  });

  it('validates worker Redis settings before application startup', () => {
    expect(environmentValidationSchema.extract('REDIS_HOST').validate('').error).toBeDefined();
    expect(environmentValidationSchema.extract('REDIS_PORT').validate(70000).error).toBeDefined();
    expect(
      environmentValidationSchema.extract('CONVERSION_WORKER_ENABLED').validate('not-a-boolean')
        .error,
    ).toBeDefined();
    expect(
      environmentValidationSchema.extract('CONVERSION_WORKER_ENABLED').validate('true').value,
    ).toBe(true);
  });

  it('persists resultReference/toolVersion via markCompleted when the engine succeeds', async () => {
    const runner = new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
    jobs.markProcessing.mockResolvedValue({
      id: '0123456789abcdef01234567',
      organizationId: 'org-1',
      projectId: 'p1',
      screenId: 'scr-1',
      conversionType: 'BMS_DSPF_TO_FRONTEND',
    });
    engine.execute.mockResolvedValue({
      resultReference: 'results/p1/0123456789abcdef01234567',
      toolVersion: 'convert2fe',
    });

    runner.start();
    expect(capturedProcessor).toBeDefined();
    await capturedProcessor!({ data: { conversionJobId: '0123456789abcdef01234567' } });

    expect(jobs.markCompleted).toHaveBeenCalledWith(
      '0123456789abcdef01234567',
      {
        resultReference: 'results/p1/0123456789abcdef01234567',
        toolVersion: 'convert2fe',
      },
      undefined,
      expect.any(String),
    );
    expect(jobs.markFailed).not.toHaveBeenCalled();
    expect(screens.updateStatus).toHaveBeenNthCalledWith(
      1,
      'scr-1',
      'org-1',
      ScreenStatus.PROCESSING,
    );
    expect(screens.updateStatus).toHaveBeenNthCalledWith(
      2,
      'scr-1',
      'org-1',
      ScreenStatus.COMPLETED,
    );
  });

  it('marks the job failed and rethrows when the engine rejects on the final attempt', async () => {
    const runner = new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
    jobs.markProcessing.mockResolvedValue({
      id: '0123456789abcdef01234567',
      organizationId: 'org-1',
      projectId: 'p1',
      conversionType: 'BMS_DSPF_TO_FRONTEND',
    });
    engine.execute.mockRejectedValue(new Error('tool crashed'));

    runner.start();
    await expect(
      capturedProcessor!({
        data: { conversionJobId: '0123456789abcdef01234567' },
        attemptsMade: 2,
        opts: { attempts: 3 },
      }),
    ).rejects.toThrow('tool crashed');

    expect(jobs.markFailed).toHaveBeenCalledWith(
      '0123456789abcdef01234567',
      'CONVERSION_ENGINE_UNAVAILABLE',
      'tool crashed',
      expect.any(String),
    );
    expect(jobs.markCompleted).not.toHaveBeenCalled();
    // No screenId on this job — status sync must be skipped entirely, not called with undefined.
    expect(screens.updateStatus).not.toHaveBeenCalled();
  });

  // UC-101 regression test. Bug: BullMQ redelivers the SAME job to this SAME callback for
  // each backoff attempt — it never calls markProcessing() again itself. If markFailed() ran
  // on a non-final attempt, the job left the QUEUED/PROCESSING set, so the next redelivered
  // attempt's markProcessing() found nothing, returned null, and the callback exited without
  // throwing — BullMQ then treated that attempt as a *success* and silently stopped
  // retrying, despite attempts still being configured. Confirmed by reading markProcessing's
  // Mongo filter (`status: { $in: [QUEUED, PROCESSING] }`) against what markFailed sets.
  it('does not mark the job failed on a non-final attempt, so BullMQ backoff can actually retry it', async () => {
    const runner = new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
    jobs.markProcessing.mockResolvedValue({
      id: '0123456789abcdef01234567',
      organizationId: 'org-1',
      projectId: 'p1',
      screenId: 'scr-1',
      conversionType: 'BMS_DSPF_TO_FRONTEND',
    });
    engine.execute.mockRejectedValue(new Error('tool crashed'));

    runner.start();
    // attemptsMade: 0 with attempts: 3 means this is the FIRST of 3 attempts — BullMQ will
    // redeliver this same job twice more, so the Mongo record must stay processable.
    await expect(
      capturedProcessor!({
        data: { conversionJobId: '0123456789abcdef01234567' },
        attemptsMade: 0,
        opts: { attempts: 3 },
      }),
    ).rejects.toThrow('tool crashed');

    expect(jobs.markFailed).not.toHaveBeenCalled();
    expect(jobs.releaseProcessingForRetry).toHaveBeenCalledWith(
      '0123456789abcdef01234567',
      expect.any(String),
    );
    // The PROCESSING sync from the start of this attempt is fine; FAILED must not fire yet.
    expect(screens.updateStatus).not.toHaveBeenCalledWith('scr-1', 'org-1', ScreenStatus.FAILED);
  });

  it('does not let a screen-status-sync failure break job completion (best-effort only)', async () => {
    const runner = new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
    jobs.markProcessing.mockResolvedValue({
      id: '0123456789abcdef01234567',
      organizationId: 'org-1',
      projectId: 'p1',
      screenId: 'scr-1',
      conversionType: 'BMS_DSPF_TO_FRONTEND',
    });
    engine.execute.mockResolvedValue({ resultReference: 'results/p1/0123456789abcdef01234567' });
    screens.updateStatus.mockRejectedValue(new Error('screens collection unavailable'));

    runner.start();
    await expect(
      capturedProcessor!({ data: { conversionJobId: '0123456789abcdef01234567' } }),
    ).resolves.toBeUndefined();

    expect(jobs.markCompleted).toHaveBeenCalledWith(
      '0123456789abcdef01234567',
      {
        resultReference: 'results/p1/0123456789abcdef01234567',
      },
      undefined,
      expect.any(String),
    );
  });

  it('skips processing when the job could not be marked processing (already consumed/cancelled)', async () => {
    const runner = new ConversionWorkerRunner(
      enabledConfig as unknown as ConfigService,
      jobs as unknown as ConversionJobRepository,
      engine as unknown as ConversionEnginePort,
      screens as unknown as ScreenRepository,
      queue as unknown as ConversionQueuePort,
    );
    jobs.markProcessing.mockResolvedValue(null);

    runner.start();
    await capturedProcessor!({ data: { conversionJobId: '0123456789abcdef01234567' } });

    expect(engine.execute).not.toHaveBeenCalled();
    expect(jobs.markCompleted).not.toHaveBeenCalled();
    expect(jobs.markFailed).not.toHaveBeenCalled();
  });
});
