import { Types } from 'mongoose';
import {
  isEnterpriseContractSigned,
  syncSignedContractToCrmLead,
  syncUnsyncedSignedContracts,
  type DbWithCollections,
} from '../src/modules/crm/application/contract-lead-sync.helper';
import { SalesCrmService } from '../src/modules/crm/application/sales-crm.service';
import { LeadStatus } from '../src/modules/crm/domain/lead.types';

function createInMemoryDb(seed?: {
  leads?: any[];
  contracts?: any[];
  organizations?: any[];
  users?: any[];
}): { db: DbWithCollections; collections: Record<string, any[]> } {
  const collections: Record<string, any[]> = {
    leads: [...(seed?.leads ?? [])],
    contracts: [...(seed?.contracts ?? [])],
    organizations: [...(seed?.organizations ?? [])],
    users: [...(seed?.users ?? [])],
  };

  const matches = (doc: any, filter: Record<string, any>): boolean => {
    for (const [key, val] of Object.entries(filter || {})) {
      if (key === '$or') {
        if (!Array.isArray(val) || !val.some((clause) => matches(doc, clause))) return false;
        continue;
      }
      if (key === '$and') {
        if (!Array.isArray(val) || !val.every((clause) => matches(doc, clause))) return false;
        continue;
      }
      const actual = key.split('.').reduce((acc: any, part) => (acc == null ? undefined : acc[part]), doc);
      if (val && typeof val === 'object' && !(val instanceof Types.ObjectId) && !(val instanceof Date)) {
        if ('$exists' in val) {
          if (val.$exists ? actual === undefined : actual !== undefined) return false;
          continue;
        }
        if ('$in' in val) {
          if (!val.$in.includes(actual)) return false;
          continue;
        }
        if ('$nin' in val) {
          if (val.$nin.includes(actual)) return false;
          continue;
        }
        if ('$regex' in val) {
          const re = new RegExp(val.$regex, val.$options || '');
          if (!re.test(String(actual ?? ''))) return false;
          continue;
        }
      }
      if (Array.isArray(actual)) {
        const subKey = key.includes('.') ? key.split('.').slice(1).join('.') : null;
        if (!subKey && actual.some((el) => String(el) === String(val))) continue;
      }
      if (key === 'contracts.id' || key === 'contracts.contractNumber') {
        const field = key.split('.')[1];
        const list = Array.isArray(doc.contracts) ? doc.contracts : [];
        if (!list.some((item: any) => String(item?.[field]) === String(val))) return false;
        continue;
      }
      if (String(actual ?? '') !== String(val ?? '')) return false;
    }
    return true;
  };

  const db: DbWithCollections = {
    collection(name: string) {
      if (!collections[name]) collections[name] = [];
      return {
        async findOne(filter: Record<string, any>) {
          return collections[name].find((doc) => matches(doc, filter)) ?? null;
        },
        find(filter: Record<string, any>) {
          const matched = collections[name].filter((doc) => matches(doc, filter));
          return {
            sort(spec: Record<string, number>) {
              const sorted = [...matched].sort((a, b) => {
                for (const [field, dir] of Object.entries(spec)) {
                  const va = a[field] instanceof Date ? a[field].getTime() : String(a[field] ?? '');
                  const vb = b[field] instanceof Date ? b[field].getTime() : String(b[field] ?? '');
                  if (va < vb) return dir >= 0 ? -1 : 1;
                  if (va > vb) return dir >= 0 ? 1 : -1;
                }
                return 0;
              });
              return {
                async toArray() {
                  return sorted;
                },
              };
            },
            async toArray() {
              return matched;
            },
          };
        },
        async insertOne(doc: Record<string, any>) {
          collections[name].push(doc);
          return { insertedId: doc._id };
        },
        async updateOne(filter: Record<string, any>, update: Record<string, any>) {
          const idx = collections[name].findIndex((doc) => matches(doc, filter));
          if (idx >= 0 && update.$set) {
            collections[name][idx] = { ...collections[name][idx], ...update.$set };
            return { matchedCount: 1, modifiedCount: 1 };
          }
          return { matchedCount: 0, modifiedCount: 0 };
        },
      };
    },
  };

  return { db, collections };
}

describe('Contract-to-CRM Lead Sync & Chronological Ordering', () => {
  it('ignores unsigned draft contracts', async () => {
    const contractId = new Types.ObjectId();
    const draft = {
      _id: contractId,
      contractNumber: 'ALSM-CTR-2026-0001',
      status: 'DRAFT',
      lifecycleStatus: 'DRAFT',
      signingProcess: { providerSigningStatus: 'SIGNED', customerSigningStatus: 'NOT_SIGNED' },
    };
    const { db, collections } = createInMemoryDb({ contracts: [draft] });

    expect(isEnterpriseContractSigned(draft)).toBe(false);
    const leadId = await syncSignedContractToCrmLead(db, draft);
    expect(leadId).toBeNull();
    expect(collections.leads).toHaveLength(0);
  });

  it('creates a WON CRM lead when a standalone contract finishes signing', async () => {
    const platformOrgId = new Types.ObjectId();
    const contractId = new Types.ObjectId();
    const createdAt = new Date('2026-11-18T08:00:00.000Z');
    const signedAt = new Date('2026-11-18T09:30:00.000Z');

    const contract = {
      _id: contractId,
      contractNumber: 'ALSM-CTR-2026-1111',
      title: 'Enterprise Modernization Agreement - Acme Corp',
      plan: 'Enterprise',
      organizationId: new Types.ObjectId(),
      organizationName: 'Acme Corp',
      totalValue: 550000000,
      currency: 'VND',
      status: 'SIGNED',
      lifecycleStatus: 'COMPLETED',
      effectiveDate: '2026-11-18',
      signedDate: '2026-11-18',
      createdAt,
      updatedAt: signedAt,
      customer: {
        companyName: 'Acme Corp',
        representativeName: 'Nguyen Van A',
        representativeTitle: 'CEO',
        contactEmail: 'ceo@acme.vn',
        contactPhone: '0901234567',
        taxId: '0101234567',
        businessAddress: 'Hanoi',
      },
      signingProcess: {
        providerSigningStatus: 'SIGNED',
        customerSigningStatus: 'SIGNED',
        customerSigner: {
          name: 'Nguyen Van A',
          email: 'ceo@acme.vn',
          signedAt: signedAt.toISOString(),
        },
      },
    };

    const { db, collections } = createInMemoryDb({
      organizations: [{ _id: platformOrgId, type: 'PLATFORM', name: 'ALSM System Administrator' }],
      contracts: [contract],
    });

    const leadId = await syncSignedContractToCrmLead(db, contract);
    expect(leadId).toBeTruthy();
    expect(collections.leads).toHaveLength(1);
    expect(collections.leads[0]).toMatchObject({
      source: 'CONTRACT',
      sourceReference: `contract_${contractId.toString()}`,
      stage: 'WON',
      status: LeadStatus.CONVERTED,
      company: 'Acme Corp',
      contactName: 'Nguyen Van A',
      contactEmail: 'ceo@acme.vn',
      dealValue: 550000000,
      createdAt,
      lastContactAt: signedAt,
    });
    expect(collections.leads[0].contracts).toHaveLength(1);
    expect(collections.contracts[0].leadId.toString()).toBe(leadId);
    expect(collections.contracts[0].crmLeadSyncedAt).toBeInstanceOf(Date);
  });

  it('creates separate CRM lead entries per distinct signed contract for the same customer email', async () => {
    const orgId = new Types.ObjectId();
    const ctr1Id = new Types.ObjectId();
    const ctr2Id = new Types.ObjectId();

    const ctr1 = {
      _id: ctr1Id,
      contractNumber: 'ALSM-CTR-2026-0001',
      title: 'Contract 1',
      totalValue: 100000000,
      status: 'SIGNED',
      lifecycleStatus: 'COMPLETED',
      createdAt: new Date('2026-11-18T08:00:00.000Z'),
      customer: { companyName: 'Beta JSC', representativeName: 'Tran B', contactEmail: 'b@beta.vn' },
      signingProcess: { providerSigningStatus: 'SIGNED', customerSigningStatus: 'SIGNED' },
    };
    const ctr2 = {
      _id: ctr2Id,
      contractNumber: 'ALSM-CTR-2026-0002',
      title: 'Contract 2',
      totalValue: 200000000,
      status: 'SIGNED',
      lifecycleStatus: 'COMPLETED',
      createdAt: new Date('2026-11-20T08:00:00.000Z'),
      customer: { companyName: 'Beta JSC', representativeName: 'Tran B', contactEmail: 'b@beta.vn' },
      signingProcess: { providerSigningStatus: 'SIGNED', customerSigningStatus: 'SIGNED' },
    };

    const { db, collections } = createInMemoryDb({
      organizations: [{ _id: orgId, type: 'PLATFORM' }],
      contracts: [ctr2, ctr1],
    });

    await syncUnsyncedSignedContracts(db);

    expect(collections.leads).toHaveLength(2);
    expect(collections.leads[0].contracts[0].contractNumber).toBe('ALSM-CTR-2026-0001');
    expect(collections.leads[1].contracts[0].contractNumber).toBe('ALSM-CTR-2026-0002');
  });

  it('SalesCrmService.listLeads reconciles signed contracts, preserves org filter on search, and sorts newest-to-oldest', async () => {
    const orgId = new Types.ObjectId();
    const execMock = jest.fn().mockResolvedValue([]);
    const leanMock = jest.fn().mockReturnValue({ exec: execMock });
    const sortMock = jest.fn().mockReturnValue({ lean: leanMock, exec: execMock });
    const selectMock = jest.fn().mockReturnValue({ sort: sortMock, lean: leanMock, exec: execMock });
    const findMock = jest.fn().mockReturnValue({ select: selectMock, sort: sortMock });

    const { db, collections } = createInMemoryDb({
      organizations: [{ _id: orgId, type: 'PLATFORM' }],
      contracts: [
        {
          _id: new Types.ObjectId(),
          contractNumber: 'ALSM-CTR-2026-OLD',
          title: 'Old Contract',
          status: 'ACTIVE',
          lifecycleStatus: 'COMPLETED',
          totalValue: 10000,
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
          customer: { companyName: 'Old Co', representativeName: 'Old Rep', contactEmail: 'old@co.vn' },
          signingProcess: { providerSigningStatus: 'SIGNED', customerSigningStatus: 'SIGNED' },
        },
      ],
    });

    const leadModel = {
      db,
      find: findMock,
    } as any;
    const service = new SalesCrmService(leadModel, {} as any, { append: jest.fn() } as any);

    await service.listLeads(orgId.toString(), { search: 'Old' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(collections.leads).toHaveLength(1);
    expect(findMock).toHaveBeenCalledTimes(1);
    const filterArg = findMock.mock.calls[0][0];
    expect(Array.isArray(filterArg.$and)).toBe(true);
    expect(filterArg.$and).toHaveLength(2);
    expect(sortMock).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
  });
});

