import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Connection, Model, Types } from 'mongoose';
import { AuditLog } from '../src/modules/audit/infrastructure/audit-log.schema';
import { Organization } from '../src/modules/organizations/infrastructure/organization.schema';
import { User } from '../src/modules/users/infrastructure/user.schema';
import { ActivateCrmLeadService } from '../src/modules/crm/application/activate-crm-lead.service';
import { Lead } from '../src/modules/crm/infrastructure/lead.schema';
import { ContractAggregate, ContractVersion } from '../src/modules/crm/infrastructure/contract-aggregate.schema';
import { LeadStatus } from '../src/modules/crm/domain/lead.types';
import { calculateFinalEvidenceManifestSha256 } from '../src/modules/crm/domain/contract-final-evidence';

type MockFn = jest.Mock;

interface TestLead {
  _id: Types.ObjectId;
  id: string;
  status: LeadStatus;
  revision: number;
  stage: 'NEW' | 'CONTACTED' | 'QUALIFIED' | 'PROPOSAL' | 'WON' | 'LOST';
  company: string;
  contactName: string;
  contactEmail: string;
  organizationId: Types.ObjectId;
  contracts: Array<{ id: string; plan?: string; status: string }>;
  convertedOrganizationId?: Types.ObjectId;
  provisioning?: { status: 'COMPLETED'; organizationId: string; adminLinked: boolean };
  save: MockFn;
}

describe('ActivateCrmLeadService (UC-64)', () => {
  const ACTOR_ID = '6a8d90b0569ea93e27ad862c';
  const LEAD_ID = '6ad586fe9f2215c9ebcac858';
  const ORG_ID = '6a9cdbda5e82fb42d449ac03';
  let lead: TestLead;
  let session: { withTransaction: MockFn; endSession: MockFn };
  let connection: { startSession: MockFn };
  let leads: { findById: MockFn; updateOne: MockFn };
  let organizations: { findOne: MockFn; find: MockFn; create: MockFn };
  let users: { findOne: MockFn };
  let audits: { create: MockFn };
  let contracts: { findOne: MockFn };
  let contractVersions: { findOne: MockFn };
  let crm: { mapLead: MockFn };
  let service: ActivateCrmLeadService;

  const query = (value: unknown) => ({
    session: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(value),
  });

  beforeEach(() => {
    lead = {
      _id: new Types.ObjectId(LEAD_ID),
      id: LEAD_ID,
      status: LeadStatus.ASSIGNED,
      revision: 4,
      stage: 'PROPOSAL',
      company: 'Zenith Holdings',
      contactName: 'Clara Oswald',
      contactEmail: 'Clara@zenith.co',
      organizationId: new Types.ObjectId('6a9cdbda5e82fb42d449ac03'),
      contracts: [{ id: 'contract-1', plan: 'Enterprise Tier 1', status: 'SIGNED' }],
      save: jest.fn().mockResolvedValue(undefined),
    };
    session = {
      withTransaction: jest.fn(async (work: () => Promise<void>) => work()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    connection = { startSession: jest.fn().mockResolvedValue(session) };
    leads = {
      findById: jest.fn().mockReturnValue(query(lead)),
      updateOne: jest.fn().mockReturnValue(query({ matchedCount: 1 })),
    };
    organizations = {
      findOne: jest.fn().mockReturnValue(query(null)),
      find: jest.fn().mockReturnValue(query([])),
      create: jest.fn().mockResolvedValue([{ _id: new Types.ObjectId(ORG_ID), name: 'Zenith Holdings' }]),
    };
    users = { findOne: jest.fn().mockReturnValue(query(null)) };
    audits = { create: jest.fn().mockResolvedValue([]) };
    const contractId = new Types.ObjectId('6bc2c79ce8463e1ffc7e29da');
    const versionId = new Types.ObjectId('6bc2c79ce8463e1ffc7e29db');
    const providerCompletedAt = new Date('2026-10-01T10:00:00.000Z');
    const archivedAt = new Date('2026-10-01T10:01:00.000Z');
    const canonicalDocumentSha256 = 'a'.repeat(64);
    const finalEvidence = {
      contractVersionId: versionId.toString(),
      canonicalDocumentSha256,
      providerKey: 'approved-provider',
      providerEnvelopeReference: 'envelope-123',
      providerCompletionEventReference: 'completion-event-123',
      providerCompletedAt,
      archivedAt,
      manifestSha256: '',
      signedPdf: {
        kind: 'SIGNED_PDF' as const,
        storageReference: 'contracts/signed/contract.pdf',
        fileName: 'contract.pdf',
        mimeType: 'application/pdf' as const,
        sha256: 'b'.repeat(64),
        byteLength: 1024,
        encryption: 'AES-256-GCM' as const,
        encryptionKeyVersion: 'v1',
        archivedAt,
      },
      supportingArtifacts: [],
    };
    finalEvidence.manifestSha256 = calculateFinalEvidenceManifestSha256(finalEvidence);
    contracts = {
      findOne: jest.fn().mockReturnValue(query({
        _id: contractId,
        id: contractId.toString(),
        currentVersionId: versionId,
        lifecycleStatus: 'COMPLETED',
        providerCompletionStatus: 'CONFIRMED',
        archiveStatus: 'VERIFIED',
        activationStatus: 'ELIGIBLE',
        customerUserId: new Types.ObjectId('6b8d90b0569ea93e27ad862c'),
        finalEvidence,
      })),
    };
    contractVersions = {
      findOne: jest.fn().mockReturnValue(query({
        _id: versionId,
        contractId,
        plan: 'Enterprise Tier 1',
        customerName: 'Zenith Holdings',
        customerContactName: 'Clara Oswald',
        customerEmail: 'Clara@zenith.co',
        canonicalDocument: { kind: 'CANONICAL_UNSIGNED', sha256: canonicalDocumentSha256 },
      })),
    };
    crm = { mapLead: jest.fn((doc: TestLead) => ({ id: doc.id, stage: doc.stage, convertedOrganizationId: doc.convertedOrganizationId?.toString(), provisioning: doc.provisioning })) };
    service = new ActivateCrmLeadService(
      connection as unknown as Connection,
      leads as unknown as Model<Lead>,
      organizations as unknown as Model<Organization>,
      users as unknown as Model<User>,
      audits as unknown as Model<AuditLog>,
      contracts as unknown as Model<ContractAggregate>,
      contractVersions as unknown as Model<ContractVersion>,
      crm as unknown as ActivateCrmLeadService['crm'],
    );
  });

  it('rejects invalid actor and lead identifiers before opening a transaction', async () => {
    await expect(service.execute('invalid', LEAD_ID)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.execute(ACTOR_ID, 'invalid')).rejects.toBeInstanceOf(BadRequestException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('requires a signed contract and leaves all customer records untouched when it is missing', async () => {
    contracts.findOne.mockReturnValue(query(null));

    await expect(service.execute(ACTOR_ID, LEAD_ID)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'VERIFIED_CONTRACT_AND_EVIDENCE_REQUIRED' }),
    });

    expect(organizations.create).not.toHaveBeenCalled();
    expect(lead.save).not.toHaveBeenCalled();
    expect(audits.create).not.toHaveBeenCalled();
  });

  it('rejects lost leads without creating an organization', async () => {
    lead.stage = 'LOST';

    await expect(service.execute(ACTOR_ID, LEAD_ID)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'LEAD_NOT_CONVERTIBLE' }),
    });
    expect(organizations.create).not.toHaveBeenCalled();
  });

  it('creates one enterprise organization, moves the lead to Won, and audits in the same transaction', async () => {
    const customerUserId = new Types.ObjectId('6b8d90b0569ea93e27ad862c');
    users.findOne.mockReturnValue(query({ _id: customerUserId }));

    const result = await service.execute(ACTOR_ID, LEAD_ID);

    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(organizations.create).toHaveBeenCalledWith([expect.objectContaining({
      name: 'Zenith Holdings',
      type: 'ENTERPRISE',
      sourceLeadId: new Types.ObjectId(LEAD_ID),
      contactEmail: 'clara@zenith.co',
      members: [{ userId: customerUserId, role: 'ADMIN' }],
    })], { session });
    expect(lead).toMatchObject({ status: LeadStatus.CONVERTED, stage: 'WON', revision: 5 });
    expect(lead.convertedOrganizationId?.toString()).toBe(ORG_ID);
    expect(lead.provisioning).toMatchObject({ status: 'COMPLETED', adminLinked: true, organizationId: ORG_ID });
    expect(leads.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: lead._id, revision: 4 }),
      expect.objectContaining({ $set: expect.objectContaining({
        status: LeadStatus.CONVERTED,
        stage: 'WON',
        revision: 5,
      }) }),
      { session },
    );
    expect(audits.create).toHaveBeenCalledWith([expect.objectContaining({
      action: 'LEAD_CONVERTED_TO_CUSTOMER',
      resourceId: LEAD_ID,
    })], { session });
    expect(result).toMatchObject({ organizationId: ORG_ID, adminLinked: true, replayed: false, lead: { stage: 'WON' } });
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('upgrades the single trial workspace of the signer instead of creating another one', async () => {
    users.findOne.mockReturnValue(query({ _id: new Types.ObjectId('6b8d90b0569ea93e27ad862c') }));
    const trial = {
      _id: new Types.ObjectId(ORG_ID), name: 'Clara Workspace', status: 'TRIAL',
      set: jest.fn(), save: jest.fn().mockResolvedValue(undefined),
    };
    organizations.find.mockReturnValue(query([trial]));

    const result = await service.execute(ACTOR_ID, LEAD_ID);

    expect(result.organizationId).toBe(ORG_ID);
    expect(organizations.create).not.toHaveBeenCalled();
    expect(trial.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'ACTIVE' }));
    expect(trial.save).toHaveBeenCalledWith({ session });
  });

  it('does not guess between several workspaces of the signer', async () => {
    users.findOne.mockReturnValue(query({ _id: new Types.ObjectId('6b8d90b0569ea93e27ad862c') }));
    organizations.find.mockReturnValue(query([{ status: 'TRIAL' }, { status: 'TRIAL' }]));

    await service.execute(ACTOR_ID, LEAD_ID);

    expect(organizations.create).toHaveBeenCalledTimes(1);
  });

  it('requires the verified signer account before creating a customer organization', async () => {
    await expect(service.execute(ACTOR_ID, LEAD_ID)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'VERIFIED_SIGNER_ACCOUNT_REQUIRED' }),
    });

    expect(organizations.create).not.toHaveBeenCalled();
    expect(lead.provisioning).toBeUndefined();
  });

  it('returns the persisted conversion on retry without creating another organization or audit', async () => {
    lead.stage = 'WON';
    lead.status = LeadStatus.CONVERTED;
    lead.convertedOrganizationId = new Types.ObjectId(ORG_ID);
    lead.provisioning = { status: 'COMPLETED', organizationId: ORG_ID, adminLinked: false };

    const result = await service.execute(ACTOR_ID, LEAD_ID);

    expect(result.replayed).toBe(true);
    expect(organizations.create).not.toHaveBeenCalled();
    expect(audits.create).not.toHaveBeenCalled();
  });

  it('returns a safe processing error when audit persistence fails so Mongo can abort the transaction', async () => {
    users.findOne.mockReturnValue(query({ _id: new Types.ObjectId('6b8d90b0569ea93e27ad862c') }));
    audits.create.mockRejectedValue(new Error('private database connection detail'));

    await expect(service.execute(ACTOR_ID, LEAD_ID)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(session.withTransaction).toHaveBeenCalledTimes(1);
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('reports an unreconciled legacy Won lead as a conflict', async () => {
    lead.stage = 'WON';

    await expect(service.execute(ACTOR_ID, LEAD_ID)).rejects.toBeInstanceOf(ConflictException);
    expect(organizations.create).not.toHaveBeenCalled();
  });

  it('rejects demo evidence when contract signing mode is not DEMO', async () => {
    users.findOne.mockReturnValue(query({ _id: new Types.ObjectId('6b8d90b0569ea93e27ad862c') }));
    const mockConfig = {
      get: jest.fn().mockReturnValue('VNPT'),
    };
    const prodService = new ActivateCrmLeadService(
      connection as unknown as Connection,
      leads as unknown as Model<Lead>,
      organizations as unknown as Model<Organization>,
      users as unknown as Model<User>,
      audits as unknown as Model<AuditLog>,
      contracts as unknown as Model<ContractAggregate>,
      contractVersions as unknown as Model<ContractVersion>,
      crm as unknown as ActivateCrmLeadService['crm'],
      mockConfig as unknown as ActivateCrmLeadService['config'],
    );

    const versionId = new Types.ObjectId('6bc2c79ce8463e1ffc7e29db');
    const demoEvidence = {
      contractVersionId: versionId.toString(),
      canonicalDocumentSha256: 'a'.repeat(64),
      providerKey: 'ALSM_DEMO',
      providerEnvelopeReference: 'envelope-demo',
      providerCompletionEventReference: 'completion-demo',
      providerCompletedAt: new Date('2026-10-01T10:00:00.000Z'),
      archivedAt: new Date('2026-10-01T10:01:00.000Z'),
      manifestSha256: '',
      signedPdf: {
        kind: 'SIGNED_PDF' as const,
        storageReference: 'contracts/signed/demo.pdf',
        fileName: 'demo.pdf',
        mimeType: 'application/pdf' as const,
        sha256: 'b'.repeat(64),
        byteLength: 1024,
        encryption: 'AES-256-GCM' as const,
        encryptionKeyVersion: 'v1',
        archivedAt: new Date('2026-10-01T10:01:00.000Z'),
      },
      supportingArtifacts: [],
    };
    demoEvidence.manifestSha256 = calculateFinalEvidenceManifestSha256(demoEvidence);

    contracts.findOne.mockReturnValue(query({
      _id: new Types.ObjectId('6bc2c79ce8463e1ffc7e29da'),
      currentVersionId: versionId,
      lifecycleStatus: 'COMPLETED',
      providerCompletionStatus: 'CONFIRMED',
      archiveStatus: 'VERIFIED',
      activationStatus: 'ELIGIBLE',
      customerUserId: new Types.ObjectId('6b8d90b0569ea93e27ad862c'),
      finalEvidence: demoEvidence,
    }));

    await expect(prodService.execute(ACTOR_ID, LEAD_ID)).rejects.toThrow(
      new BadRequestException({
        code: 'DEMO_EVIDENCE_NOT_ACTIVATABLE',
        message: 'Contracts signed in demo mode cannot be used to activate an enterprise organization in non-demo mode.',
      }),
    );
  });
});
