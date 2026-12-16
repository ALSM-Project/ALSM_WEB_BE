/* Repairs records named one by one; contracts whose workspace is missing use contract-workspace-repair.cjs.
 * Build first (npm run build): it runs dist.
 *
 *   node scripts/workspace-reference-repair.cjs [--user <id>]... [--project <id>]... [--contract <number>]...
 *        dry run (default); add --apply --confirm-db <db name> to write
 *   node scripts/workspace-reference-repair.cjs --rollback <backup.json> --confirm-db <db name>
 *
 * --user      the account's workspace is missing: use the only workspace it is a member of, by ID.
 * --project   a deleted project's workspace is missing: use the only workspace its creator owns, by ID.
 * --contract  the contract is in force and its workspace exists, but kept trial values: provision it again
 *             with the application's own code. Nothing is guessed from an e-mail. */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const mongoose = require('mongoose');
const { EJSON } = mongoose.mongo.BSON;

const { ObjectId } = mongoose.mongo;
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const all = (name) => args.flatMap((value, index) => (value === name ? [args[index + 1]] : []));
const MARK = 'WORKSPACE_REFERENCE_REPAIRED';
const FIELDS = {
  users: ['organizationId', 'role', 'roles'],
  projects: ['organizationId'],
  subscriptions: ['organizationId', 'contractNumber', 'tier', 'status', 'serviceMode', 'screensLimit', 'projectsLimit', 'storageLimitGb', 'currentPeriodEnd'],
  organizations: ['status', 'tier', 'engagementType', 'serviceMode', 'contractId', 'activeContractId', 'activeContractNumber', 'modernizationStatus', 'contractExpiresAt', 'contractCapacity', 'contractStatus', 'members'],
};

class Refused extends Error {}
const refuse = (reason) => { throw new Refused(reason); };
const both = (id) => ({ $in: [new ObjectId(String(id)), String(id)] });
const byId = (db, name, id) => (ObjectId.isValid(String(id ?? '')) ? db.collection(name).findOne({ _id: new ObjectId(String(id)) }) : null);

/** The single workspace of an account, by membership ID. */
async function onlyWorkspace(db, userId, label, owner) {
  const member = { userId: both(userId), ...(owner ? { role: { $in: ['OWNER', 'ORGANIZATION_OWNER'] } } : {}) };
  const found = await db.collection('organizations').find({ members: { $elemMatch: member } }).toArray();
  if (found.length !== 1) refuse(`${label}: the account has ${found.length} workspaces; a person must choose.`);
  return found[0];
}

async function plan(db) {
  const links = [];
  const contracts = [];
  for (const name of ['users', 'projects']) {
    for (const id of all(name === 'users' ? '--user' : '--project')) {
      const label = `${name}/${id}`;
      const row = (await byId(db, name, id)) ?? refuse(`${label} was not found.`);
      if (row.organizationId && (await byId(db, 'organizations', row.organizationId))) { links.push({ label, done: true }); continue; }
      if (!row.organizationId) refuse(`${label} names no workspace; that is not the defect this script repairs.`);
      if (name === 'users' && row.isPlatformAdmin) refuse(`${label} is a platform administrator.`);
      if (name === 'projects' && !row.deletedAt) refuse(`${label} is live; moving it changes who can see it, so a person must decide.`);
      if (name === 'projects' && !ObjectId.isValid(String(row.createdBy ?? ''))) refuse(`${label} has no recorded creator ID.`);
      const workspace = await onlyWorkspace(db, name === 'users' ? row._id : row.createdBy, label, name === 'projects');
      links.push({ label, collection: name, row, workspace });
    }
  }
  const { contractState } = require('../dist/modules/crm/domain/contract-entitlement');
  const { findContractSigner } = require('../dist/modules/crm/application/contract-provisioning');
  for (const number of all('--contract')) {
    const rows = await db.collection('contracts').find({ contractNumber: number }).toArray();
    if (rows.length !== 1) refuse(`Expected one contract ${number}, found ${rows.length}.`);
    const [contract] = rows;
    if (contractState(contract) !== 'EFFECTIVE') refuse(`${number} is ${contractState(contract)}, not in force.`);
    const workspace = (await byId(db, 'organizations', contract.organizationId)) ?? refuse(`${number}: use contract-workspace-repair.cjs.`);
    if (workspace.status === 'SUSPENDED') refuse(`${number}: the workspace is suspended.`);
    if (String(workspace.activeContractId ?? workspace.contractId ?? '') !== String(contract._id)) refuse(`${number}: the workspace does not point to this contract.`);
    const signer = await findContractSigner(db, contract);
    if (!signer || !(workspace.members ?? []).some((member) => String(member.userId) === String(signer._id))) refuse(`${number}: the recorded signer is not a member of the workspace.`);
    if (!(await db.collection('invoices').findOne({ contractId: both(contract._id), status: 'PAID' }))) refuse(`${number}: no PAID invoice names this contract by ID.`);
    const subscriptions = await db.collection('subscriptions').find({ contractId: String(contract._id) }).toArray();
    if (subscriptions.length !== 1) refuse(`${number}: expected one subscription, found ${subscriptions.length}.`);
    const managed = ['WE_CONVERT_FOR_YOU', 'ALSM_MANAGED', 'HYBRID'].includes(String(contract.serviceMode).toUpperCase());
    if (managed && !(await db.collection('projects').findOne({ $or: [{ contractId: String(contract._id) }, { contractNumber: number }] }))) {
      refuse(`${number}: its managed project is missing, so provisioning would create one; a person must decide.`);
    }
    const scope = contract.scope ?? {};
    const capacity = workspace.contractCapacity ?? {};
    const done = workspace.engagementType === 'Enterprise' && capacity.screenCapacity === scope.screensQuota && capacity.programCapacity === scope.programsQuota;
    contracts.push({ label: `contracts/${number}`, done, contract, workspace, signer, subscription: subscriptions[0] });
  }
  if (!links.length && !contracts.length) refuse('Name at least one --user, --project or --contract.');
  return { links, contracts };
}

const brief = (workspace) => Object.fromEntries(['status', 'engagementType', 'serviceMode', 'activeContractNumber', 'contractCapacity'].map((key) => [key, workspace[key]]));

async function transaction(work) {
  const session = await mongoose.connection.startSession();
  try { return await session.withTransaction(() => work(session)); } finally { await session.endSession(); }
}

async function apply(db, links, contracts) {
  const { provisionContractWorkspace } = require('../dist/modules/crm/application/contract-provisioning');
  const now = new Date();
  const id = new ObjectId();
  const documents = [
    ...links.map(({ collection, row }) => ({ collection, row })),
    ...contracts.flatMap(({ workspace, signer, subscription }) => [
      { collection: 'organizations', row: workspace }, { collection: 'users', row: signer }, { collection: 'subscriptions', row: subscription },
    ]),
  ];
  const directory = path.resolve(__dirname, '../backups');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `workspace-reference-repair-${now.toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, EJSON.stringify({ repairId: id, database: db.databaseName, createdAt: now, documents }, null, 2, { relaxed: false }), { flag: 'wx' });
  await transaction(async (session) => {
    for (const { label, collection, row, workspace } of links) {
      const value = typeof row.organizationId === 'string' ? String(workspace._id) : workspace._id;
      const result = await db.collection(collection).updateOne({ _id: row._id, organizationId: row.organizationId }, { $set: { organizationId: value } }, { session });
      if (result.modifiedCount !== 1) throw new Error(`${label} changed while the repair was running; nothing was saved.`);
    }
    for (const { contract } of contracts) await provisionContractWorkspace(db, session, contract, now, { requireSigner: true });
    await db.collection('audit_logs').insertOne({
      _id: id, action: MARK, resourceType: 'WORKSPACE', resourceId: String(id), eventKey: `workspace-reference-repair-${id}`,
      metadata: {
        records: [...links, ...contracts].map((item) => item.label).join(', '),
        previous: links.map(({ label, row }) => `${label}=${row.organizationId}`).join(', '), backup: path.basename(file),
      },
      createdAt: now, updatedAt: now,
    }, { session });
  });
  return file;
}

async function rollback(db, file) {
  const backup = EJSON.parse(fs.readFileSync(file, 'utf8'), { relaxed: false });
  if (backup.database !== db.databaseName) refuse('The backup belongs to another database.');
  if (!(await db.collection('audit_logs').findOne({ _id: backup.repairId, action: MARK }))) refuse('This repair is not recorded in the database.');
  const eventKey = `workspace-reference-repair-rollback-${backup.repairId}`;
  if (await db.collection('audit_logs').findOne({ eventKey })) refuse('Already rolled back.');
  await transaction(async (session) => {
    // Only the fields the repair can write are restored, so work done since then is kept.
    for (const { collection, row } of backup.documents) {
      const $set = {};
      const $unset = {};
      for (const field of FIELDS[collection]) {
        if (row[field] === undefined) $unset[field] = '';
        else $set[field] = row[field];
      }
      await db.collection(collection).updateOne({ _id: row._id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) }, { session });
    }
    await db.collection('audit_logs').insertOne({
      action: `${MARK}_ROLLED_BACK`, resourceType: 'WORKSPACE', resourceId: String(backup.repairId), eventKey,
      metadata: { repairId: String(backup.repairId) }, createdAt: new Date(), updatedAt: new Date(),
    }, { session });
  });
  return { rolledBack: path.basename(file), records: backup.documents.length };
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

  const state = await plan(db);
  const links = state.links.filter((item) => !item.done);
  const contracts = state.contracts.filter((item) => !item.done);
  const report = {
    database: db.databaseName, mode: args.includes('--apply') ? 'APPLY' : 'DRY_RUN',
    alreadyCorrect: [...state.links, ...state.contracts].filter((item) => item.done).map((item) => item.label),
    links: links.map(({ label, row, workspace }) => ({ record: label, from: String(row.organizationId), to: String(workspace._id), workspaceStatus: workspace.status })),
    contracts: contracts.map(({ label, contract, workspace }) => ({
      record: label, workspace: String(workspace._id), before: brief(workspace),
      contractScope: { screens: contract.scope?.screensQuota, programs: contract.scope?.programsQuota, storageGb: contract.scope?.storageGb },
    })),
  };
  if (!links.length && !contracts.length) return { ...report, result: 'NOTHING_TO_DO' };
  if (!args.includes('--apply')) return report;
  report.backup = await apply(db, links, contracts);
  report.after = await Promise.all(contracts.map(async ({ label, workspace }) => ({ record: label, after: brief(await byId(db, 'organizations', workspace._id)) })));
  return report;
}

main()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((error) => {
    console.error(error instanceof Refused ? `REFUSED: ${error.message}` : error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
