import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { LeadStatus } from '../domain/lead.types';

export interface DbWithCollections {
  collection(name: string): {
    findOne: (filter: Record<string, any>, options?: Record<string, any>) => Promise<any>;
    find: (filter: Record<string, any>, options?: Record<string, any>) => any;
    insertOne: (doc: Record<string, any>) => Promise<any>;
    updateOne: (filter: Record<string, any>, update: Record<string, any>, options?: Record<string, any>) => Promise<any>;
  };
}

function parseValidDate(value: unknown): Date | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

function isValidObjectId(value: unknown): boolean {
  if (value instanceof Types.ObjectId) return true;
  return typeof value === 'string' && Types.ObjectId.isValid(value);
}

function toObjectId(value: unknown): Types.ObjectId | undefined {
  if (value instanceof Types.ObjectId) return value;
  if (typeof value === 'string' && Types.ObjectId.isValid(value)) {
    return new Types.ObjectId(value);
  }
  return undefined;
}

/**
 * Determines whether an enterprise contract document has completed customer/bilateral signing.
 */
export function isEnterpriseContractSigned(contract: Record<string, any> | null | undefined): boolean {
  if (!contract) return false;
  const statusUpper = String(contract.status || '').toUpperCase();
  const lifecycleUpper = String(contract.lifecycleStatus || '').toUpperCase();
  return (
    contract.signingProcess?.customerSigningStatus === 'SIGNED' ||
    statusUpper === 'SIGNED' ||
    statusUpper === 'ACTIVE' ||
    lifecycleUpper === 'COMPLETED' ||
    lifecycleUpper === 'CUSTOMER_SIGNED'
  );
}

async function resolveDefaultCrmOrganizationId(
  db: DbWithCollections,
  fallbackOrgId: unknown,
): Promise<Types.ObjectId> {
  try {
    const orgsCol = db.collection('organizations');
    const platformOrg = await orgsCol.findOne({
      $or: [
        { name: { $regex: 'System Administrator', $options: 'i' } },
        { type: 'PLATFORM' },
      ],
    });
    if (platformOrg?._id) {
      return toObjectId(platformOrg._id) ?? new Types.ObjectId();
    }
  } catch {
    // Fallback below if organizations lookup is unavailable
  }
  return toObjectId(fallbackOrgId) ?? new Types.ObjectId();
}

/**
 * Ensures a signed enterprise contract is represented and marked WON in the CRM `leads` collection.
 * Each distinct contract without a linked unclosed lead receives its own Lead entry so every signed
 * contract is listed in Leads (CRM).
 */
export async function syncSignedContractToCrmLead(
  db: DbWithCollections | null | undefined,
  contract: Record<string, any> | null | undefined,
  options?: { updateContractBacklink?: boolean },
): Promise<string | null> {
  if (!db || typeof db.collection !== 'function' || !isEnterpriseContractSigned(contract)) {
    return null;
  }

  const contractDoc = contract!;
  const contractIdStr = contractDoc._id ? String(contractDoc._id) : String(contractDoc.id || '');
  if (!contractIdStr) return null;

  const leadsCol = db.collection('leads');
  const contractsCol = db.collection('contracts');
  const now = new Date();

  const signedAt =
    parseValidDate(contractDoc.signingProcess?.customerSigner?.signedAt) ||
    parseValidDate(contractDoc.signedDate) ||
    parseValidDate(contractDoc.updatedAt) ||
    now;
  const contractCreatedAt = parseValidDate(contractDoc.createdAt) || signedAt;

  const company = String(
    contractDoc.customer?.companyName ||
      contractDoc.organizationName ||
      contractDoc.parties?.customer?.legalName ||
      'Enterprise Customer',
  ).trim();

  const contactEmail = String(
    contractDoc.customer?.contactEmail ||
      contractDoc.signingProcess?.customerSigner?.email ||
      contractDoc.parties?.customer?.contactEmail ||
      '',
  )
    .trim()
    .toLowerCase();

  const contactName = String(
    contractDoc.customer?.representativeName ||
      contractDoc.signingProcess?.customerSigner?.name ||
      contractDoc.parties?.customer?.representativeName ||
      company,
  ).trim();

  const phone = String(contractDoc.customer?.contactPhone || '').trim();
  const dealValue = Number(contractDoc.totalValue ?? contractDoc.commercialTerms?.totalValue ?? 0) || 0;

  const bothSigned =
    (contractDoc.signingProcess?.providerSigningStatus === 'SIGNED' &&
      contractDoc.signingProcess?.customerSigningStatus === 'SIGNED') ||
    String(contractDoc.status || '').toUpperCase() === 'ACTIVE' ||
    String(contractDoc.lifecycleStatus || '').toUpperCase() === 'COMPLETED';

  const leadContractEntry = {
    id: contractIdStr,
    contractNumber: contractDoc.contractNumber,
    title: contractDoc.title || `${company} - Enterprise Contract`,
    plan: contractDoc.plan || 'Enterprise',
    annualValue: dealValue,
    status: bothSigned ? ('FULLY_SIGNED' as const) : ('SIGNED' as const),
    effectiveDate: contractDoc.effectiveDate,
    signedAt,
    createdAt: contractCreatedAt,
  };

  const contractSourceRef = `contract_${contractIdStr}`;

  // 1. Match explicitly linked leadId
  let existingLead: any = null;
  const linkedLeadObjectId = toObjectId(contractDoc.leadId);
  if (linkedLeadObjectId) {
    existingLead = await leadsCol.findOne({ _id: linkedLeadObjectId });
  } else if (contractDoc.leadId) {
    existingLead = await leadsCol.findOne({ id: String(contractDoc.leadId) });
  }

  // 2. Match a lead already created/linked specifically for this contract
  if (!existingLead) {
    const orClauses: Array<Record<string, any>> = [
      { sourceReference: contractSourceRef },
      { 'contracts.id': contractIdStr },
    ];
    if (contractDoc.contractNumber) {
      orClauses.push({ 'contracts.contractNumber': contractDoc.contractNumber });
    }
    existingLead = await leadsCol.findOne({ $or: orClauses });
  }

  // 3. Match an open (non-WON/non-LOST) lead with the same email that has no other signed contract
  if (!existingLead && contactEmail) {
    existingLead = await leadsCol.findOne({
      contactEmail,
      stage: { $nin: ['WON', 'LOST'] },
    });
  }

  const shouldUpdateContract = options?.updateContractBacklink !== false;
  const convertedOrgId = toObjectId(contractDoc.organizationId);

  if (existingLead) {
    const currentContracts: any[] = Array.isArray(existingLead.contracts) ? existingLead.contracts : [];
    const existingIdx = currentContracts.findIndex(
      (c) =>
        c?.id === contractIdStr ||
        (contractDoc.contractNumber && c?.contractNumber === contractDoc.contractNumber),
    );
    const updatedContracts =
      existingIdx >= 0
        ? currentContracts.map((c, idx) => (idx === existingIdx ? { ...c, ...leadContractEntry } : c))
        : [...currentContracts, leadContractEntry];

    const resolvedDealValue =
      dealValue > 0 ? dealValue : Number(existingLead.dealValue ?? existingLead.estimatedValue ?? 0) || 0;

    await leadsCol.updateOne(
      { _id: existingLead._id },
      {
        $set: {
          status: LeadStatus.CONVERTED,
          stage: 'WON',
          company: existingLead.company || company,
          companyName: existingLead.companyName || company,
          contactName: existingLead.contactName || contactName,
          ...(existingLead.contactEmail || contactEmail
            ? { contactEmail: existingLead.contactEmail || contactEmail }
            : {}),
          ...(existingLead.phone || phone ? { phone: existingLead.phone || phone } : {}),
          ...(existingLead.taxId || contractDoc.customer?.taxId
            ? { taxId: existingLead.taxId || contractDoc.customer?.taxId }
            : {}),
          ...(existingLead.address || contractDoc.customer?.businessAddress
            ? { address: existingLead.address || contractDoc.customer?.businessAddress }
            : {}),
          ...(existingLead.representativeName || contractDoc.customer?.representativeName
            ? { representativeName: existingLead.representativeName || contractDoc.customer?.representativeName }
            : {}),
          ...(existingLead.representativeTitle || contractDoc.customer?.representativeTitle
            ? { representativeTitle: existingLead.representativeTitle || contractDoc.customer?.representativeTitle }
            : {}),
          dealValue: resolvedDealValue,
          estimatedValue: resolvedDealValue,
          currency: contractDoc.currency || existingLead.currency || 'VND',
          convertedAt: existingLead.convertedAt || signedAt,
          ...(convertedOrgId ? { convertedOrganizationId: convertedOrgId } : {}),
          lastContactAt: signedAt,
          contracts: updatedContracts,
          updatedAt: now,
        },
      },
    );

    if (shouldUpdateContract && contractDoc._id) {
      await contractsCol.updateOne(
        { _id: contractDoc._id },
        { $set: { leadId: existingLead._id, crmLeadSyncedAt: now } },
      );
    }

    return String(existingLead._id);
  }

  // 4. Create a dedicated CRM Lead record for this signed contract
  const resolvedOrgId = await resolveDefaultCrmOrganizationId(db, contractDoc.organizationId);
  let assignedToUserId: string | undefined;
  let assignedToObjectId: Types.ObjectId | undefined;
  let assignedToName: string | undefined;

  const creatorObjectId = toObjectId(contractDoc.createdByUserId);
  if (creatorObjectId) {
    try {
      const user = await db.collection('users').findOne({ _id: creatorObjectId });
      if (user) {
        assignedToObjectId = creatorObjectId;
        assignedToUserId = creatorObjectId.toString();
        assignedToName = user.fullName || user.email || undefined;
      }
    } catch {
      // Ignore optional assignee lookup error
    }
  } else if (typeof contractDoc.createdByUserId === 'string' && contractDoc.createdByUserId.trim()) {
    assignedToUserId = contractDoc.createdByUserId.trim();
  }

  const newLeadId = new Types.ObjectId();
  const newLeadDoc: Record<string, any> = {
    _id: newLeadId,
    status: LeadStatus.CONVERTED,
    organizationId: resolvedOrgId,
    title: String(contractDoc.title || `${company} - Enterprise Contract`).slice(0, 120),
    sourceReference: contractSourceRef.slice(0, 200),
    ...(contactEmail ? { contactEmail, signatoryEmail: contactEmail } : {}),
    contactName,
    company,
    companyName: company,
    ...(phone ? { phone } : {}),
    ...(contractDoc.customer?.taxId ? { taxId: contractDoc.customer.taxId } : {}),
    ...(contractDoc.customer?.businessAddress ? { address: contractDoc.customer.businessAddress } : {}),
    ...(contractDoc.customer?.representativeName
      ? { representativeName: contractDoc.customer.representativeName }
      : {}),
    ...(contractDoc.customer?.representativeTitle
      ? { representativeTitle: contractDoc.customer.representativeTitle }
      : {}),
    source: 'CONTRACT',
    stage: 'WON',
    score: 100,
    dealValue,
    estimatedValue: dealValue,
    currency: contractDoc.currency || 'VND',
    priority: 'HIGH',
    ...(assignedToUserId ? { assignedTo: assignedToUserId } : {}),
    ...(assignedToObjectId ? { assignedToUserId: assignedToObjectId } : {}),
    ...(assignedToName ? { assignedToName } : {}),
    convertedAt: signedAt,
    ...(convertedOrgId && isValidObjectId(convertedOrgId) ? { convertedOrganizationId: convertedOrgId } : {}),
    lastContactAt: signedAt,
    notes: `Synced from signed contract ${contractDoc.contractNumber || contractIdStr}.`,
    creationFingerprint: `contract-${contractIdStr}`,
    revision: 1,
    assignments: [
      {
        id: randomUUID(),
        teamId: 'internal_sales_team',
        salespersonId: assignedToUserId || 'system',
        startedAt: contractCreatedAt,
      },
    ],
    interactions: [],
    demos: [],
    quotes: [],
    contracts: [leadContractEntry],
    createdAt: contractCreatedAt,
    updatedAt: now,
  };

  try {
    await leadsCol.insertOne(newLeadDoc);
  } catch (err: any) {
    // Handle concurrent insert on unique (organizationId, sourceReference) index idempotently
    if (err?.code === 11000) {
      const concurrent = await leadsCol.findOne({ sourceReference: contractSourceRef });
      if (concurrent?._id && shouldUpdateContract && contractDoc._id) {
        await contractsCol.updateOne(
          { _id: contractDoc._id },
          { $set: { leadId: concurrent._id, crmLeadSyncedAt: now } },
        );
        return String(concurrent._id);
      }
      return concurrent?._id ? String(concurrent._id) : null;
    }
    throw err;
  }

  if (shouldUpdateContract && contractDoc._id) {
    await contractsCol.updateOne(
      { _id: contractDoc._id },
      { $set: { leadId: newLeadId, crmLeadSyncedAt: now } },
    );
  }

  return newLeadId.toString();
}

/**
 * Reconciles any signed contracts in `contracts` collection that have not yet been synced to `leads`.
 */
export async function syncUnsyncedSignedContracts(db: DbWithCollections | null | undefined): Promise<void> {
  if (!db || typeof db.collection !== 'function') return;

  const contractsCol = db.collection('contracts');
  const cursor = contractsCol.find(
    {
      $or: [
        { 'signingProcess.customerSigningStatus': 'SIGNED' },
        { status: { $in: ['SIGNED', 'Signed', 'ACTIVE', 'Active'] } },
        { lifecycleStatus: { $in: ['COMPLETED', 'CUSTOMER_SIGNED'] } },
      ],
      crmLeadSyncedAt: { $exists: false },
    },
    {
      projection: {
        'parties.provider.signatureImageUrl': 0,
        'parties.provider.signatureImage': 0,
        'parties.provider.companySealUrl': 0,
        'parties.provider.officialSealImage': 0,
        'signingProcess.alsmSignatureImage': 0,
        'signingProcess.alsmOfficialSealImage': 0,
        'signingProcess.alsmSigner.signatureImageUrl': 0,
        'signingProcess.alsmSigner.signatureImage': 0,
        'signingProcess.alsmSigner.companySealUrl': 0,
        'signingProcess.alsmSigner.officialSealImage': 0,
        clauses: 0,
        auditTrail: 0,
        milestones: 0,
        paymentSchedule: 0,
      },
    },
  );

  const unsyncedContracts =
    cursor && typeof cursor.sort === 'function'
      ? await cursor.sort({ createdAt: 1, _id: 1 }).toArray()
      : cursor && typeof cursor.toArray === 'function'
        ? await cursor.toArray()
        : [];

  for (const contract of unsyncedContracts) {
    await syncSignedContractToCrmLead(db, contract);
  }
}

