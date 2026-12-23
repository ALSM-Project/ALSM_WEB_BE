import { ListPartnersService } from '../src/modules/partners/application/list-partners.service';
import { PartnerRecord, PartnerStatus } from '../src/modules/partners/domain/partner.types';

const partner = (id: string, name: string): PartnerRecord => ({
  id,
  name,
  contactEmail: `${id}@example.com`,
  contactName: name,
  primaryDomain: `${id}.example.com`,
  status: PartnerStatus.ACTIVE,
  completedExportCount: 0,
  createdBy: 'admin',
  createdAt: new Date(),
  updatedAt: new Date(),
});

describe('ListPartnersService staff scoping', () => {
  const all = [partner('p1', 'Evergreen Health'), partner('p2', 'Vector Data'), partner('p3', 'Canyon Apparel')];
  const repo = { list: jest.fn().mockResolvedValue(all), findByEmail: jest.fn(), create: jest.fn() };
  const orgs = {
    findById: jest.fn(async (id: string) => (id === 'org-vector' ? { id, name: ' vector data ' } : null)),
  } as any;

  it('returns every partner when the caller is not scoped to assignments', async () => {
    const scope = { listAssignedProjectsIfStaffScoped: jest.fn().mockResolvedValue(null) } as any;
    const service = new ListPartnersService(repo as any, scope, orgs);
    await expect(service.execute({}, { userId: 'lead-1' })).resolves.toHaveLength(3);
  });

  it('limits Conversion Staff to partners that own an assigned project (by id or organisation name)', async () => {
    const scope = {
      listAssignedProjectsIfStaffScoped: jest
        .fn()
        .mockResolvedValue([{ organizationId: 'p1' }, { organizationId: 'org-vector' }]),
    } as any;
    const service = new ListPartnersService(repo as any, scope, orgs);
    const result = await service.execute({}, { userId: 'staff-1' });
    expect(result.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('shows nothing to a staff member with no assignments', async () => {
    const scope = { listAssignedProjectsIfStaffScoped: jest.fn().mockResolvedValue([]) } as any;
    const service = new ListPartnersService(repo as any, scope, orgs);
    await expect(service.execute({}, { userId: 'staff-2' })).resolves.toEqual([]);
  });

  it('never scopes platform admins', async () => {
    const scope = { listAssignedProjectsIfStaffScoped: jest.fn() } as any;
    const service = new ListPartnersService(repo as any, scope, orgs);
    await expect(service.execute({}, { userId: 'a', isPlatformAdmin: true })).resolves.toHaveLength(3);
    expect(scope.listAssignedProjectsIfStaffScoped).not.toHaveBeenCalled();
  });
});
