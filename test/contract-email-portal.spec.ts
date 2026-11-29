import { ConfigService } from '@nestjs/config';
import { ContractAggregateService } from '../src/modules/crm/application/contract-aggregate.service';

type Audience = 'STAFF' | 'CUSTOMER';
const portalLink = Reflect.get(ContractAggregateService.prototype, 'getContractPortalUrl') as (
  this: { config: ConfigService },
  path: string,
  audience?: Audience,
) => string | undefined;

function link(path: string, audience?: Audience, settings: Record<string, string> = {}) {
  return portalLink.call({
    config: new ConfigService({
      NODE_ENV: 'production',
      STAFF_PORTAL_URL: 'https://staff.alsmplatform.id.vn',
      CONTRACT_PORTAL_URL: 'https://user.alsmplatform.id.vn',
      PARTNER_PORTAL_URL: 'https://workspace.alsmplatform.id.vn',
      ...settings,
    }),
  }, path, audience);
}

describe('contract email portal routing', () => {
  it('keeps staff lead links on the Staff Portal', () => {
    const path = '/crm/leads/test-lead';
    expect(link(path, 'STAFF')).toBe(`https://staff.alsmplatform.id.vn${path}`);
    expect(link(path)).toBe(`https://staff.alsmplatform.id.vn${path}`);
  });

  it('uses the customer contract portal independently of the Staff and Workspace URLs', () => {
    const path = '/contracts';
    expect(link(path, 'CUSTOMER')).toBe(`https://user.alsmplatform.id.vn${path}`);
  });

  it('rejects a non-HTTPS staff origin in production', () => {
    expect(link('/crm/leads/test-lead', 'STAFF', { STAFF_PORTAL_URL: 'http://localhost:3002' })).toBeUndefined();
  });
});
