import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConversionJobService } from '../src/modules/conversions/application/conversion-job.service';
import { ConversionProjectAccessService } from '../src/modules/conversions/application/conversion-project-access.service';
import {
  ConversionJobStatus,
  ConversionPriority,
} from '../src/modules/conversions/domain/conversion-job.types';
import { ConversionType } from '../src/modules/projects/domain/project.types';
import { OrganizationType } from '../src/modules/organizations/domain/organization.types';

describe('Operational Monitoring & Separated Permissions', () => {
  const permissions = {
    getUserRoles: jest.fn(),
    getEffectivePermissions: jest.fn(),
  };
  const teams = { listForMember: jest.fn() };
  const organizations = {
    findForMember: jest.fn(),
    findById: jest.fn(),
    findAll: jest.fn(),
  };
  const projectsRepo = {
    findById: jest.fn(),
    findAll: jest.fn(),
    findByAssignedStaff: jest.fn(),
  };
  const orgContext = { resolve: jest.fn() };
  const access = new ConversionProjectAccessService(
    permissions as any,
    teams as any,
    organizations as any,
    projectsRepo as any,
    orgContext as any,
  );

  const jobsRepo = {
    create: jest.fn(),
    findById: jest.fn(),
    findByIdAnyOrganization: jest.fn(),
    listByProject: jest.fn(),
    listByScreen: jest.fn(),
    queryOperationalJobs: jest.fn(),
    findLatestCompletedAt: jest.fn(),
    retry: jest.fn(),
  };
  const queue = {
    enqueue: jest.fn(),
    deliveryState: jest.fn(),
    getHealth: jest.fn(),
  };
  const projectService = { getForOrganization: jest.fn() };
  const orgAuth = { require: jest.fn() };
  const audit = { append: jest.fn() };
  const screens = { findById: jest.fn(), listByProject: jest.fn() };

  const service = new ConversionJobService(
    jobsRepo as any,
    queue as any,
    projectService as any,
    orgContext as any,
    orgAuth as any,
    audit as any,
    screens as any,
    access,
  );

  const orgPlatformBased = {
    id: 'org-c1',
    name: 'Acme Bank (Contract 1)',
    type: OrganizationType.CUSTOMER,
    serviceMode: 'CUSTOMER_SELF_SERVICE' as const,
    status: 'ACTIVE' as const,
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const orgManaged = {
    id: 'org-c2',
    name: 'Global Insurance (Contract 2)',
    type: OrganizationType.CUSTOMER,
    serviceMode: 'ALSM_MANAGED' as const,
    status: 'ACTIVE' as const,
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const projC1 = {
    id: 'proj-c1',
    organizationId: 'org-c1',
    name: 'Core Banking BMS',
    conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const projC2 = {
    id: 'proj-c2',
    organizationId: 'org-c2',
    name: 'Claims COBOL',
    conversionType: ConversionType.COBOL_TO_JAVA,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const sampleJobs = [
    {
      id: 'job-c1',
      organizationId: 'org-c1',
      projectId: 'proj-c1',
      screenId: 'ACCT01.bms',
      conversionType: ConversionType.BMS_DSPF_TO_FRONTEND,
      status: ConversionJobStatus.COMPLETED,
      priority: ConversionPriority.NORMAL,
      attemptCount: 1,
      maxAttempts: 3,
      inputReference: 's3://private-customer-bucket/ACCT01.bms',
      resultReference: 's3://private-customer-bucket/result.zip',
      createdBy: 'cust-1',
      createdAt: new Date('2026-11-30T10:00:00Z'),
      updatedAt: new Date('2026-11-30T10:01:00Z'),
      startedAt: new Date('2026-11-30T10:00:05Z'),
      completedAt: new Date('2026-11-30T10:01:00Z'),
    },
    {
      id: 'job-c2',
      organizationId: 'org-c2',
      projectId: 'proj-c2',
      screenId: 'CLM01.cbl',
      conversionType: ConversionType.COBOL_TO_JAVA,
      status: ConversionJobStatus.FAILED,
      priority: ConversionPriority.HIGH,
      attemptCount: 2,
      maxAttempts: 3,
      inputReference: '/var/data/secrets/CLM01.cbl',
      errorCode: 'CONVERSION_QUEUE_UNAVAILABLE',
      errorMessage: 'Redis ECONNREFUSED at /app/src/queue.ts\n    at internal/connect:10',
      createdBy: 'staff-1',
      createdAt: new Date('2026-11-30T11:00:00Z'),
      updatedAt: new Date('2026-11-30T11:00:10Z'),
    },
  ];

  beforeEach(() => {
    jest.resetAllMocks();
    permissions.getUserRoles.mockResolvedValue(['ADMIN']);
    permissions.getEffectivePermissions.mockResolvedValue([
      'conversions.queue.view',
      'conversions.retry',
      'conversions.troubleshoot.view',
    ]);
    organizations.findAll.mockResolvedValue([orgPlatformBased, orgManaged]);
    projectsRepo.findAll.mockResolvedValue([projC1, projC2]);
    teams.listForMember.mockResolvedValue([]);
    projectsRepo.findByAssignedStaff.mockResolvedValue([]);
    jobsRepo.queryOperationalJobs.mockResolvedValue({
      items: sampleJobs,
      total: 2,
      counts: {
        total: 2,
        queued: 0,
        processing: 0,
        completed: 1,
        failed: 1,
        dead: 0,
        cancelled: 0,
      },
    });
  });

  it('lists both Contract 1 and Contract 2 jobs for Platform Operations without project membership and sanitizes sensitive fields', async () => {
    const res = await service.listOperationalJobs('ops-admin', undefined, {});
    expect(res.scope).toBe('PLATFORM');
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({
      id: 'job-c1',
      organizationName: 'Acme Bank (Contract 1)',
      projectName: 'Core Banking BMS',
      serviceMode: 'PLATFORM_BASED',
    });
    expect(res.items[1]).toMatchObject({
      id: 'job-c2',
      organizationName: 'Global Insurance (Contract 2)',
      projectName: 'Claims COBOL',
      serviceMode: 'MANAGED_SERVICES',
      failureCategory: 'INFRASTRUCTURE',
      responsibility: 'ALSM_OPERATIONS',
    });
    expect((res.items[0] as any).inputReference).toBeUndefined();
    expect((res.items[0] as any).resultReference).toBeUndefined();
    expect(res.items[1].errorMessage).not.toContain('/app/src/queue.ts');
    expect(res.items[1].errorMessage).not.toContain('at internal/connect');
  });

  it('rejects monitoring requests when user lacks conversions.queue.view permission', async () => {
    permissions.getEffectivePermissions.mockResolvedValue([]);
    await expect(service.listOperationalJobs('viewer-1', undefined, {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('isolates customer organization scope and blocks cross-tenant job detail access', async () => {
    permissions.getUserRoles.mockResolvedValue(['ENTERPRISE_MEMBER']);
    orgContext.resolve.mockResolvedValue(orgPlatformBased);
    projectsRepo.findAll.mockResolvedValue([projC1]);
    jobsRepo.findByIdAnyOrganization.mockResolvedValue(sampleJobs[1]); // belongs to org-c2

    await expect(
      service.getOperationalJobDetail('cust-1', 'org-c1', 'job-c2'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows Operations retry on eligible failed job with audit log and blocks suspended orgs', async () => {
    orgContext.resolve.mockRejectedValue(new ForbiddenException('Not org member'));
    jobsRepo.findByIdAnyOrganization.mockResolvedValue(sampleJobs[1]);
    jobsRepo.retry.mockResolvedValue({ ...sampleJobs[1], status: ConversionJobStatus.QUEUED });
    queue.enqueue.mockResolvedValue(undefined);

    const retried = await service.retry('ops-admin', undefined, 'job-c2', 'Redis recovered');
    expect(retried.status).toBe(ConversionJobStatus.QUEUED);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'ops-admin',
        organizationId: 'org-c2',
        action: 'CONVERSION_JOB_RETRIED',
        resourceId: 'job-c2',
      }),
    );

    organizations.findAll.mockResolvedValue([{ ...orgManaged, status: 'SUSPENDED' }]);
    await expect(service.retry('ops-admin', undefined, 'job-c2')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('returns real worker health and latest completed timestamp', async () => {
    queue.getHealth.mockResolvedValue({
      workerEnabled: true,
      queueConnected: true,
      workerAvailable: true,
      workerCount: 1,
      waiting: 2,
      active: 1,
      completed: 10,
      failed: 1,
      delayed: 0,
      checkedAt: '2026-12-01T00:00:00Z',
    });
    jobsRepo.findLatestCompletedAt.mockResolvedValue(new Date('2026-12-01T00:00:00Z'));

    const health = await service.getWorkerHealth('ops-admin');
    expect(health.queueConnected).toBe(true);
    expect(health.workerCount).toBe(1);
    expect(health.lastCompletedAt).toBe('2026-12-01T00:00:00.000Z');
  });
});
