import { ExecutionContext } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  contractState,
  isManagedWork,
  selectContract,
  workspaceServiceMode,
} from '../src/modules/crm/domain/contract-entitlement';
import { findContractWorkspace } from '../src/modules/crm/application/contract-provisioning';
import { ManagedWorkGuard } from '../src/modules/conversions/presentation/managed-work.guard';

const now = new Date('2026-12-16T00:00:00.000Z');
const active = (extra: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(),
  status: 'ACTIVE',
  activationStatus: 'COMPLETED',
  endDate: '2027-12-07',
  serviceMode: 'SELF_SERVICE_CONVERSION',
  ...extra,
});

describe('contract entitlement', () => {
  it.each([
    [{}, 'EFFECTIVE'],
    [{ activationStatus: 'FAILED' }, 'PENDING_ACTIVATION'],
    [{ status: 'SIGNED', activationStatus: undefined }, 'PENDING_ACTIVATION'],
    [{ billingTerms: { mode: 'ONE_TIME' } }, 'PENDING_ACTIVATION'],
    [{ endDate: '2026-12-15' }, 'EXPIRED'],
    [{ endDate: '2026-12-16' }, 'EFFECTIVE'],
    [{ status: 'SUSPENDED' }, 'SUSPENDED'],
    [{ status: 'TERMINATED' }, 'TERMINATED'],
    [{ lifecycleStatus: 'TERMINATED' }, 'TERMINATED'],
  ])('reads %j as %s', (extra, state) => {
    expect(contractState(active(extra), now)).toBe(state);
  });

  it('follows the workspace link when several contracts are in force', () => {
    const older = active({ activatedAt: new Date('2026-01-01') });
    const newer = active({ activatedAt: new Date('2026-06-01') });
    expect(selectContract([older, newer], {}, { now }).contract).toBe(newer);
    expect(selectContract([older, newer], { contractId: older._id }, { now }).contract).toBe(older);
  });

  it('never lets a finished contract win over one in force, even when the workspace still points to it', () => {
    const expired = active({ endDate: '2026-01-01' });
    const valid = active();
    const result = selectContract([expired, valid], { contractId: expired._id }, { now });
    expect(result).toMatchObject({ contract: valid, state: 'EFFECTIVE' });
  });

  it('stores one service mode for every historical spelling', () => {
    expect(workspaceServiceMode('WE_CONVERT_FOR_YOU')).toBe('ALSM_MANAGED');
    for (const mode of ['SELF_SERVICE', 'SELF_SERVICE_CONVERSION', 'HYBRID', undefined]) {
      expect(workspaceServiceMode(mode)).toBe('CUSTOMER_SELF_SERVICE');
    }
    expect(isManagedWork({ serviceMode: 'CUSTOMER_SELF_SERVICE' }, { serviceType: 'MANAGED' })).toBe(true);
    expect(isManagedWork({ serviceMode: 'CUSTOMER_SELF_SERVICE' }, { serviceType: 'SELF_SERVICE' })).toBe(false);
  });
});

describe('contract workspace lookup', () => {
  const signer = { _id: new Types.ObjectId(), email: 'signer@example.test' };
  const database = (workspace: unknown, owned: unknown[]) => ({
    collection: (name: string) => ({
      findOne: jest.fn().mockResolvedValue(name === 'users' ? signer : workspace),
      find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue(owned) }),
    }),
  });
  const contract = { signingProcess: { customerSigner: { authenticatedUserId: String(signer._id) } } };

  it('refuses a contract that names a workspace that does not exist', async () => {
    await expect(findContractWorkspace(database(null, []), { ...contract, organizationId: new Types.ObjectId() }))
      .rejects.toMatchObject({ response: { code: 'CONTRACT_WORKSPACE_MISSING' } });
  });

  it('upgrades the single workspace of the signer and refuses to choose between several', async () => {
    const workspace = { _id: new Types.ObjectId(), status: 'TRIAL' };
    await expect(findContractWorkspace(database(null, [workspace]), contract)).resolves.toBe(workspace);
    await expect(findContractWorkspace(database(null, [workspace, {}]), contract))
      .rejects.toMatchObject({ response: { code: 'CONTRACT_WORKSPACE_AMBIGUOUS' } });
    await expect(findContractWorkspace(database(null, []), contract)).resolves.toBeNull();
  });
});

describe('ManagedWorkGuard', () => {
  const project = { id: 'p1', organizationId: 'o1', serviceType: 'MANAGED' };
  const build = (options: { roles?: string[]; permissions?: string[]; member?: boolean; found?: typeof project | null } = {}) =>
    new ManagedWorkGuard(
      {
        // The real repository answers null when no organization is given.
        findById: jest.fn().mockResolvedValue(null),
        findUnscopedById: jest.fn().mockResolvedValue(options.found === undefined ? project : options.found),
      } as never,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'o1',
          serviceMode: 'CUSTOMER_SELF_SERVICE',
          members: options.member === false ? [] : [{ userId: 'u1', role: 'OWNER' }],
        }),
      } as never,
      { findByIdAnyOrganization: jest.fn().mockResolvedValue({ projectId: 'p1' }) } as never,
      {
        getUserRoles: jest.fn().mockResolvedValue(options.roles ?? ['PARTNER']),
        getEffectivePermissions: jest.fn().mockResolvedValue(options.permissions ?? []),
      } as never,
    );
  const context = (params: Record<string, string>) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u1' }, params }) }) }) as unknown as ExecutionContext;

  it.each<Record<string, string>>([{ projectId: 'p1' }, { id: 'job-1' }])('refuses the partner on a managed project (%j)', async (params) => {
    await expect(build().canActivate(context(params)))
      .rejects.toMatchObject({ response: { code: 'MANAGED_SERVICE_STAFF_ONLY' } });
  });

  it('refuses a caller outside the organization', async () => {
    await expect(build({ member: false }).canActivate(context({ projectId: 'p1' })))
      .rejects.toMatchObject({ response: { code: 'ORGANIZATION_ACCESS_DENIED' } });
  });

  it('does not let a request through when the project cannot be found', async () => {
    await expect(build({ found: null }).canActivate(context({ projectId: 'p1' })))
      .rejects.toMatchObject({ response: { code: 'PROJECT_NOT_FOUND' } });
  });

  it('lets staff and self-service customers holding the PARTNER role work', async () => {
    await expect(build({ roles: ['CONVERSION_STAFF'] }).canActivate(context({ projectId: 'p1' }))).resolves.toBe(true);
    await expect(build({ permissions: ['partner_project.start_conversion'] }).canActivate(context({ projectId: 'p1' }))).resolves.toBe(true);
    await expect(build({ found: { ...project, serviceType: 'SELF_SERVICE' } }).canActivate(context({ projectId: 'p1' }))).resolves.toBe(true);
  });
});
