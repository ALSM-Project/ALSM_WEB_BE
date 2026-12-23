import { ProjectService } from '../src/modules/projects/application/project.service';
import { ConversionType, ProjectStatus } from '../src/modules/projects/domain/project.types';

describe('ProjectService Team Lead resolution', () => {
  const base = {
    organizationId: 'org-a',
    name: 'Project',
    conversionType: ConversionType.COBOL_TO_JAVA,
    status: ProjectStatus.IN_PROGRESS,
    createdBy: 'creator',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const users: Record<string, any> = {
    'lead-active': { id: 'lead-active', email: 'active@alsm.io', fullName: 'Active Lead', isActive: true, isLocked: false },
    'lead-inactive': { id: 'lead-inactive', email: 'gone@alsm.io', fullName: 'Former Lead', isActive: false, isLocked: false },
    'lead-nameless': { id: 'lead-nameless', email: 'noname@alsm.io', fullName: '', isActive: true, isLocked: false },
  };

  const build = () => {
    const projects = {
      findAll: jest.fn().mockResolvedValue([
        { ...base, id: 'p-legacy', assignedTeamLeadId: 'lead-active' }, // legacy: no stored name
        { ...base, id: 'p-stale', assignedTeamLeadId: 'lead-active', assignedTeamLeadName: 'Old Name' },
        { ...base, id: 'p-inactive', assignedTeamLeadId: 'lead-inactive' },
        { ...base, id: 'p-nameless', assignedTeamLeadId: 'lead-nameless' },
        { ...base, id: 'p-missing', assignedTeamLeadId: 'lead-deleted', assignedTeamLeadName: 'Stored Name' },
        { ...base, id: 'p-unassigned' },
      ]),
    };
    const rbac = {
      getUserById: jest.fn(async (id: string) => users[id] ?? null),
      getAllUsers: jest.fn(async () => Object.values(users)),
    };
    const service = new ProjectService(
      projects as any,
      { resolve: jest.fn() } as any,
      { require: jest.fn() } as any,
      { append: jest.fn() } as any,
      undefined,
      rbac as any,
    );
    return service;
  };

  const run = async (): Promise<Record<string, any>> =>
    Object.fromEntries((await build().list('admin', undefined, true)).map((p) => [p.id, p as any]));

  it('fills a missing or stale Team Lead name from the live user record', async () => {
    const byId = await run();
    expect(byId['p-legacy'].assignedTeamLeadName).toBe('Active Lead');
    expect(byId['p-stale'].assignedTeamLeadName).toBe('Active Lead');
    expect(byId['p-legacy'].assignedTeamLeadStatus).toBe('ACTIVE');
  });

  it('keeps the real name of an inactive Team Lead and flags the account', async () => {
    const byId = await run();
    expect(byId['p-inactive'].assignedTeamLeadName).toBe('Former Lead');
    expect(byId['p-inactive'].assignedTeamLeadStatus).toBe('INACTIVE');
  });

  it('falls back to the email when the account has no full name', async () => {
    const byId = await run();
    expect(byId['p-nameless'].assignedTeamLeadName).toBe('noname@alsm.io');
  });

  it('keeps the stored name but marks the lead unavailable when the user record is gone', async () => {
    const byId = await run();
    expect(byId['p-missing'].assignedTeamLeadName).toBe('Stored Name');
    expect(byId['p-missing'].assignedTeamLeadStatus).toBe('UNAVAILABLE');
  });

  it('adds nothing for an unassigned project and never changes the assignment id', async () => {
    const byId = await run();
    expect(byId['p-unassigned'].assignedTeamLeadStatus).toBeUndefined();
    expect(byId['p-unassigned'].assignedTeamLeadId).toBeUndefined();
    expect(byId['p-missing'].assignedTeamLeadId).toBe('lead-deleted');
  });
});
