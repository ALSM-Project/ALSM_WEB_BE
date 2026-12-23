import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversionJobService } from '../src/modules/conversions/application/conversion-job.service';
import { AiOutboundAccountingService } from '../src/modules/validation/infrastructure/ai-outbound-accounting.service';
import { OpenAiResponsesClient } from '../src/modules/validation/infrastructure/openai-responses.client';
import {
  ConversionJobRepository,
  ConversionPriority,
  ConversionJobStatus,
  ConversionQueuePort,
} from '../src/modules/conversions/domain/conversion-job.types';
import { ConversionType, ProjectStatus } from '../src/modules/projects/domain/project.types';
import { ProjectService } from '../src/modules/projects/application/project.service';
import { OrganizationContextService } from '../src/modules/organizations/application/organization-context.service';
import { OrganizationAuthorizationService } from '../src/modules/organizations/application/organization-authorization.service';
import { AuditRepository } from '../src/modules/audit/domain/audit.repository';
import { ScreenRepository } from '../src/modules/screens/domain/screen.types';
import { ConversionProjectAccessService } from '../src/modules/conversions/application/conversion-project-access.service';
describe('ConversionJobService', () => {
  const jobs = {
    create: jest.fn(),
    findById: jest.fn(),
    listByProject: jest.fn(),
    listByScreen: jest.fn(),
    retry: jest.fn(),
    markFailed: jest.fn(),
  };
  const queue = { enqueue: jest.fn() };
  const projects = { getForOrganization: jest.fn() };
  const context = { resolve: jest.fn() };
  const authorization = { require: jest.fn() };
  const audit = { append: jest.fn() };
  const screens = {
    findById: jest.fn(),
    listByProject: jest.fn(),
    create: jest.fn(),
    updateStatus: jest.fn(),
  };
  const service = new ConversionJobService(
    jobs as unknown as ConversionJobRepository,
    queue as unknown as ConversionQueuePort,
    projects as unknown as ProjectService,
    context as unknown as OrganizationContextService,
    authorization as unknown as OrganizationAuthorizationService,
    audit as unknown as AuditRepository,
    screens as unknown as ScreenRepository,
    { requireAssignment: jest.fn() } as unknown as ConversionProjectAccessService,
    undefined,
    undefined,
    new ConfigService({ MAX_BULK_CONVERSION_ITEMS: 2 }),
  );
  beforeEach(() => {
    jest.clearAllMocks();
    queue.enqueue.mockResolvedValue(undefined);
    context.resolve.mockResolvedValue({ id: 'org-a', members: [] });
    projects.getForOrganization.mockResolvedValue({
      id: 'p1',
      conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
      status: ProjectStatus.DRAFT,
    });
    jobs.create.mockResolvedValue({ id: 'job-1', priority: ConversionPriority.NORMAL });
    screens.findById.mockImplementation((id: string) => Promise.resolve({ id, projectId: 'p1' }));
    screens.listByProject.mockResolvedValue([]);
    jobs.findById.mockResolvedValue({ id: 'job-1', projectId: 'p1' });
  });
  it('persists and enqueues only a conversion job id', async () => {
    await service.create('u1', 'org-a', 'p1', {});
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-a',
        projectId: 'p1',
        status: ConversionJobStatus.QUEUED,
      }),
    );
    expect(queue.enqueue).toHaveBeenCalledWith(
      'job-1',
      ConversionPriority.NORMAL,
      undefined,
      expect.objectContaining({ fairnessRank: 0 }),
    );
  });
  it('rejects retry for a job that is not failed or dead', async () => {
    jobs.retry.mockResolvedValue(null);
    jobs.findById.mockResolvedValue({ id: 'job-1' });
    await expect(service.retry('u1', 'org-a', 'job-1')).rejects.toBeInstanceOf(NotFoundException);
  });
  // UC-101 regression test. Bug: jobs.retry() only flipped the Mongo status back to QUEUED
  // — nothing ever pushed the job back into BullMQ, so a "retried" job just sat there
  // forever with no worker ever seeing it, exactly like the original silent enqueue bug.
  it('re-enqueues the job in BullMQ after flipping it back to QUEUED', async () => {
    jobs.retry.mockResolvedValue({ id: 'job-1', priority: ConversionPriority.HIGH });

    await service.retry('u1', 'org-a', 'job-1');

    expect(queue.enqueue).toHaveBeenCalledWith(
      'job-1',
      ConversionPriority.HIGH,
      0,
      expect.objectContaining({ fairnessRank: 0 }),
    );
  });
  it('surfaces a real error instead of a silently stuck job when re-enqueuing a retry fails', async () => {
    jobs.retry.mockResolvedValue({ id: 'job-1', priority: ConversionPriority.NORMAL });
    queue.enqueue.mockRejectedValue(new Error('Redis unavailable'));

    await expect(service.retry('u1', 'org-a', 'job-1')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CONVERSION_QUEUE_UNAVAILABLE' }),
    });
  });
  it('rejects a bulk request over the configured limit before creating or enqueueing jobs', async () => {
    await expect(
      service.createBulk('u1', 'org-a', 'p1', { screenIds: ['a', 'b', 'c'] }),
    ).rejects.toMatchObject({
      response: {
        code: 'MAX_BULK_CONVERSION_ITEMS_EXCEEDED',
        details: { maxItems: 2, requestedItems: 3 },
      },
    });
    expect(jobs.create).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('creates one job per screen for a bulk conversion request at the configured limit', async () => {
    jobs.create
      .mockResolvedValueOnce({ id: 'job-1', priority: ConversionPriority.NORMAL })
      .mockResolvedValueOnce({ id: 'job-2', priority: ConversionPriority.NORMAL });
    const result = await service.createBulk('u1', 'org-a', 'p1', {
      screenIds: ['scr-login', 'scr-dashboard'],
    });
    expect(result).toHaveLength(2);
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', screenId: 'scr-login' }),
    );
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', screenId: 'scr-dashboard' }),
    );
    expect(queue.enqueue).toHaveBeenNthCalledWith(
      1,
      'job-1',
      ConversionPriority.NORMAL,
      undefined,
      expect.objectContaining({ fairnessRank: 0 }),
    );
    expect(queue.enqueue).toHaveBeenNthCalledWith(
      2,
      'job-2',
      ConversionPriority.NORMAL,
      undefined,
      expect.objectContaining({ fairnessRank: 1 }),
    );
  });
  it("resolves each screen's own inputReference for bulk conversion instead of one shared value", async () => {
    // Regression test for the bug where every job in a bulk request ended up with
    // the same (usually missing) inputReference, since the bulk DTO only ever
    // carried one shared value for the whole batch.
    screens.findById.mockImplementation((screenId: string) =>
      Promise.resolve(
        screenId === 'scr-login'
          ? { id: 'scr-login', projectId: 'p1', inputReference: 'sources/p1/login-abc' }
          : { id: 'scr-dashboard', projectId: 'p1', inputReference: 'sources/p1/dashboard-xyz' },
      ),
    );
    jobs.create
      .mockResolvedValueOnce({ id: 'job-1', priority: ConversionPriority.NORMAL })
      .mockResolvedValueOnce({ id: 'job-2', priority: ConversionPriority.NORMAL });

    await service.createBulk('u1', 'org-a', 'p1', { screenIds: ['scr-login', 'scr-dashboard'] });

    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({ screenId: 'scr-login', inputReference: 'sources/p1/login-abc' }),
    );
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        screenId: 'scr-dashboard',
        inputReference: 'sources/p1/dashboard-xyz',
      }),
    );
  });
  it('scopes listByScreen to the resolved organization and project', async () => {
    jobs.listByScreen.mockResolvedValue([{ id: 'job-1', screenId: 'scr-login' }]);
    const result = await service.listByScreen('u1', 'org-a', 'p1', 'scr-login');
    expect(result).toEqual([{ id: 'job-1', screenId: 'scr-login' }]);
    expect(jobs.listByScreen).toHaveBeenCalledWith('p1', 'scr-login', 'org-a');
  });
  it('rejects a screen from another project before persisting or enqueueing', async () => {
    screens.findById.mockResolvedValue({ id: 'screen-b', projectId: 'project-b' });
    await expect(
      service.create('u1', 'org-a', 'p1', { screenId: 'screen-b' }),
    ).rejects.toMatchObject({
      response: { code: 'SCREEN_NOT_FOUND', message: 'Screen was not found' },
    });
    expect(jobs.create).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
  it('does not mutate old processing jobs from a screen history read', async () => {
    jobs.listByScreen.mockResolvedValue([
      { id: 'old', status: ConversionJobStatus.PROCESSING, createdAt: new Date(0) },
    ]);
    const result = await service.listByScreen('u1', 'org-a', 'p1', 'screen-1');
    expect(result[0].status).toBe(ConversionJobStatus.PROCESSING);
    expect(jobs.markFailed).not.toHaveBeenCalled();
  });
  it('denies retries before writes when organization role is read-only', async () => {
    authorization.require.mockImplementationOnce(() => {
      throw new Error('Forbidden');
    });
    await expect(service.retry('viewer', 'org-a', 'job-1')).rejects.toThrow('Forbidden');
    expect(jobs.retry).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
  it('marks an enqueue failure persistently instead of leaving an unreachable queued job', async () => {
    queue.enqueue.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(service.create('u1', 'org-a', 'p1', {})).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CONVERSION_QUEUE_UNAVAILABLE' }),
    });
    expect(jobs.markFailed).toHaveBeenCalledWith(
      'job-1',
      'CONVERSION_QUEUE_UNAVAILABLE',
      expect.any(String),
      undefined,
      0,
    );
  });
  it.each(['org-b/secret-source', 'project-b/source', '../org-b/source'])(
    'rejects an unowned client source reference %s',
    async (inputReference) => {
      await expect(service.create('u1', 'org-a', 'p1', { inputReference })).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'CONVERSION_SOURCE_NOT_ACCESSIBLE' }),
      });
      expect(screens.listByProject).toHaveBeenCalledWith('p1', 'org-a');
      expect(jobs.create).not.toHaveBeenCalled();
    },
  );
  it('accepts only an exact reference backed by a persisted screen in the active project', async () => {
    screens.listByProject.mockResolvedValue([
      { id: 's1', projectId: 'p1', organizationId: 'org-a', inputReference: 'owned-source' },
    ]);
    await service.create('u1', 'org-a', 'p1', { inputReference: 'owned-source' });
    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({ inputReference: 'owned-source' }),
    );
  });
  it('denies retry of a legacy job carrying an unowned source reference', async () => {
    jobs.findById.mockResolvedValue({
      id: 'job-1',
      projectId: 'p1',
      inputReference: 'org-b/private',
    });
    await expect(service.retry('u1', 'org-a', 'job-1')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CONVERSION_SOURCE_NOT_ACCESSIBLE' }),
    });
    expect(jobs.retry).not.toHaveBeenCalled();
  });
  it('denies retry when the persisted screen source differs from the legacy job reference', async () => {
    jobs.findById.mockResolvedValue({
      id: 'job-1',
      projectId: 'p1',
      screenId: 's1',
      inputReference: 'old-source',
    });
    screens.findById.mockResolvedValue({
      id: 's1',
      projectId: 'p1',
      organizationId: 'org-a',
      inputReference: 'new-source',
    });
    await expect(service.retry('u1', 'org-a', 'job-1')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CONVERSION_SOURCE_NOT_ACCESSIBLE' }),
    });
    expect(jobs.retry).not.toHaveBeenCalled();
  });
  it('reads a failed worker run from Mongo and allows a new remediation attempt', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-remediation-state-'));
    const previousRoot = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = tmpRoot;
    try {
      const sourceDir = path.join(tmpRoot, 'sources', 'p1');
      fs.mkdirSync(sourceDir, { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'TEST.cbl'), '       STOP RUN.');
      screens.findById.mockResolvedValue({ id: 's1', projectId: 'p1', name: 'TEST.cbl' });
      jobs.listByScreen.mockResolvedValue([{ id: 'failed-job', status: ConversionJobStatus.FAILED, errorCode: 'COBOL_SYNTAX_ERROR' }]);

      const records: Array<Record<string, any>> = [];
      const model = {
        create: jest.fn(async (record: Record<string, any>) => {
          records.unshift({ ...record, createdAt: new Date(), updatedAt: new Date() });
        }),
        findOne: jest.fn((filter: Record<string, any>) => {
          const query = {
            sort: () => query,
            lean: () => query,
            exec: async () => records.find((record) =>
              (!filter.runId || record.runId === filter.runId) &&
              (!filter.status || filter.status.$in.includes(record.status)),
            ) ?? null,
          };
          return query;
        }),
      };
      const remediate = new ConversionJobService(
        jobs as any, queue as any, projects as any, context as any, authorization as any,
        audit as any, screens as any, { requireAssignment: jest.fn() } as any,
        undefined, undefined, undefined, undefined, undefined, undefined, model as any,
      );
      const remediationQueue = { add: jest.fn(async () => undefined) };
      Object.assign(remediate, { remediationQueue });

      const first = await remediate.aiRemediate('u1', 'org-a', 'p1', 's1');
      records[0].status = 'FAILED';
      records[0].errorCode = 'VALIDATION_ORG_AI_DISABLED';
      const latest = await remediate.getLatestAiRemediation('u1', 'org-a', 'p1', 's1');
      expect(latest).toMatchObject({ runId: first.runId, status: 'FAILED', errorCode: 'VALIDATION_ORG_AI_DISABLED' });

      const retry = await remediate.aiRemediate('u1', 'org-a', 'p1', 's1');
      expect(retry.runId).not.toBe(first.runId);
      expect(remediationQueue.add).toHaveBeenCalledTimes(2);
    } finally {
      if (previousRoot === undefined) delete process.env.STORAGE_ROOT;
      else process.env.STORAGE_ROOT = previousRoot;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('executes aiRemediate inside an AI outbound scope so accounting does not reject with AI_OUTBOUND_POLICY_REQUIRED', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alsm-remediate-'));
    const prevStorageRoot = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = tmpRoot;
    try {
      const sourceDir = path.join(tmpRoot, 'sources', 'p1');
      fs.mkdirSync(sourceDir, { recursive: true });
      const sourcePath = path.join(sourceDir, 'COACTUPC.cbl');
      fs.writeFileSync(
        sourcePath,
        [
          '       IDENTIFICATION DIVISION.',
          '       PROGRAM-ID. COACTUPC.',
          '       PROCEDURE DIVISION.',
          "           DSPLAY 'HI'.",
          '           STOP RUN.',
          '',
        ].join('\n'),
        'utf8',
      );

      screens.findById.mockResolvedValue({
        id: 's1',
        projectId: 'p1',
        organizationId: 'org-a',
        name: 'COACTUPC.cbl',
      });
      jobs.listByScreen.mockResolvedValue([
        { id: 'job-failed', status: ConversionJobStatus.FAILED, errorMessage: 'ParseException' },
      ]);

      const aiConfig = new ConfigService({
        AI_VALIDATION_ENABLED: true,
        AI_PROVIDER: 'openai',
        OPENAI_MODEL: 'gpt-5-mini',
      });
      const accounting = new AiOutboundAccountingService(aiConfig, {} as never);
      const openAiClient = {
        generateJson: jest.fn(async () => {
          await expect(
            accounting.send('openai', 'gpt-5-mini', { body: '{}' }, async () => new Response('{}')),
          ).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'AI_PROVIDER_PROFILE_UNAPPROVED' }),
          });
          return {
            output: {
              fixedSource: [
                '       IDENTIFICATION DIVISION.',
                '       PROGRAM-ID. COACTUPC.',
                '       PROCEDURE DIVISION.',
                "           DISPLAY 'HI'.",
                '           STOP RUN.',
                '',
              ].join('\n'),
              summary: 'Fixed COBOL syntax',
              deterministicApplied: false,
              requiresReview: false,
              semanticWarnings: [],
              patches: [
                {
                  startLine: 4,
                  endLine: 4,
                  replacement: "           DISPLAY 'HI'.",
                },
              ],
            },
          };
        }),
      } as unknown as OpenAiResponsesClient;

      const remediateService = new ConversionJobService(
        jobs as unknown as ConversionJobRepository,
        queue as unknown as ConversionQueuePort,
        projects as unknown as ProjectService,
        context as unknown as OrganizationContextService,
        authorization as unknown as OrganizationAuthorizationService,
        audit as unknown as AuditRepository,
        screens as unknown as ScreenRepository,
        { requireAssignment: jest.fn() } as unknown as ConversionProjectAccessService,
        undefined,
        undefined,
        aiConfig,
        openAiClient,
      );

      const run = await remediateService.aiRemediate('u1', 'org-a', 'p1', 's1');
      for (let i = 0; i < 500; i += 1) {
        if (run.status === 'COMPLETED' || run.status === 'FAILED' || run.status === 'REQUIRES_REVIEW') break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(openAiClient.generateJson).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(sourcePath, 'utf8')).toContain('PROGRAM-ID. COACTUPC.');
      expect(jobs.create).toHaveBeenCalledWith(expect.objectContaining({ screenId: 's1' }));
    } finally {
      if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
      else process.env.STORAGE_ROOT = prevStorageRoot;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
