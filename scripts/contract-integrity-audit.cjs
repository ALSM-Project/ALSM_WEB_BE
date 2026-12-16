/* Read-only contract / workspace / billing integrity audit.
 *
 *   node scripts/contract-integrity-audit.cjs [--json report.json]
 *
 * Reads MONGODB_URI from the environment or .env. It never writes to the database and prints IDs and
 * contract numbers only: no names, e-mails, bank data or signatures. Exit code 2 means findings. */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { MongoClient } = require('mongodb');

const ENDED = ['TERMINATED', 'CANCELLED', 'CANCELED', 'REJECTED', 'CANCELLED_UNPAID'];
const upper = (value) => String(value ?? '').trim().toUpperCase();
const today = () => new Date().toISOString().slice(0, 10);
const day = (value) => {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
};
const inForce = (contract) =>
  upper(contract.status) === 'ACTIVE' &&
  ['', 'COMPLETED'].includes(upper(contract.activationStatus)) &&
  (!contract.billingTerms || Boolean(contract.signedBillingTerms)) &&
  !(day(contract.endDate) && day(contract.endDate) < today());

async function audit(db) {
  const findings = [];
  const add = (check, severity, record, detail = {}) => findings.push({ check, severity, ...record, ...detail });
  const all = (name, projection, filter = {}) => db.collection(name).find(filter, { projection }).toArray();
  const [contracts, organizations, invoices, subscriptions, users, projects, leads, payments] = await Promise.all([
    all('contracts', {
      contractNumber: 1, organizationId: 1, status: 1, lifecycleStatus: 1, activationStatus: 1, paymentStatus: 1, serviceMode: 1,
      endDate: 1, billingTerms: 1, signedBillingTerms: 1, 'signingProcess.customerSigner.authenticatedUserId': 1, customerUserId: 1,
      'signingProcess.customerSigningStatus': 1, 'scope.screensQuota': 1,
    }),
    all('organizations', { status: 1, contractId: 1, activeContractId: 1, activeContractNumber: 1, serviceMode: 1, engagementType: 1, members: 1, contractExpiresAt: 1, 'contractCapacity.screenCapacity': 1 }),
    all('invoices', { invoiceNumber: 1, contractId: 1, contractNumber: 1, organizationId: 1, status: 1, scheduleVersion: 1, stageSequence: 1 }),
    all('subscriptions', { contractId: 1, contractNumber: 1, organizationId: 1, status: 1 }),
    all('users', { organizationId: 1 }),
    all('projects', { organizationId: 1, contractId: 1, contractNumber: 1, serviceType: 1, deletedAt: 1 }),
    all('leads', { convertedOrganizationId: 1 }),
    all('contract_payment_transactions', { transactionId: 1, bankTransactionId: 1, accountNumber: 1 }).catch(() => []),
  ]);
  const orgs = new Map(organizations.map((row) => [String(row._id), row]));
  const contractById = new Map(contracts.map((row) => [String(row._id), row]));
  const contractNumbers = new Set(contracts.map((row) => row.contractNumber).filter(Boolean));
  const duplicates = (rows, key) => {
    const groups = new Map();
    for (const row of rows) {
      const value = key(row);
      if (value) groups.set(value, [...(groups.get(value) ?? []), String(row._id)]);
    }
    return [...groups].filter(([, ids]) => ids.length > 1);
  };

  for (const contract of contracts) {
    const record = { collection: 'contracts', id: String(contract._id), contractNumber: contract.contractNumber };
    const orgId = contract.organizationId ? String(contract.organizationId) : null;
    const workspace = orgId ? orgs.get(orgId) : null;
    const signerId = String(contract.signingProcess?.customerSigner?.authenticatedUserId ?? contract.customerUserId ?? '');
    const owned = signerId
      ? organizations.filter((org) => (org.members ?? []).some((m) => String(m.userId) === signerId && /OWNER/.test(m.role)))
      : [];
    if (!workspace) {
      if (orgId || inForce(contract)) {
        add(orgId ? 'CONTRACT_WORKSPACE_NOT_FOUND' : 'CONTRACT_WITHOUT_WORKSPACE', inForce(contract) ? 'CRITICAL' : 'WARNING', record, {
          organizationId: orgId,
          signerWorkspaces: owned.map((org) => String(org._id)),
          repair: owned.length === 1 ? 'PROVABLE_BY_SIGNER_ID' : 'MANUAL_REVIEW',
        });
      }
      continue;
    }
    if (inForce(contract)) {
      if (workspace.status !== 'ACTIVE') add('ACTIVE_CONTRACT_INACTIVE_WORKSPACE', 'CRITICAL', record, { organizationId: orgId, workspaceStatus: workspace.status });
      const pointer = String(workspace.activeContractId ?? workspace.contractId ?? '');
      const target = contractById.get(pointer);
      if (!pointer || !target || !inForce(target)) add('WORKSPACE_POINTS_TO_NO_VALID_CONTRACT', 'WARNING', record, { organizationId: orgId, pointer: pointer || null });
      if (signerId && !(workspace.members ?? []).some((m) => String(m.userId) === signerId)) {
        add('SIGNER_NOT_A_MEMBER', 'WARNING', record, { organizationId: orgId });
      }
      if (!subscriptions.some((row) => String(row.contractId) === record.id)) add('ACTIVE_CONTRACT_WITHOUT_SERVICE_PACKAGE', 'WARNING', record);
    } else if (
      contract.paymentStatus === 'Payment Verified' && upper(contract.activationStatus) !== 'COMPLETED' &&
      !ENDED.includes(upper(contract.status))
    ) {
      add('PAID_BUT_NOT_ACTIVATED', 'CRITICAL', record, { organizationId: orgId, activationStatus: contract.activationStatus ?? null });
    }
  }

  for (const org of organizations) {
    const record = { collection: 'organizations', id: String(org._id) };
    const pointer = String(org.activeContractId ?? org.contractId ?? '');
    if (!pointer) continue;
    const target = contractById.get(pointer);
    if (!target) add('WORKSPACE_CONTRACT_NOT_FOUND', 'WARNING', record, { pointer });
    else if (String(target.organizationId) !== record.id) add('WORKSPACE_CONTRACT_OF_OTHER_WORKSPACE', 'CRITICAL', record, { pointer });
    else if (org.status === 'ACTIVE' && !inForce(target)) add('ACTIVE_WORKSPACE_WITHOUT_VALID_CONTRACT', 'WARNING', record, { contractNumber: target.contractNumber });
    if (target && inForce(target) && target.scope?.screensQuota !== undefined && org.contractCapacity?.screenCapacity !== target.scope.screensQuota) {
      add('WORKSPACE_CAPACITY_DIFFERS_FROM_CONTRACT', 'WARNING', record, { contractNumber: target.contractNumber, workspace: org.contractCapacity?.screenCapacity, contract: target.scope.screensQuota });
    }
    if (org.status === 'ACTIVE' && upper(org.engagementType) === 'TRIAL') add('ACTIVE_WORKSPACE_LABELLED_TRIAL', 'WARNING', record, { contractNumber: target?.contractNumber });
  }

  for (const [name, rows, field] of [
    ['invoices', invoices, 'organizationId'], ['subscriptions', subscriptions, 'organizationId'],
    ['users', users, 'organizationId'], ['projects', projects, 'organizationId'], ['leads', leads, 'convertedOrganizationId'],
  ]) {
    for (const row of rows) {
      if (row[field] && !orgs.has(String(row[field]))) {
        add('ORPHAN_WORKSPACE_REFERENCE', row.deletedAt ? 'INFO' : 'WARNING', { collection: name, id: String(row._id) },
          { field, organizationId: String(row[field]), contractNumber: row.contractNumber });
      }
    }
  }
  for (const [name, rows] of [['invoices', invoices], ['subscriptions', subscriptions], ['projects', projects]]) {
    for (const row of rows) {
      const contract = row.contractId ? contractById.get(String(row.contractId)) : null;
      const missing = (row.contractId && !contract) || (!row.contractId && row.contractNumber && !contractNumbers.has(row.contractNumber));
      const record = { collection: name, id: String(row._id), contractNumber: row.contractNumber };
      if (missing) add('CONTRACT_REFERENCE_NOT_FOUND', row.deletedAt ? 'INFO' : 'WARNING', record);
      else if (contract && row.organizationId && String(contract.organizationId) !== String(row.organizationId)) {
        add('CONTRACT_WORKSPACE_MISMATCH', 'CRITICAL', record, { organizationId: String(row.organizationId), contractOrganizationId: String(contract.organizationId) });
      }
    }
  }
  for (const [value, ids] of duplicates(contracts, (row) => row.contractNumber)) add('DUPLICATE_CONTRACT_NUMBER', 'CRITICAL', { collection: 'contracts', contractNumber: value, ids });
  for (const [value, ids] of duplicates(subscriptions.filter((row) => row.status === 'ACTIVE'), (row) => row.contractId && String(row.contractId))) add('DUPLICATE_ACTIVE_SERVICE_PACKAGE', 'CRITICAL', { collection: 'subscriptions', contractId: value, ids });
  for (const [value, ids] of duplicates(invoices.filter((row) => row.status === 'PAID'),
    (row) => row.contractId && `${row.contractId}/${row.scheduleVersion ?? 'single'}/${row.stageSequence ?? 1}`)) {
    add('SEVERAL_PAID_INVOICES_FOR_ONE_STAGE', 'CRITICAL', { collection: 'invoices', stage: value, ids });
  }
  for (const [, ids] of duplicates(payments, (row) => {
    const reference = row.transactionId ?? row.bankTransactionId;
    return reference && `${row.accountNumber ?? ''}/${reference}`;
  })) add('DUPLICATE_BANK_TRANSACTION', 'CRITICAL', { collection: 'contract_payment_transactions', ids });

  const order = { CRITICAL: 0, WARNING: 1, INFO: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.check.localeCompare(b.check));
  const summary = {};
  for (const row of findings) summary[`${row.severity} ${row.check}`] = (summary[`${row.severity} ${row.check}`] ?? 0) + 1;
  return {
    auditedAt: new Date().toISOString(),
    counts: {
      contracts: contracts.length, contractsInForce: contracts.filter(inForce).length, organizations: organizations.length,
      invoices: invoices.length, subscriptions: subscriptions.length, projects: projects.length, users: users.length,
    },
    summary,
    findings,
  };
}

module.exports = { audit };

if (require.main === module) {
  (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is required.');
    const client = new MongoClient(uri);
    await client.connect();
    try {
      const report = await audit(client.db());
      const at = process.argv.indexOf('--json');
      if (at > 0) fs.writeFileSync(process.argv[at + 1], JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.findings.some((row) => row.severity !== 'INFO') ? 2 : 0;
    } finally {
      await client.close();
    }
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
