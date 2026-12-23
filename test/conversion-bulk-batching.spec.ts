import { ConfigService } from '@nestjs/config';
import { ConversionJobService } from '../src/modules/conversions/application/conversion-job.service';
import {
  CobolBatchSourcePort,
  ConversionJobRepository,
  ConversionPriority,
  ConversionQueuePort,
} from '../src/modules/conversions/domain/conversion-job.types';
import { ConversionType, ProjectStatus } from '../src/modules/projects/domain/project.types';
import { ProjectService } from '../src/modules/projects/application/project.service';
import { OrganizationContextService } from '../src/modules/organizations/application/organization-context.service';
import { OrganizationAuthorizationService } from '../src/modules/organizations/application/organization-authorization.service';
import { AuditRepository } from '../src/modules/audit/domain/audit.repository';
import { ScreenRepository } from '../src/modules/screens/domain/screen.types';
import { ConversionProjectAccessService } from '../src/modules/conversions/application/conversion-project-access.service';

/**
 * A bulk conversion of hundreds of COBOL programs used to store one job and one audit event per program
 * (a database round trip each) and the request only returned when all of them were written. Each batch of
 * programs is now stored with one call, and so are its audit events.
 */
describe('bulk COBOL conversion submission', () => {
  const PROJECT = 'a'.repeat(24);
  const SNAPSHOT = 'snapshot-ref';
  const makeScreens = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `screen-${index}`,
      projectId: PROJECT,
      name: `PROG${index}.cbl`,
      sourceType: 'COBOL',
      inputReference: `sources/${PROJECT}/12345678-1234-1234-1234-1234567890ab`,
    }));

  const build = (withBulkWrites: boolean) => {
    let seq = 0;
    const jobs = {
      create: jest.fn((input: object) => Promise.resolve({ id: `job-${seq++}`, ...input })),
      createMany: jest.fn((inputs: object[]) =>
        Promise.resolve(inputs.map((input) => ({ id: `job-${seq++}`, ...input }))),
      ),
      countWaitingDeliveries: jest.fn().mockResolvedValue(0),
      markFailed: jest.fn(),
    };
    if (!withBulkWrites) delete (jobs as Partial<typeof jobs>).createMany;
    const audit: { append: jest.Mock; appendMany?: jest.Mock } = {
      append: jest.fn().mockResolvedValue(undefined),
      appendMany: jest.fn().mockResolvedValue(undefined),
    };
    if (!withBulkWrites) delete audit.appendMany;
    const queue = { enqueue: jest.fn(), enqueueBatch: jest.fn().mockResolvedValue(undefined) };
    const screens = {
      findById: jest.fn(),
      findByProjectIds: jest.fn(),
    };
    const cobolSource = {
      batchSize: () => 25,
      capture: jest.fn().mockResolvedValue(SNAPSHOT),
    };
    const service = new ConversionJobService(
      jobs as unknown as ConversionJobRepository,
      queue as unknown as ConversionQueuePort,
      {
        getForOrganization: jest.fn().mockResolvedValue({
          id: PROJECT,
          conversionType: ConversionType.COBOL_TO_JAVA,
          status: ProjectStatus.DRAFT,
        }),
      } as unknown as ProjectService,
      { resolve: jest.fn().mockResolvedValue({ id: 'org-a', members: [] }) } as unknown as OrganizationContextService,
      { require: jest.fn() } as unknown as OrganizationAuthorizationService,
      audit as unknown as AuditRepository,
      screens as unknown as ScreenRepository,
      { requireAssignment: jest.fn() } as unknown as ConversionProjectAccessService,
      cobolSource as unknown as CobolBatchSourcePort,
      undefined,
      new ConfigService({ MAX_BULK_CONVERSION_ITEMS: 700 }),
    );
    return { service, jobs, audit, queue, screens };
  };

  it('stores each batch of programs and its audit events with one call', async () => {
    const { service, jobs, audit, queue, screens } = build(true);
    const programs = makeScreens(60);
    screens.findByProjectIds.mockResolvedValue(programs);

    const created = await service.createBulk('u1', 'org-a', PROJECT, {
      screenIds: programs.map(({ id }) => id),
    });

    expect(created).toHaveLength(60);
    // 60 programs in batches of 25 -> 3 batches, one stored call and one enqueue each.
    expect(jobs.createMany).toHaveBeenCalledTimes(3);
    expect(jobs.create).not.toHaveBeenCalled();
    expect(queue.enqueueBatch).toHaveBeenCalledTimes(3);
    expect(audit.appendMany).toHaveBeenCalledTimes(3);
    expect(audit.append).not.toHaveBeenCalled();
    const sizes = jobs.createMany.mock.calls.map(([inputs]) => inputs.length);
    expect(sizes.sort((a, b) => b - a)).toEqual([25, 25, 10]);
    const [[firstBatch]] = jobs.createMany.mock.calls;
    expect(firstBatch[0]).toEqual(
      expect.objectContaining({
        status: 'QUEUED',
        priority: ConversionPriority.NORMAL,
        sourceSnapshotReference: SNAPSHOT,
        deliveryBatchId: expect.stringMatching(/^batch-/),
      }),
    );
  });

  it('still works with repositories that only store one record at a time', async () => {
    const { service, jobs, audit, queue, screens } = build(false);
    const programs = makeScreens(30);
    screens.findByProjectIds.mockResolvedValue(programs);

    const created = await service.createBulk('u1', 'org-a', PROJECT, {
      screenIds: programs.map(({ id }) => id),
    });

    expect(created).toHaveLength(30);
    expect(jobs.create).toHaveBeenCalledTimes(30);
    expect(audit.append).toHaveBeenCalledTimes(30);
    expect(queue.enqueueBatch).toHaveBeenCalledTimes(2);
  });

  it('stores nothing when one program of the batch is rejected', async () => {
    const { service, jobs, queue, screens } = build(true);
    const programs = makeScreens(5);
    programs[3] = { ...programs[3], sourceType: 'BMS' };
    screens.findByProjectIds.mockResolvedValue(programs);

    // A BMS screen in a COBOL project is not eligible for the batched path and is rejected on the single path.
    await expect(
      service.createBulk('u1', 'org-a', PROJECT, { screenIds: programs.map(({ id }) => id) }),
    ).rejects.toBeDefined();
    expect(jobs.createMany).not.toHaveBeenCalled();
    expect(queue.enqueueBatch).not.toHaveBeenCalled();
  });
});
