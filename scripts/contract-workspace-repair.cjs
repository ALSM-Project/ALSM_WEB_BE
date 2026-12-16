/* Relinks ONE contract that points to a workspace that does not exist, then activates the real workspace
 * with the same code the application uses. Build first (npm run build): it runs dist.
 *
 *   node scripts/contract-workspace-repair.cjs --contract <number>                        dry run (default)
 *   node scripts/contract-workspace-repair.cjs --contract <number> --apply --confirm-db <db name>
 *   node scripts/contract-workspace-repair.cjs --rollback <backup.json> --confirm-db <db name>
 *
 * Ownership is proven by the recorded signer ID only: that account must own exactly one workspace and the
 * contract's current workspace must not exist. Anything else stops for a person to decide. It never changes
 * the contract number, content, signature, amounts, invoice status, payments, usage or past audit records. */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const mongoose = require('mongoose');
const { EJSON } = mongoose.mongo.BSON;

const { ObjectId } = mongoose.mongo;
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const MARK = 'CONTRACT_WORKSPACE_RELINKED';
const RELINK = { contracts: 'organizationId', invoices: 'organizationId', subscriptions: 'organizationId', users: 'organizationId', leads: 'convertedOrganizationId', projects: 'organizationId', resource_transfer_requests: 'organizationId' };
const HISTORY = ['audit_logs', 'notifications'];

class Refused extends Error {}
const refuse = (reason) => { throw new Refused(reason); };
const both = (id) => ({ $in: [new ObjectId(String(id)), String(id)] });

async function plan(db, number) {
  const contracts = await db.collection('contracts').find({ contractNumber: number }).toArray();
  if (contracts.length !== 1) refuse(`Expected one contract ${number}, found ${contracts.length}.`);
  const [contract] = contracts;
  const missing = String(contract.organizationId ?? '');
  if (!ObjectId.isValid(missing)) refuse('The contract has no workspace ID; link it from the contract page.');
  const current = await db.collection('organizations').findOne({ _id: new ObjectId(missing) });
  if (current) return { contract, done: true, workspace: current };

  if (contract.status !== 'ACTIVE' || contract.signingProcess?.customerSigningStatus !== 'SIGNED') refuse('The contract is not signed and active.');
  if (contract.endDate && new Date(contract.endDate) < new Date()) refuse('The contract has expired.');
  const paid = await db.collection('invoices').find({ contractId: { $in: [String(contract._id), contract._id] }, status: 'PAID' }).toArray();
  if (!paid.length) refuse('No PAID invoice names this contract by ID.');

  const signerId = contract.signingProcess?.customerSigner?.authenticatedUserId ?? contract.billingSignerUserId;
  if (!ObjectId.isValid(String(signerId ?? ''))) refuse('The signature has no recorded account ID; e-mail alone does not prove ownership.');
  const signer = await db.collection('users').findOne({ _id: new ObjectId(String(signerId)) });
  if (!signer?.isEmailVerified || signer.isActive === false || signer.isLocked || signer.isPlatformAdmin) refuse('The signing account is not a verified, active customer.');
  const owned = await db.collection('organizations')
    .find({ members: { $elemMatch: { userId: both(signer._id), role: { $in: ['OWNER', 'ORGANIZATION_OWNER'] } } } }).toArray();
  if (owned.length !== 1) refuse(`The signer owns ${owned.length} workspaces; a person must choose.`);
  const [workspace] = owned;
  if (workspace.status === 'SUSPENDED') refuse('The target workspace is suspended.');
  const other = workspace.activeContractId ?? workspace.contractId;
  if (other && String(other) !== String(contract._id)) refuse('The target workspace is already linked to another contract.');

  const contractProjects = await db.collection('projects').find({ $or: [{ contractId: both(contract._id) }, { contractNumber: number }] }).toArray();
  const references = [];
  const untouched = {};
  for (const { name } of await db.listCollections({ type: 'collection' }).toArray()) {
    if (name === 'organizations') continue;
    const field = RELINK[name] ?? 'organizationId';
    const rows = await db.collection(name).find({ [field]: both(missing) }).toArray();
    if (!rows.length) continue;
    if (HISTORY.includes(name)) { untouched[name] = rows.length; continue; }
    if (!RELINK[name]) refuse(`Collection ${name} has ${rows.length} record(s) in the missing workspace; review them first.`);
    for (const row of rows) {
      const own =
        name === 'contracts' ? String(row._id) === String(contract._id)
          : name === 'users' ? String(row._id) === String(signer._id)
            : name === 'leads' ? String(row._id) === String(contract.leadId ?? row._id) && (!row.contactEmail || String(row.contactEmail).toLowerCase() === signer.email)
              : name === 'resource_transfer_requests' ? contractProjects.some((project) => String(project._id) === String(row.projectId))
                : String(row.contractId ?? '') === String(contract._id) || row.contractNumber === number;
      if (!own) refuse(`${name}/${row._id} is in the missing workspace but does not belong to this contract.`);
      references.push({ collection: name, field, row });
    }
  }
  return { contract, signer, workspace, missing, references, untouched, paid: paid.length };
}

const usageCount = async (db, workspaceId) => ({
  projects: await db.collection('projects').countDocuments({ organizationId: both(workspaceId) }),
  screens: await db.collection('screens').countDocuments({ organizationId: both(workspaceId) }),
  conversionJobs: await db.collection('conversion_jobs').countDocuments({ organizationId: both(workspaceId) }),
});
const brief = (workspace) => ({
  id: String(workspace._id), status: workspace.status, engagementType: workspace.engagementType, serviceMode: workspace.serviceMode,
  contractId: workspace.contractId ? String(workspace.contractId) : null, contractCapacity: workspace.contractCapacity ?? null,
  aiPrivacyPolicy: workspace.aiPrivacyPolicy, aiValidationEnabled: workspace.limits?.aiValidationEnabled, aiSuggestedFixEnabled: workspace.limits?.aiSuggestedFixEnabled,
});

async function transaction(work) {
  const session = await mongoose.connection.startSession();
  try { return await session.withTransaction(() => work(session)); } finally { await session.endSession(); }
}

async function apply(db, number, state) {
  const { provisionContractWorkspace } = require('../dist/modules/crm/application/contract-provisioning');
  const now = new Date();
  const id = new ObjectId();
  const documents = [
    { collection: 'organizations', row: state.workspace },
    ...state.references.map(({ collection, row }) => ({ collection, row })),
  ];
  if (!documents.some(({ collection, row }) => collection === 'users' && String(row._id) === String(state.signer._id))) {
    documents.push({ collection: 'users', row: state.signer });
  }
  const directory = path.resolve(__dirname, '../backups');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `contract-repair-${number}-${now.toISOString().replace(/[:.]/g, '-')}.json`);
  const backup = { repairId: id, database: db.databaseName, contractNumber: number, createdAt: now, documents };
  fs.writeFileSync(file, EJSON.stringify(backup, null, 2, { relaxed: false }), { flag: 'wx' });

  await transaction(async (session) => {
    for (const { collection, field, row } of state.references) {
      const value = typeof row[field] === 'string' ? String(state.workspace._id) : state.workspace._id;
      const result = await db.collection(collection).updateOne({ _id: row._id, [field]: row[field] }, {
        $set: { [field]: value, ...(collection === 'leads' && row.provisioning?.organizationId ? { 'provisioning.organizationId': String(state.workspace._id) } : {}) },
        ...(collection === 'contracts' ? { $push: { auditTrail: {
          id: String(id), action: MARK, actorUserId: 'SYSTEM_REPAIR', actorName: 'Data repair', timestamp: now.toISOString(),
          details: `Workspace link corrected from missing ${state.missing} to ${state.workspace._id}, proven by the recorded signer ID.`,
        } } } : {}),
      }, { session });
      if (result.modifiedCount !== 1) throw new Error(`${collection}/${row._id} changed while the repair was running; nothing was saved.`);
    }
    const contract = await db.collection('contracts').findOne({ _id: state.contract._id }, { session });
    await provisionContractWorkspace(db, session, contract, now, { requireSigner: true });
    await db.collection('audit_logs').insertOne({
      _id: id, action: MARK, resourceType: 'CONTRACT', resourceId: String(state.contract._id), organizationId: state.workspace._id,
      eventKey: `contract-workspace-relink-${id}`,
      metadata: { contractNumber: number, previousOrganizationId: state.missing, records: String(state.references.length), backup: path.basename(file) },
      createdAt: now, updatedAt: now,
    }, { session });
  });
  return file;
}

async function rollback(db, file) {
  const backup = EJSON.parse(fs.readFileSync(file, 'utf8'), { relaxed: false });
  if (backup.database !== db.databaseName) refuse('The backup belongs to another database.');
  const repaired = await db.collection('audit_logs').findOne({ _id: backup.repairId });
  if (!repaired) refuse('This repair is not recorded in the database.');
  if (await db.collection('audit_logs').findOne({ action: `${MARK}_ROLLED_BACK`, resourceId: repaired.resourceId, 'metadata.repairId': String(backup.repairId) })) refuse('Already rolled back.');
  // Only the fields the repair wrote are restored, so work done since then is kept.
  const fields = {
    contracts: ['organizationId'], invoices: ['organizationId'], projects: ['organizationId'], resource_transfer_requests: ['organizationId'],
    leads: ['convertedOrganizationId', 'provisioning'], users: ['organizationId', 'role', 'roles'],
    subscriptions: ['organizationId', 'contractNumber', 'tier', 'status', 'serviceMode', 'screensLimit', 'projectsLimit', 'storageLimitGb', 'currentPeriodEnd'],
    organizations: ['status', 'tier', 'engagementType', 'serviceMode', 'contractId', 'activeContractId', 'activeContractNumber', 'modernizationStatus', 'contractExpiresAt', 'contractCapacity', 'contractStatus', 'members'],
  };
  await transaction(async (session) => {
    for (const { collection, row } of backup.documents) {
      const $set = {};
      const $unset = {};
      for (const field of fields[collection]) {
        if (row[field] === undefined) $unset[field] = '';
        else $set[field] = row[field];
      }
      await db.collection(collection).updateOne({ _id: row._id }, {
        ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}),
      }, { session });
    }
    await db.collection('audit_logs').insertOne({
      action: `${MARK}_ROLLED_BACK`, resourceType: 'CONTRACT', resourceId: repaired.resourceId,
      eventKey: `contract-workspace-relink-rollback-${backup.repairId}`,
      metadata: { repairId: String(backup.repairId), contractNumber: backup.contractNumber }, createdAt: new Date(), updatedAt: new Date(),
    }, { session });
  });
  return { rolledBack: backup.contractNumber, records: backup.documents.length };
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) refuse('MONGODB_URI is required.');
  const writes = args.includes('--apply') || args.includes('--rollback');
  if (writes && [process.env.NODE_ENV, process.env.APP_ENV].some((value) => /^(production|staging)$/i.test(value ?? ''))) {
    refuse('Writes are refused when NODE_ENV or APP_ENV is production or staging.');
  }
  await mongoose.connect(uri, { autoIndex: false });
  const { db } = mongoose.connection;
  if (writes && option('--confirm-db') !== db.databaseName) refuse(`Add --confirm-db ${db.databaseName} to confirm the target database.`);
  if (args.includes('--rollback')) return rollback(db, path.resolve(option('--rollback')));

  const number = option('--contract') ?? refuse('--contract <number> is required.');
  const state = await plan(db, number);
  if (state.done) return { contractNumber: number, result: 'NOTHING_TO_DO', workspace: brief(state.workspace) };
  const report = {
    contractNumber: number, database: db.databaseName, mode: args.includes('--apply') ? 'APPLY' : 'DRY_RUN',
    proof: { signerId: String(state.signer._id), ownsWorkspaces: 1, paidInvoices: state.paid, currentWorkspaceExists: false },
    from: state.missing, to: brief(state.workspace),
    relink: state.references.map(({ collection, field, row }) => `${collection}/${row._id}.${field}`),
    keptAsHistory: state.untouched, dataInWorkspace: await usageCount(db, state.workspace._id),
  };
  if (!args.includes('--apply')) return report;
  report.backup = await apply(db, number, state);
  const after = await db.collection('organizations').findOne({ _id: state.workspace._id });
  return { ...report, after: brief(after), dataInWorkspaceAfter: await usageCount(db, state.workspace._id) };
}

main()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((error) => {
    console.error(error instanceof Refused ? `REFUSED: ${error.message}` : error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
