import { ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ClientSession, Types } from 'mongoose';
import {
  contractState,
  coversManaged,
  EntitlementDb,
  selectContract,
  tenantFilter,
  workspaceServiceMode,
} from '../domain/contract-entitlement';

/**
 * The only writer of a workspace's contract entitlement. The single-payment and the scheduled-payment
 * activation, renewal, amendment and recovery all go through provisionContractWorkspace, inside the
 * caller's transaction, so a contract can never be marked active while its workspace is not.
 */

export function stableId(value: string) {
  return new Types.ObjectId(createHash('sha256').update(value).digest('hex').slice(0, 24));
}

export function missingWorkspace() {
  return new ConflictException({
    code: 'CONTRACT_WORKSPACE_MISSING',
    message: 'The contract workspace could not be found. Verify the workspace link before provisioning.',
  });
}

/** The account that signed, by its recorded ID. E-mail is only used for records that predate that ID. */
export async function findContractSigner(db: EntitlementDb, contract: any, session?: ClientSession) {
  const recorded =
    contract.billingSignerUserId ??
    contract.signingProcess?.customerSigner?.authenticatedUserId ??
    contract.customerUserId;
  const email = contract.signingProcess?.customerSigner?.email || contract.customer?.contactEmail;
  const filter = Types.ObjectId.isValid(String(recorded ?? ''))
    ? { _id: new Types.ObjectId(String(recorded)) }
    : email
      ? { email: String(email).toLowerCase().trim() }
      : null;
  if (!filter) return null;
  return db.collection('users').findOne(
    { ...filter, isEmailVerified: true, isActive: { $ne: false }, isLocked: { $ne: true }, isPlatformAdmin: { $ne: true } },
    { session },
  );
}

/**
 * Finds the workspace a contract activates. A contract without a workspace upgrades the one workspace
 * its recorded signer owns, so trial projects and history stay where they are. It returns null only
 * when the signer owns none, and refuses to choose between several.
 */
export async function findContractWorkspace(db: EntitlementDb, contract: any, session?: ClientSession) {
  const organizations = db.collection('organizations');
  if (contract.organizationId) {
    const id = String(contract.organizationId);
    const workspace = Types.ObjectId.isValid(id)
      ? await organizations.findOne({ _id: new Types.ObjectId(id) }, { session })
      : null;
    if (!workspace) throw missingWorkspace();
    return workspace;
  }
  const signer = await findContractSigner(db, contract, session);
  if (!signer) return null;
  const owned = await organizations
    .find(
      { members: { $elemMatch: { userId: { $in: [signer._id, String(signer._id)] }, role: { $in: ['OWNER', 'ORGANIZATION_OWNER'] } } } },
      { session },
    )
    .toArray();
  if (owned.length > 1) {
    throw new ConflictException({
      code: 'CONTRACT_WORKSPACE_AMBIGUOUS',
      message: 'The contract signer owns several workspaces. Link the contract to one of them before provisioning.',
    });
  }
  return owned[0] ?? null;
}

export interface ProvisionResult {
  organizationId: Types.ObjectId;
  signer: any | null;
  /** False when another contract in force already drives this workspace. */
  primary: boolean;
  managedProjectId: string | null;
}

export async function provisionContractWorkspace(
  db: EntitlementDb,
  session: ClientSession,
  contract: any,
  now: Date,
  options: { createdBy?: unknown; requireSigner?: boolean } = {},
): Promise<ProvisionResult> {
  const contractId = String(contract._id);
  const organizations = db.collection('organizations');
  const managed = coversManaged(contract.serviceMode);
  const capacity = {
    screenCapacity: contract.scope?.screensQuota ?? 1000,
    programCapacity: contract.scope?.programsQuota ?? 500,
    storageGb: contract.scope?.storageGb ?? 50,
    projectCapacity: contract.scope?.projectsQuota ?? 20,
    userSeats: 30,
    concurrentJobs: contract.serviceMode === 'WE_CONVERT_FOR_YOU' ? 5 : 2,
  };

  let workspace = await findContractWorkspace(db, contract, session);
  const signer = await findContractSigner(db, contract, session);
  if (options.requireSigner && !signer) {
    throw new ConflictException('Verified contract signer is required for activation.');
  }
  if (workspace?.status === 'SUSPENDED') {
    throw new ConflictException({
      code: 'CONTRACT_WORKSPACE_SUSPENDED',
      message: 'The contract workspace is suspended. Lift the suspension before provisioning.',
    });
  }
  if (!workspace) {
    workspace = {
      _id: stableId(`workspace:${contractId}`),
      name: contract.customer?.companyName || contract.organizationName || 'Enterprise Partner',
      // An ENTERPRISE organization defaults its projects to managed delivery.
      type: managed ? 'ENTERPRISE' : 'SELF_SERVICE',
      members: [],
      createdAt: now,
    };
    await organizations.insertOne({ ...workspace }, { session });
  }

  const siblings = await db.collection('contracts').find(tenantFilter(workspace._id), { session }).toArray();
  const current = selectContract(
    siblings.filter((item: any) => String(item._id) !== contractId),
    workspace,
    { now },
  ).effective[0];
  const pointer = workspace.activeContractId ?? workspace.contractId;
  // A workspace already running on another contract in force keeps it; a finished one is replaced.
  const primary = !current || String(pointer ?? '') !== String(current._id);

  await organizations.updateOne(
    { _id: workspace._id },
    {
      $set: {
        status: 'ACTIVE',
        updatedAt: now,
        ...(primary
          ? {
              tier: 'ENTERPRISE',
              engagementType: 'Enterprise',
              serviceMode: workspaceServiceMode(contract.serviceMode),
              contractId: contract._id,
              activeContractId: contractId,
              activeContractNumber: contract.contractNumber,
              modernizationStatus: 'PROVISIONED',
              ...(contract.endDate ? { contractExpiresAt: new Date(contract.endDate) } : {}),
              // Platform AI entitlements and the customer's AI consent are deliberately not touched.
              ...Object.fromEntries(Object.entries(capacity).map(([key, value]) => [`contractCapacity.${key}`, value])),
            }
          : {}),
      },
      ...(primary ? { $unset: { contractStatus: '' } } : {}),
    },
    { session },
  );

  if (signer) {
    const members = workspace.members ?? [];
    const member = members.find((item: any) => String(item.userId) === String(signer._id));
    if (!member) {
      await organizations.updateOne(
        { _id: workspace._id },
        { $push: { members: { userId: signer._id, role: 'OWNER', joinedAt: now } } },
        { session },
      );
    } else if (!['OWNER', 'ORGANIZATION_OWNER'].includes(member.role)) {
      await organizations.updateOne(
        { _id: workspace._id, 'members.userId': member.userId },
        { $set: { 'members.$.role': 'OWNER' } },
        { session },
      );
    }
    await db.collection('users').updateOne(
      { _id: signer._id },
      {
        $set: { organizationId: workspace._id, updatedAt: now, ...(managed ? { role: 'PARTNER' } : {}) },
        ...(managed ? { $addToSet: { roles: 'PARTNER' } } : {}),
      },
      { session },
    );
  }

  const subscriptions = db.collection('subscriptions');
  const existing = await subscriptions.findOne({ contractId }, { session });
  await subscriptions.updateOne(
    { _id: existing?._id ?? stableId(`subscription:${contractId}`) },
    {
      $set: {
        organizationId: workspace._id,
        contractId,
        contractNumber: contract.contractNumber,
        tier: 'ENTERPRISE',
        status: 'ACTIVE',
        serviceMode: contract.serviceMode,
        screensLimit: capacity.screenCapacity,
        projectsLimit: capacity.projectCapacity,
        storageLimitGb: capacity.storageGb,
        ...(contract.endDate ? { currentPeriodEnd: new Date(contract.endDate) } : {}),
        updatedAt: now,
      },
      $setOnInsert: { startDate: now, createdAt: now },
    },
    { upsert: true, session },
  );

  let managedProjectId: string | null = null;
  if (managed) {
    const projects = db.collection('projects');
    const project = await projects.findOne(
      { $or: [{ contractId }, { contractNumber: contract.contractNumber }] },
      { session },
    );
    managedProjectId = String(project?._id ?? stableId(`managed-project:${contractId}`));
    if (!project) {
      await projects.insertOne(
        {
          _id: new Types.ObjectId(managedProjectId),
          name: `${contract.customer?.companyName || contract.organizationName || 'Enterprise'} — Modernization Program`,
          description: `Turnkey enterprise modernization program governed by contract ${contract.contractNumber}.`,
          organizationId: workspace._id,
          contractNumber: contract.contractNumber,
          contractId,
          serviceMode: contract.serviceMode,
          serviceType: 'MANAGED',
          conversionType: 'BMS_DSPF_TO_FRONTEND',
          status: 'ACTIVE',
          screensCount: capacity.screenCapacity,
          milestones: contract.milestones ?? [],
          ...(options.createdBy || contract.createdByUserId
            ? { createdBy: contract.createdByUserId ?? options.createdBy }
            : {}),
          createdAt: now,
          updatedAt: now,
        },
        { session },
      );
    }
  }
  return { organizationId: workspace._id, signer, primary, managedProjectId };
}

/** Ends a contract's hold on its workspace and hands over to another contract in force, if there is one. */
export async function releaseContractWorkspace(
  db: EntitlementDb,
  session: ClientSession,
  contract: any,
  now: Date,
): Promise<void> {
  const contractId = String(contract._id);
  await db
    .collection('subscriptions')
    .updateMany({ contractId }, { $set: { status: 'CANCELLED', updatedAt: now } }, { session });
  if (!Types.ObjectId.isValid(String(contract.organizationId ?? ''))) return;
  const _id = new Types.ObjectId(String(contract.organizationId));
  const released = await db.collection('organizations').updateOne(
    { _id, $or: [{ activeContractId: contractId }, { activeContractNumber: contract.contractNumber }] },
    {
      $set: { contractStatus: 'TERMINATED', modernizationStatus: 'TERMINATED', updatedAt: now },
      $unset: { activeContractId: 1, activeContractNumber: 1, contractId: 1 },
    },
    { session },
  );
  if (!released.modifiedCount) return;
  const remaining = await db.collection('contracts').find(tenantFilter(_id), { session }).toArray();
  const next = selectContract(
    remaining.filter((item: any) => String(item._id) !== contractId),
    undefined,
    { now },
  ).effective[0];
  if (next && contractState(next, now) === 'EFFECTIVE') await provisionContractWorkspace(db, session, next, now);
}
