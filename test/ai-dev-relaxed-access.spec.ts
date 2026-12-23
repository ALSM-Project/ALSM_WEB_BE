import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { AiProjectAuthorizationService } from '../src/modules/validation/application/ai-project-authorization.service';
import { AiValidationRuntimeGuard } from '../src/modules/validation/application/ai-validation-runtime.guard';
import { isAiDevAccessRelaxed } from '../src/modules/validation/domain/ai-dev-access';

const config = (values: Record<string, unknown>) =>
  ({ get: jest.fn((key: string) => values[key]) }) as unknown as ConfigService;

describe('AI_DEV_RELAXED_ACCESS', () => {
  it('is on only when set to true and never in production', () => {
    const on = (key: string) => (key === 'AI_DEV_RELAXED_ACCESS' ? 'true' : undefined);
    expect(isAiDevAccessRelaxed(on, 'development')).toBe(true);
    expect(isAiDevAccessRelaxed(on, 'production')).toBe(false);
    expect(isAiDevAccessRelaxed(() => undefined, 'development')).toBe(false);
    expect(isAiDevAccessRelaxed(() => false, 'development')).toBe(false);
  });

  describe('authorization', () => {
    // A self-service workspace whose owner has no role, no consent and no entitlement.
    const build = (relaxed: boolean) => {
      const org = {
        id: 'organization-a',
        status: 'TRIAL',
        serviceMode: 'CUSTOMER_SELF_SERVICE',
        aiPrivacyPolicy: 'RULE_BASED_ONLY',
        limits: {},
        members: [{ userId: 'actor', role: 'MEMBER' }],
      };
      const permissions = {
        getEffectivePermissions: jest.fn().mockResolvedValue([]),
        getUserRoles: jest.fn().mockResolvedValue([]),
      };
      const assignment = { requireAssignment: jest.fn().mockRejectedValue(new ForbiddenException()) };
      const contracts = { assertProjectAction: jest.fn() };
      const service = new AiProjectAuthorizationService(
        { resolve: jest.fn().mockResolvedValue(org) } as never,
        { getForOrganization: jest.fn().mockResolvedValue({ id: 'project-a', isDemo: true }) } as never,
        assignment as never,
        permissions as never,
        contracts as never,
        config({ AI_DEV_RELAXED_ACCESS: relaxed }),
      );
      return { service, assignment, permissions, contracts };
    };

    it('is refused for such an organization by default', async () => {
      const f = build(false);
      await expect(f.service.require('actor', 'organization-a', 'project-a', true)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('lets AI validation and AI Suggested Fix through, without the other checks', async () => {
      const f = build(true);
      await expect(f.service.require('actor', 'organization-a', 'project-a', false)).resolves.toBeUndefined();
      await expect(f.service.require('actor', 'organization-a', 'project-a', true)).resolves.toBeUndefined();
      expect(f.permissions.getEffectivePermissions).not.toHaveBeenCalled();
      expect(f.assignment.requireAssignment).not.toHaveBeenCalled();
      expect(f.contracts.assertProjectAction).not.toHaveBeenCalled();
    });

    it('still refuses a caller asking for another organization', async () => {
      const f = build(true);
      await expect(f.service.require('actor', 'organization-b', 'project-a', true)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('runtime guard', () => {
    const validator = { getMetadata: jest.fn().mockReturnValue({ provider: 'openai', model: 'm', promptVersion: 'p' }) };
    const guardFor = (relaxed: boolean) =>
      new AiValidationRuntimeGuard(
        config({
          AI_VALIDATION_ENABLED: true,
          AI_PROVIDER: 'openai',
          AI_PROVIDER_PRIVACY_APPROVED: true,
          AI_DEV_RELAXED_ACCESS: relaxed,
        }),
        validator as never,
        validator as never,
      );
    const ruleBasedOrg = { aiPrivacyPolicy: 'RULE_BASED_ONLY', limits: {} } as never;

    it('blocks an organization that disabled external AI by default', () => {
      expect(() => guardFor(false).assertAvailable(undefined, { organization: ruleBasedOrg })).toThrow(
        ForbiddenException,
      );
    });

    it('allows it when the test switch is on', () => {
      expect(guardFor(true).assertAvailable(undefined, { organization: ruleBasedOrg })).toMatchObject({
        provider: 'openai',
      });
    });
  });
});
