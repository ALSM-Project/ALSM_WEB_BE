import { ConversionJobService } from '../src/modules/conversions/application/conversion-job.service';
import {
  ConversionJobRepository,
  ConversionPriority,
  ConversionQueuePort,
} from '../src/modules/conversions/domain/conversion-job.types';
import {
  BullMqConversionQueue,
  MAX_FAIRNESS_RANK,
  conversionQueuePriority,
  describeQueuePriority,
} from '../src/modules/conversions/infrastructure/bullmq-conversion.queue';
import { ConfigService } from '@nestjs/config';
import { ConversionType, ProjectStatus } from '../src/modules/projects/domain/project.types';
import { ProjectService } from '../src/modules/projects/application/project.service';
import { OrganizationContextService } from '../src/modules/organizations/application/organization-context.service';
import { OrganizationAuthorizationService } from '../src/modules/organizations/application/organization-authorization.service';
import { AuditRepository } from '../src/modules/audit/domain/audit.repository';
import { ScreenRepository } from '../src/modules/screens/domain/screen.types';
import { ConversionProjectAccessService } from '../src/modules/conversions/application/conversion-project-access.service';

/** Order BullMQ would serve: lowest priority number first, FIFO within one number. */
function serveOrder(deliveries: { name: string; priority: number }[]): string[] {
  return deliveries
    .map((d, arrival) => ({ ...d, arrival }))
    .sort((a, b) => a.priority - b.priority || a.arrival - b.arrival)
    .map((d) => d.name);
}

describe('Conversion queue fairness priority', () => {
  it('interleaves organizations instead of serving the first big submission entirely', () => {
    // Organization A queues 5 deliveries, then B queues 2 right after.
    const deliveries = [
      ...Array.from({ length: 5 }, (_, rank) => ({
        name: `A${rank + 1}`,
        priority: conversionQueuePriority(ConversionPriority.NORMAL, rank),
      })),
      ...Array.from({ length: 2 }, (_, rank) => ({
        name: `B${rank + 1}`,
        priority: conversionQueuePriority(ConversionPriority.NORMAL, rank),
      })),
    ];
    expect(serveOrder(deliveries)).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'A4', 'A5']);
  });

  it('keeps tiers strictly ordered whatever the rank, within BullMQ limits', () => {
    const worstHigh = conversionQueuePriority(ConversionPriority.HIGH, 1_000_000);
    const bestNormal = conversionQueuePriority(ConversionPriority.NORMAL, 0);
    const worstNormal = conversionQueuePriority(ConversionPriority.NORMAL, 1_000_000);
    const bestLow = conversionQueuePriority(ConversionPriority.LOW, 0);
    const worstLow = conversionQueuePriority(ConversionPriority.LOW, 1_000_000);
    expect(worstHigh).toBeLessThan(bestNormal);
    expect(worstNormal).toBeLessThan(bestLow);
    expect(worstLow).toBeLessThan(2 ** 21);
    expect(conversionQueuePriority(ConversionPriority.NORMAL, -3)).toBe(bestNormal);
    expect(worstNormal - bestNormal).toBe(MAX_FAIRNESS_RANK);
  });
});

describe('ConversionJobService queue policy', () => {
  const jobs = {
    create: jest.fn(),
    findById: jest.fn(),
    listByProject: jest.fn(),
    listByScreen: jest.fn(),
    retry: jest.fn(),
    markFailed: jest.fn(),
    countWaitingDeliveries: jest.fn(),
  };
  const queue = { enqueue: jest.fn() };
  const projects = { getForOrganization: jest.fn() };
  const context = { resolve: jest.fn() };
  const audit = { append: jest.fn() };
  const screens = {
    findById: jest.fn(),
    listByProject: jest.fn(),
    updateStatus: jest.fn(),
  };
  const service = new ConversionJobService(
    jobs as unknown as ConversionJobRepository,
    queue as unknown as ConversionQueuePort,
    projects as unknown as ProjectService,
    context as unknown as OrganizationContextService,
    { require: jest.fn() } as unknown as OrganizationAuthorizationService,
    audit as unknown as AuditRepository,
    screens as unknown as ScreenRepository,
    { requireAssignment: jest.fn() } as unknown as ConversionProjectAccessService,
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
    screens.findById.mockImplementation((id: string) => Promise.resolve({ id, projectId: 'p1' }));
    screens.listByProject.mockResolvedValue([]);
    jobs.create.mockImplementation(async (input: { priority: ConversionPriority }) => ({
      id: `job-${jobs.create.mock.calls.length}`,
      priority: input.priority,
    }));
  });

  it('ignores a customer-supplied HIGH priority on single and bulk conversion', async () => {
    jobs.countWaitingDeliveries.mockResolvedValue(0);
    await service.create('u1', 'org-a', 'p1', { priority: ConversionPriority.HIGH });
    await service.createBulk('u1', 'org-a', 'p1', {
      screenIds: ['scr-1'],
      priority: ConversionPriority.HIGH,
    });
    for (const [input] of jobs.create.mock.calls) {
      expect(input.priority).toBe(ConversionPriority.NORMAL);
    }
    for (const call of queue.enqueue.mock.calls) {
      expect(call[1]).toBe(ConversionPriority.NORMAL);
    }
  });

  it('passes the organization backlog as fairness rank, counted before the new job is stored', async () => {
    let stored = 3;
    jobs.countWaitingDeliveries.mockImplementation(async () => stored);
    jobs.create.mockImplementation(async (input: { priority: ConversionPriority }) => {
      stored += 1;
      return { id: `job-${stored}`, priority: input.priority };
    });

    await service.createBulk('u1', 'org-a', 'p1', { screenIds: ['scr-1', 'scr-2'] });

    expect(jobs.countWaitingDeliveries).toHaveBeenCalledWith('org-a', expect.any(Date));
    expect(queue.enqueue.mock.calls.map((call) => call[3])).toEqual([
      { fairnessRank: 3, organizationId: 'org-a' },
      { fairnessRank: 4, organizationId: 'org-a' },
    ]);
  });

  it('still queues the job when the backlog cannot be counted', async () => {
    jobs.countWaitingDeliveries.mockRejectedValue(new Error('mongo down'));
    await service.create('u1', 'org-a', 'p1', {});
    expect(queue.enqueue).toHaveBeenCalledWith(
      expect.any(String),
      ConversionPriority.NORMAL,
      undefined,
      expect.objectContaining({ fairnessRank: 0 }),
    );
  });
});

describe('ConversionJobService.getLiveQueueOrder', () => {
  const orgA = { id: 'org-a', name: 'Company A' };
  const orgB = { id: 'org-b', name: 'Company B' };
  const deliveries = [
    {
      deliveryId: 'a1',
      state: 'RUNNING',
      conversionJobIds: ['j1'],
      tier: 'NORMAL',
      fairnessRank: 0,
      queuePriority: 100000,
      enqueuedAt: 't0',
      startedAt: 't1',
    },
    {
      deliveryId: 'b1',
      state: 'WAITING',
      conversionJobIds: ['j3'],
      tier: 'NORMAL',
      fairnessRank: 0,
      queuePriority: 100000,
      enqueuedAt: 't2',
      startedAt: null,
    },
    {
      deliveryId: 'a2',
      state: 'WAITING',
      conversionJobIds: ['j2'],
      tier: 'NORMAL',
      fairnessRank: 1,
      queuePriority: 100001,
      enqueuedAt: 't0',
      startedAt: null,
    },
  ];
  const records = [
    { id: 'j1', organizationId: 'org-a', projectId: 'pa', screenId: 'PROG1' },
    { id: 'j2', organizationId: 'org-a', projectId: 'pa', screenId: 'PROG2' },
    { id: 'j3', organizationId: 'org-b', projectId: 'pb', screenId: 'PROG3' },
  ];

  function build(scope: unknown) {
    return new ConversionJobService(
      {
        findManyAnyOrganization: jest.fn().mockResolvedValue(records),
      } as unknown as ConversionJobRepository,
      {
        enqueue: jest.fn(),
        listLiveOrder: jest.fn().mockResolvedValue(deliveries),
      } as unknown as ConversionQueuePort,
      {} as ProjectService,
      {} as OrganizationContextService,
      {} as OrganizationAuthorizationService,
      {} as AuditRepository,
      {} as ScreenRepository,
      {
        resolveMonitoringScope: jest.fn().mockResolvedValue(scope),
      } as unknown as ConversionProjectAccessService,
    );
  }

  it('lists running then waiting batches with organization names and serving positions', async () => {
    const result = await build({
      scope: 'PLATFORM',
      organizations: [orgA, orgB],
      projects: [
        { id: 'pa', name: 'Bank' },
        { id: 'pb', name: 'Insurance' },
      ],
    }).getLiveQueueOrder('admin');

    expect(result.items.map((i) => [i.position, i.organizationName, i.fairnessRank])).toEqual([
      [null, 'Company A', 0],
      [1, 'Company B', 0],
      [2, 'Company A', 1],
    ]);
    expect(result).toMatchObject({ running: 1, waiting: 2, organizationsWaiting: 2 });
    expect(result.items[1].programs).toEqual(['PROG3']);
  });

  it('hides other organizations from a viewer scoped to one organization', async () => {
    const result = await build({
      scope: 'ORGANIZATION',
      organizations: [orgA],
      projects: [{ id: 'pa', name: 'Bank' }],
    }).getLiveQueueOrder('member', 'org-a');

    expect(result.items[1]).toMatchObject({
      visible: false,
      organizationId: null,
      organizationName: 'Another organization',
      projectName: null,
      programs: [],
    });
    expect(result.items[2]).toMatchObject({ visible: true, organizationName: 'Company A' });
  });
});

describe('BullMqConversionQueue.listLiveOrder', () => {
  it('returns running deliveries, then waiting ones in serving order, decoding the priority', async () => {
    const adapter = new BullMqConversionQueue({ get: () => false } as unknown as ConfigService);
    const job = (id: string, priority: number, data: unknown, processedOn?: number) => ({
      id,
      data,
      opts: { priority },
      timestamp: Date.UTC(2026, 11, 12, 8),
      processedOn,
    });
    (adapter as unknown as { queue: unknown }).queue = {
      waitUntilReady: async () => undefined,
      getActive: async () => [
        job('a1', 100000, { deliveries: [{ conversionJobId: 'j1', executionGeneration: 0 }] }, 1),
      ],
      getWaiting: async () => [],
      getPrioritized: async () => [
        job('b1', 100000, { conversionJobId: 'j3', executionGeneration: 0 }),
        job('a2', 100001, { deliveries: [{ conversionJobId: 'j2', executionGeneration: 0 }] }),
      ],
    };

    const order = await adapter.listLiveOrder(10);

    expect(order.map((d) => [d.deliveryId, d.state, d.fairnessRank, d.conversionJobIds])).toEqual([
      ['a1', 'RUNNING', 0, ['j1']],
      ['b1', 'WAITING', 0, ['j3']],
      ['a2', 'WAITING', 1, ['j2']],
    ]);
    expect(order[0].startedAt).not.toBeNull();
    expect(describeQueuePriority(conversionQueuePriority(ConversionPriority.LOW, 7))).toEqual({
      tier: ConversionPriority.LOW,
      fairnessRank: 7,
    });
  });
});
