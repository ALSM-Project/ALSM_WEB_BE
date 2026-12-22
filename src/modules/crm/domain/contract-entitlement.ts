import { Types } from 'mongoose';

/**
 * Single source of truth for "which contract entitles this workspace, and is it in force".
 *
 * Billing, navigation, session bootstrap, project creation, conversion, build and AI all resolve a
 * contract through this file. Ownership is decided by immutable references only (the contract's
 * organizationId and the project's contract reference). A matching e-mail, company name or the
 * sales person who drafted the contract never grants an entitlement.
 */

export type ContractState =
  | 'EFFECTIVE'
  | 'PENDING_ACTIVATION'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'TERMINATED';

export type WorkspaceEntitlementState = ContractState | 'NONE';

export type WorkspaceServiceMode = 'ALSM_MANAGED' | 'CUSTOMER_SELF_SERVICE';

export interface EntitlementDb {
  collection(name: string): any;
}

const TERMINATED = ['TERMINATED', 'CANCELLED', 'CANCELED', 'REJECTED', 'CANCELLED_UNPAID'];
const SUSPENDED = ['SUSPENDED', 'INACTIVE'];

const upper = (value: unknown) => String(value ?? '').trim().toUpperCase();
const day = (value: unknown) => {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 10) : undefined;
};

/** A contract ends at the close of its end date, matching the billing schedule rules. */
export function contractState(contract: any, now = new Date()): ContractState {
  const status = upper(contract?.status);
  const lifecycle = upper(contract?.lifecycleStatus);
  if (TERMINATED.includes(status) || TERMINATED.includes(lifecycle)) return 'TERMINATED';
  if (SUSPENDED.includes(status) || SUSPENDED.includes(lifecycle)) return 'SUSPENDED';
  const endDay = day(contract?.endDate);
  if (status === 'EXPIRED' || lifecycle === 'EXPIRED' || (endDay && endDay < now.toISOString().slice(0, 10))) {
    return 'EXPIRED';
  }
  if (contract?.billingTerms && !contract?.signedBillingTerms) return 'PENDING_ACTIVATION';
  const activation = upper(contract?.activationStatus);
  // Being signed or paid is not enough: the workspace has to have been provisioned.
  return status === 'ACTIVE' && (!activation || activation === 'COMPLETED')
    ? 'EFFECTIVE'
    : 'PENDING_ACTIVATION';
}

export function coversManaged(serviceMode: unknown): boolean {
  return ['WE_CONVERT_FOR_YOU', 'ALSM_MANAGED', 'HYBRID'].includes(upper(serviceMode));
}

export function coversSelfService(serviceMode: unknown): boolean {
  return !['WE_CONVERT_FOR_YOU', 'ALSM_MANAGED'].includes(upper(serviceMode));
}

/**
 * Contracts and workspaces use different vocabularies for the service model. A HYBRID workspace is
 * self-service by default; its managed work is marked on the project (serviceType MANAGED).
 */
export function workspaceServiceMode(serviceMode: unknown): WorkspaceServiceMode {
  return coversSelfService(serviceMode) ? 'CUSTOMER_SELF_SERVICE' : 'ALSM_MANAGED';
}

/** Managed work is done by ALSM staff; the partner only follows it. */
export function isManagedWork(
  organization: { serviceMode?: unknown } | null | undefined,
  project: { serviceType?: unknown } | null | undefined,
): boolean {
  return workspaceServiceMode(organization?.serviceMode) === 'ALSM_MANAGED' || project?.serviceType === 'MANAGED';
}

export function tenantFilter(organizationId: unknown) {
  const id = String(organizationId);
  return { organizationId: { $in: Types.ObjectId.isValid(id) ? [id, new Types.ObjectId(id)] : [id] } };
}

const time = (value: unknown) => {
  const parsed = value ? new Date(value as string).valueOf() : 0;
  return Number.isFinite(parsed) ? parsed : 0;
};

const pointsTo = (organization: any, contract: any) => {
  const id = organization?.activeContractId ?? organization?.contractId;
  if (id) return String(id) === String(contract._id);
  return Boolean(organization?.activeContractNumber) && organization.activeContractNumber === contract.contractNumber;
};

/**
 * Orders the contracts of one workspace: the workspace's own pointer first (the existing rule when
 * several contracts are active), then the most recently activated one. The order never depends on
 * the order MongoDB returns documents in.
 */
export function rankContracts(contracts: any[], organization?: any): any[] {
  return [...contracts].sort(
    (a, b) =>
      Number(pointsTo(organization, b)) - Number(pointsTo(organization, a)) ||
      time(b.activatedAt) - time(a.activatedAt) ||
      time(b.createdAt) - time(a.createdAt) ||
      String(b._id).localeCompare(String(a._id)),
  );
}

export interface ResolvedContracts {
  /** Contracts in force for the requested service, best first. */
  effective: any[];
  /** The contract to show: the best effective one, otherwise the one explaining why there is none. */
  contract: any | null;
  state: WorkspaceEntitlementState;
}

const EXPLAIN: ContractState[] = ['SUSPENDED', 'EXPIRED', 'PENDING_ACTIVATION', 'TERMINATED'];

export function selectContract(
  contracts: any[],
  organization?: any,
  options: { managed?: boolean; now?: Date } = {},
): ResolvedContracts {
  const ranked = rankContracts(contracts, organization);
  const effective = ranked.filter(
    (contract) =>
      contractState(contract, options.now) === 'EFFECTIVE' &&
      (options.managed === undefined ||
        (options.managed ? coversManaged(contract.serviceMode) : coversSelfService(contract.serviceMode))),
  );
  if (effective.length) return { effective, contract: effective[0], state: 'EFFECTIVE' };
  for (const state of EXPLAIN) {
    const contract = ranked.find((item) => contractState(item, options.now) === state);
    if (contract) return { effective, contract, state };
  }
  return { effective, contract: null, state: 'NONE' };
}

export const CONTRACT_ENTITLEMENT_PROJECTION = {
  _id: 1,
  organizationId: 1,
  contractNumber: 1,
  status: 1,
  lifecycleStatus: 1,
  activationStatus: 1,
  activatedAt: 1,
  effectiveDate: 1,
  createdAt: 1,
  endDate: 1,
  serviceMode: 1,
  contractType: 1,
  plan: 1,
  packageTitle: 1,
  title: 1,
  scope: 1,
  screensQuota: 1,
  maxScreens: 1,
  programsQuota: 1,
  maxPrograms: 1,
  quotas: 1,
  contractCapacity: 1,
  storageGb: 1,
  billingTerms: 1,
  signedBillingTerms: 1,
  billingCurrentTerms: 1,
  billingSignedAt: 1,
  billingMilestones: 1,
  billingAmendments: 1,
  billingPendingAmendment: 1,
  billingCompletedAt: 1,
  billingAccessStatus: 1,
  legacyBillingLink: 1,
  commercialTerms: 1,
  totalValue: 1,
  currency: 1,
} as const;

/** Reads the contracts of exactly one workspace and applies the selection rule. Errors propagate. */
export async function resolveWorkspaceContract(
  db: EntitlementDb,
  organizationId: unknown,
  organization?: any,
  options: { managed?: boolean; now?: Date } = {},
): Promise<ResolvedContracts> {
  if (!organizationId) return { effective: [], contract: null, state: 'NONE' };
  const contracts = await db
    .collection('contracts')
    .find(tenantFilter(organizationId), { projection: CONTRACT_ENTITLEMENT_PROJECTION })
    .toArray();
  return selectContract(contracts, organization, options);
}
