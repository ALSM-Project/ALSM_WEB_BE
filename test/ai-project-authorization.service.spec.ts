import { ForbiddenException } from '@nestjs/common';
import { AiProjectAuthorizationService } from '../src/modules/validation/application/ai-project-authorization.service';

describe('AI contract and project authorization', () => {
  function fixture(managed = false) {
    const org = {
      id: 'organization-a',
      status: 'ACTIVE',
      serviceMode: managed ? 'ALSM_MANAGED' : 'CUSTOMER_SELF_SERVICE',
      aiPrivacyPolicy: 'EXTERNAL_AI_ALLOWED',
      limits: { aiValidationEnabled: true, aiSuggestedFixEnabled: true },
      aiConsent: { policy: 'EXTERNAL_AI_ALLOWED', validation: true, suggestedFix: true },
      members: [{ userId: 'actor', role: 'MEMBER' }],
    };
    const permissions = {
      getEffectivePermissions: jest.fn().mockResolvedValue(['conversion.execute', 'quality-review.manage']),
      getUserRoles: jest.fn().mockResolvedValue(['CONVERSION_STAFF']),
    };
    const assignment = {
      requireAssignment: jest.fn().mockResolvedValue(undefined),
    };
    const contracts = { assertProjectAction: jest.fn().mockResolvedValue(undefined) };
    const service = new AiProjectAuthorizationService(
      { resolve: jest.fn().mockResolvedValue(org) } as never,
      { getForOrganization: jest.fn().mockResolvedValue({ id: 'project-a' }) } as never,
      assignment as never, permissions as never, contracts as never,
    );
    const apply = () => service.require('actor', 'organization-a', 'project-a', true);
    const validate = () => service.require('actor', 'organization-a', 'project-a', false);
    return { service, apply, validate, org, permissions, assignment, contracts };
  }

  it('checks both current project assignment and contract for Internal Staff', async () => {
    const f = fixture(true);
    await expect(f.apply()).resolves.toBeUndefined();
    expect(f.assignment.requireAssignment).toHaveBeenCalledWith('actor', 'organization-a', 'project-a');
    expect(f.contracts.assertProjectAction).toHaveBeenCalledWith(
      'project-a', 'organization-a', 'CONVERSION_START', expect.objectContaining({ managed: true }),
    );
  });

  it('rejects a partner with a Managed project even if the partner has the review permission', async () => {
    const f = fixture(true);
    f.permissions.getUserRoles.mockResolvedValue(['PARTNER']);
    await expect(f.apply()).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.contracts.assertProjectAction).not.toHaveBeenCalled();
  });

  it('rejects a platform-based member without explicit correction permission', async () => {
    const f = fixture();
    f.permissions.getEffectivePermissions.mockResolvedValue(['conversion.execute']);
    await expect(f.apply()).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('authorizes a Platform-based owner with the self-service permission', async () => {
    const f = fixture();
    f.permissions.getEffectivePermissions.mockResolvedValue(['conversion.execute']);
    f.permissions.getUserRoles.mockResolvedValue(['ORGANIZATION_OWNER']);
    await expect(f.validate()).resolves.toBeUndefined();
    expect(f.contracts.assertProjectAction).toHaveBeenCalledWith(
      'project-a', 'organization-a', 'CONVERSION_START', expect.objectContaining({ managed: false }),
    );
  });

  it.each(['OWNER', 'ORGANIZATION_OWNER'])('recognizes the workspace %s with a platform Partner role', async (role) => {
    const f = fixture();
    f.org.members[0].role = role;
    f.permissions.getUserRoles.mockResolvedValue(['PARTNER']);
    f.permissions.getEffectivePermissions.mockResolvedValue([]);

    await expect(f.validate()).resolves.toBeUndefined();
    expect(f.contracts.assertProjectAction).toHaveBeenCalledWith(
      'project-a', 'organization-a', 'CONVERSION_START', expect.objectContaining({ managed: false }),
    );
    await expect(f.apply()).rejects.toMatchObject({ response: { code: 'AI_PROJECT_ACCESS_DENIED' } });
  });

  it('does not infer ownership from a Partner platform role or another member', async () => {
    const f = fixture();
    f.org.members.push({ userId: 'other-user', role: 'OWNER' });
    f.permissions.getUserRoles.mockResolvedValue(['PARTNER']);
    f.permissions.getEffectivePermissions.mockResolvedValue([]);

    await expect(f.validate()).rejects.toMatchObject({ response: { code: 'AI_PROJECT_ACCESS_DENIED' } });
    expect(f.contracts.assertProjectAction).not.toHaveBeenCalled();
  });

  it('requires the Managed review permission even when self-service conversion is allowed', async () => {
    const f = fixture(true);
    f.org.members[0].role = 'OWNER';
    f.permissions.getEffectivePermissions.mockResolvedValue(['conversion.execute']);
    await expect(f.validate()).rejects.toMatchObject({ response: { code: 'AI_PROJECT_ACCESS_DENIED' } });
    expect(f.contracts.assertProjectAction).not.toHaveBeenCalled();
  });

  it.each([
    ['TRIAL', 'AI_ORGANIZATION_TRIAL'],
    ['SUSPENDED', 'AI_ORGANIZATION_SUSPENDED'],
    [undefined, 'AI_ORGANIZATION_INACTIVE'],
  ])('reports the reason for blocking an organization with status %s', async (status, code) => {
    const f = fixture();
    Object.assign(f.org, { status });
    await expect(f.validate()).rejects.toMatchObject({ response: { code } });
  });

  it('reports missing consent separately for an authorized Platform-based owner', async () => {
    const f = fixture();
    f.org.aiConsent.validation = false;
    await expect(f.validate()).rejects.toMatchObject({ response: { code: 'AI_ORGANIZATION_CONSENT_REQUIRED' } });
    expect(f.contracts.assertProjectAction).not.toHaveBeenCalled();
  });

  it('does not let consent override the platform entitlement', async () => {
    const f = fixture();
    f.org.limits.aiValidationEnabled = false;
    await expect(f.validate()).rejects.toMatchObject({ response: { code: 'AI_PLATFORM_ENTITLEMENT_REQUIRED' } });
    expect(f.contracts.assertProjectAction).not.toHaveBeenCalled();
  });

  it('does not use stale consent or assignment on a live recheck', async () => {
    const f = fixture(true);
    await f.apply();
    f.assignment.requireAssignment.mockRejectedValue(new ForbiddenException('Unassigned'));
    await expect(f.apply()).rejects.toThrow('Unassigned');
    f.assignment.requireAssignment.mockResolvedValue(undefined);
    f.org.aiConsent.validation = false;
    await expect(f.apply()).rejects.toMatchObject({ response: { code: 'AI_ORGANIZATION_CONSENT_REQUIRED' } });
  });

  it('does not permit an operation after the contract guard rejects it', async () => {
    const f = fixture();
    f.contracts.assertProjectAction.mockRejectedValue(new ForbiddenException('Contract expired'));
    await expect(f.apply()).rejects.toThrow('Contract expired');
  });

  it('rejects a cross-organization project scope', async () => {
    const f = fixture();
    await expect(f.service.require('actor', 'organization-b', 'project-a', false))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(f.assignment.requireAssignment).not.toHaveBeenCalled();
  });
});
