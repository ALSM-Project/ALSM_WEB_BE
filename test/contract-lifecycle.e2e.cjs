/* Contract lifecycle E2E over real HTTP (register, sign, webhook, activate, use, expire).
 * Opt-in and isolated: loopback replica set, database name alsm_payment_*, synthetic accounts,
 * no payment provider and no external AI call. Never point it at an existing application DB. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MongoClient, ObjectId } = require('mongodb');

const uri = process.env.ALSM_PAYMENT_TEST_URI || '';
const origin = process.env.QA_API_ORIGIN || '';
const webhookToken = process.env.QA_WEBHOOK_TOKEN || '';
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/alsm_payment_[a-z0-9_]+\?/.test(uri) || !/^http:\/\/127\.0\.0\.1:\d+\/api\/v1$/.test(origin)) {
  throw new Error('Supply the isolated loopback database and API.');
}
const run = Date.now().toString(36);
const password = 'Synthetic-Only-2026!';
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const day = 86_400_000;
const date = (offset) => new Date(Date.now() + offset * day).toISOString().slice(0, 10);
let db;
let admin;
let bankTx = Date.now() % 1_000_000_000;

async function api(route, token, method = 'GET', body, headers = {}) {
  const form = body instanceof FormData;
  const response = await fetch(origin + route, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body && !form ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: form ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, code: json?.code ?? json?.error?.code, text };
}
async function ok(...args) {
  const response = await api(...args);
  assert(response.status < 300, `${args[2] ?? 'GET'} ${args[0]} -> ${response.status} ${response.text.slice(0, 300)}`);
  return response.json;
}
async function denied(expected, code, ...args) {
  const response = await api(...args);
  assert.equal(response.status, expected, `${args[2] ?? 'GET'} ${args[0]} -> ${response.status} ${response.text.slice(0, 300)}`);
  if (code) assert.equal(response.code, code, response.text.slice(0, 300));
  return response.json;
}
async function test(id, name, work) {
  try {
    results.push({ id, name, status: 'PASS', detail: await work() });
  } catch (error) {
    results.push({ id, name, status: 'FAIL', error: String(error.message).slice(0, 600) });
  }
  const last = results.at(-1);
  console.log(`${last.status} ${id} ${name}${last.error ? `\n     ${last.error}` : ''}`);
}

async function customer(key) {
  const email = `${key}-${run}@example.test`;
  await ok('/auth/register', null, 'POST', { email, password, fullName: `Khach ${key} ${run}` });
  // The verification mail is outside this test; everything after it is the real flow.
  await db.collection('users').updateOne({ email }, { $set: { isEmailVerified: true } });
  const account = { key, email };
  account.login = async () => {
    account.token = (await ok('/auth/login', null, 'POST', { email, password })).accessToken;
    return account.token;
  };
  await account.login();
  const user = await db.collection('users').findOne({ email });
  account.userId = String(user._id);
  account.orgId = String((await db.collection('organizations').findOne({ 'members.userId': user._id }))._id);
  return account;
}
const org = (account) => db.collection('organizations').findOne({ _id: new ObjectId(account.orgId) });
const contractDoc = (id) => db.collection('contracts').findOne({ _id: new ObjectId(id) });
const project = (account, name, body = {}) =>
  ok('/projects', account.token, 'POST', { name: `${name}-${run}`, conversionType: 'BMS_DSPF_TO_REACT', ...body });

async function draft(account, serviceMode, extra = {}) {
  const body = {
    title: `Hop dong kiem thu ${account.key}`, serviceMode, contractType: 'ENTERPRISE_HYBRID_MSA',
    organizationId: account.orgId, planTier: 'ENTERPRISE', effectiveDate: date(-1), endDate: date(365),
    customer: {
      companyName: 'Cong ty kiem thu', taxId: '0101234567', businessAddress: '10 Duong Kiem Thu, Ha Noi',
      representativeName: 'Tran Kiem Thu', representativeTitle: 'Giam doc', contactEmail: account.email, contactPhone: '0900000000',
    },
    scope: { screensQuota: 3, programsQuota: 2, storageGb: 5, targetTechnology: 'React + Java', sourceCodeType: 'BMS/COBOL' },
    commercialTerms: { totalValue: 110000, subtotal: 100000, vatRate: 10, vatAmount: 10000, currency: 'VND' },
    ...extra,
  };
  const created = await ok('/enterprise-contracts', admin.token, 'POST', body);
  return String(created.id ?? created._id ?? created.contract?.id ?? created.contract?._id);
}
async function sign(account, id) {
  await ok(`/enterprise-contracts/${id}/submit-review`, admin.token, 'POST', {});
  let doc = await contractDoc(id);
  if (doc.lifecycleStatus === 'READY_FOR_SIGNATURE') await ok(`/enterprise-contracts/${id}/send`, admin.token, 'POST', {});
  await ok(`/enterprise-contracts/${id}/customer-sign`, account.token, 'POST',
    { signerName: 'Tran Kiem Thu', signerTitle: 'Giam doc', signerEmail: account.email });
  doc = await contractDoc(id);
  if (doc.signingProcess?.providerSigningStatus !== 'SIGNED') {
    await ok(`/enterprise-contracts/${id}/sign`, admin.token, 'POST',
      { signerRole: 'ALSM_PROVIDER', signerName: 'ALSM QA', signerTitle: 'Giam doc', signerEmail: admin.email });
  }
  return contractDoc(id);
}
const invoiceOf = (id) => db.collection('invoices').findOne({ contractId: id });
const webhook = (tx) => ok('/webhook/casso', null, 'POST', { error: 0, data: [tx] }, { 'secure-token': webhookToken });
const transfer = (reference, amount) => ({
  id: ++bankTx, tid: `T${bankTx}`, description: `CK ${reference}`, amount, cusum_balance: 0,
  when: new Date().toISOString(), accountNumber: '9900112233', bank_sub_acc_id: '9900112233',
});
async function activate(account, serviceMode, extra) {
  const id = await draft(account, serviceMode, extra);
  await sign(account, id);
  const invoice = await invoiceOf(id);
  const tx = transfer(invoice.invoiceNumber, invoice.amountVnd);
  await webhook(tx);
  return { id, tx, invoice };
}
const subscriptionsOf = (id) => db.collection('subscriptions').find({ contractId: { $in: [id, new ObjectId(id)] } }).toArray();
async function effective(account, id) {
  const [contract, workspace, subscriptions] = await Promise.all([contractDoc(id), org(account), subscriptionsOf(id)]);
  assert.equal(contract.status, 'ACTIVE');
  assert.equal(contract.activationStatus, 'COMPLETED');
  assert.equal(String(contract.organizationId), account.orgId);
  assert.equal(workspace.status, 'ACTIVE');
  assert.equal(String(workspace.contractId), id);
  assert.equal(subscriptions.length, 1);
  assert.equal(subscriptions[0].status, 'ACTIVE');
  return { contract, workspace };
}
const usage = (account) => ok('/billing/usage', account.token);
const readiness = (account, id) => api(`/projects/${id}/ai-validation-readiness`, account.token);
const bms = path.resolve(__dirname, '../../ALSM_TOOL/py/convert2fe/bms_src');
async function upload(account, projectId, name) {
  const form = new FormData();
  form.append('files', new Blob([fs.readFileSync(path.join(bms, name))]), name);
  return api(`/projects/${projectId}/conversion-sources`, account.token, 'POST', form);
}
async function convertAll(token, projectId) {
  const projectFilter = { projectId: new ObjectId(projectId) };
  for (const screen of await db.collection('screens').find(projectFilter).toArray()) {
    await ok(`/projects/${projectId}/conversions`, token, 'POST', { screenId: String(screen._id) });
  }
  for (let i = 0; i < 60; i++) {
    const open = await db.collection('conversion_jobs')
      .countDocuments({ ...projectFilter, status: { $nin: ['COMPLETED', 'FAILED', 'CANCELLED'] } });
    if (!open) break;
    await sleep(1000);
  }
  return db.collection('conversion_jobs').find(projectFilter).toArray();
}
async function seedCompleted(account, projectId, count, conversionType, screenIds) {
  const now = new Date();
  await db.collection('conversion_jobs').insertMany(Array.from({ length: count }, (_, i) => ({
    organizationId: new ObjectId(account.orgId), projectId: new ObjectId(projectId), conversionType,
    screenId: screenIds?.[i % screenIds.length] ?? new ObjectId(), status: 'COMPLETED', priority: 'NORMAL', attemptCount: 1,
    createdBy: new ObjectId(account.userId), completedAt: now, createdAt: now, updatedAt: now,
  })));
}

async function main() {
  const client = new MongoClient(uri);
  await client.connect();
  db = client.db();
  try {
    admin = await customer('admin');
    await db.collection('users').updateOne({ _id: new ObjectId(admin.userId) }, { $set: { isPlatformAdmin: true } });
    await admin.login();
    await db.collection('bank_configs').updateOne({ accountNumber: '9900112233' }, { $set: {
      bankId: '970400', bankName: 'QA Bank', accountNumber: '9900112233', accountName: 'QA ONLY', isActive: true,
      approvedBy: admin.userId, approvedAt: new Date(),
    } }, { upsert: true });

    const a = await customer('platform');
    const trial = [];
    let platform;
    let converted = [];
    await test('TC01', 'New customer registers and gets one Trial workspace', async () => {
      assert.equal((await org(a)).status, 'TRIAL');
      assert.equal(await db.collection('organizations').countDocuments({ 'members.userId': new ObjectId(a.userId) }), 1);
      assert.equal((await usage(a)).plan?.contractStatus ?? null, null);
    });
    await test('TC02', 'Trial customer creates several projects and converts one', async () => {
      for (const name of ['trial-1', 'trial-2']) trial.push(await project(a, name));
      const uploaded = await upload(a, trial[0].id, 'BNK1ACC.bms');
      assert(uploaded.status < 300, uploaded.text.slice(0, 300));
      converted = await convertAll(a.token, trial[0].id);
      assert(converted.length > 0 && converted.every((job) => job.status === 'COMPLETED'),
        JSON.stringify(converted.map((job) => [job.status, job.errorCode, job.errorMessage])).slice(0, 400));
      const ready = await readiness(a, trial[0].id);
      assert.match(ready.text, /TRIAL|CONTRACT/);
      return { realConversions: converted.length, aiReadinessInTrial: ready.code ?? ready.json };
    });
    await test('TC26', 'A draft naming a workspace that does not exist is refused', async () => {
      const before = await db.collection('contracts').countDocuments();
      await assert.rejects(draft({ ...a, orgId: new ObjectId().toHexString() }, 'SELF_SERVICE_CONVERSION'), /CONTRACT_ORGANIZATION_NOT_FOUND/);
      assert.equal(await db.collection('contracts').countDocuments(), before);
    });
    await test('TC03', 'Trial upgrades to PLATFORM-BASED in the same workspace', async () => {
      const own = { organizationId: new ObjectId(a.orgId) };
      const before = await db.collection('projects').find(own).toArray();
      platform = await activate(a, 'SELF_SERVICE_CONVERSION');
      const { workspace } = await effective(a, platform.id);
      assert.equal(workspace.serviceMode, 'CUSTOMER_SELF_SERVICE');
      assert.equal(workspace.contractCapacity.screenCapacity, 3);
      assert.equal(await db.collection('organizations').countDocuments({ 'members.userId': new ObjectId(a.userId) }), 1);
      const after = await db.collection('projects').find(own).toArray();
      assert.deepEqual(after.map((row) => String(row._id)), before.map((row) => String(row._id)));
      assert.equal(await db.collection('conversion_jobs').countDocuments({ projectId: new ObjectId(trial[0].id) }), converted.length);
      return 'same workspace id; projects and jobs kept';
    });
    await test('TC04', 'Existing trial projects work under the contract', async () => {
      const uploaded = await upload(a, trial[1].id, 'BNK1CDM.bms');
      assert(uploaded.status < 300, uploaded.text.slice(0, 300));
      const jobs = await convertAll(a.token, trial[1].id);
      assert(jobs.length > 0 && jobs.every((job) => job.status === 'COMPLETED'));
      await project(a, 'after-upgrade');
      return { conversionsAfterActivation: jobs.length };
    });
    await test('TC22', 'Billing, bootstrap and navigation resolve the same contract', async () => {
      const number = (await contractDoc(platform.id)).contractNumber;
      const [stats, context, bootstrap] = await Promise.all([
        usage(a), ok('/navigation/contract-context', a.token), ok('/session/bootstrap', a.token),
      ]);
      assert.equal(stats.plan.contractNumber, number);
      assert.equal(stats.plan.contractStatus, 'EFFECTIVE');
      assert(JSON.stringify(context).includes('ACTIVE'), JSON.stringify(context).slice(0, 300));
      assert(JSON.stringify(bootstrap).includes(number), JSON.stringify(bootstrap).slice(0, 500));
      return { plan: stats.plan, context };
    });
    await test('TC23', 'AI validation is not blocked by contract state, only by its own controls', async () => {
      const first = await readiness(a, trial[0].id);
      assert(!/TRIAL|CONTRACT/.test(first.text), first.text.slice(0, 300));
      // Entitlement and consent stay separate decisions: grant them the way an administrator and the customer would.
      await db.collection('organizations').updateOne({ _id: new ObjectId(a.orgId) }, { $set: {
        'limits.aiValidationEnabled': true, aiPrivacyPolicy: 'EXTERNAL_AI_ALLOWED',
        aiConsent: { policy: 'EXTERNAL_AI_ALLOWED', validation: true, suggestedFix: false },
      } });
      const second = await readiness(a, trial[0].id);
      // The next gate is the provider/spending approval, which this isolated run deliberately leaves closed.
      assert.equal(second.code, 'AI_PROVIDER_PROFILE_UNAPPROVED', second.text.slice(0, 300));
      const noPolicy = first.code;
      assert.equal(noPolicy, 'AI_PLATFORM_ENTITLEMENT_REQUIRED');
      return { withoutConsent: first.code ?? first.json, withConsent: second.code ?? second.json };
    });
    await test('TC24', 'Data migration is reachable after activation', async () => {
      const cobol = await project(a, 'cobol', { conversionType: 'COBOL_TO_JAVA' });
      await ok(`/projects/${cobol.id}/data-migration`, a.token);
      const form = new FormData();
      form.append('files', new Blob(['0001ABC\n']), 'ACCT.txt');
      const uploaded = await api(`/projects/${cobol.id}/data-migration/datasets`, a.token, 'POST', form);
      assert(!/CONTRACT|MANAGED|TRIAL/.test(uploaded.text), uploaded.text.slice(0, 300));
      return { datasetUpload: uploaded.status, code: uploaded.code };
    });
    await test('TC25', 'Export works after activation', async () => {
      const options = {
        selectedScreenIds: [String(converted[0].screenId)], outputOption: 'scaffold', frameworkTarget: 'react-19', stylingOption: 'tailwind',
        includeTypeScriptStrict: true, includeUnitTests: false, includeStorybook: false, includeDocumentation: false,
      };
      const preview = await api(`/projects/${trial[0].id}/export/preview`, a.token, 'POST', options);
      assert(preview.status < 300, preview.text.slice(0, 400));
      await ok(`/projects/${trial[0].id}/export/builds`, a.token);
      return 'preview built from the real conversion result';
    });
    await test('TC09', 'Replayed and concurrent webhooks change nothing', async () => {
      const state = async () => ({
        invoices: await db.collection('invoices').countDocuments({ contractId: platform.id }),
        paid: await db.collection('invoices').countDocuments({ contractId: platform.id, status: 'PAID' }),
        subscriptions: (await subscriptionsOf(platform.id)).length,
        workspaces: await db.collection('organizations').countDocuments({ 'members.userId': new ObjectId(a.userId) }),
        activatedAt: String((await contractDoc(platform.id)).activatedAt),
      });
      const before = await state();
      for (let i = 0; i < 3; i++) await webhook(platform.tx);
      await Promise.all(Array.from({ length: 6 }, () => webhook(platform.tx)));
      assert.deepEqual(await state(), before);
      return before;
    });
    await test('TC29', 'Same session, refresh and new login agree', async () => {
      const current = await ok('/auth/me', a.token);
      await a.login();
      assert.deepEqual(await ok('/auth/me', a.token), current);
      assert.equal((await usage(a)).plan.contractStatus, 'EFFECTIVE');
    });

    // Managed service
    const m = await customer('managed');
    const staff = await customer('staff');
    await ok(`/users/${staff.userId}/roles`, admin.token, 'PUT', { roles: ['CONVERSION_STAFF'] });
    await staff.login();
    let managedProject;
    await test('TC05', 'Customer signs MANAGED and gets one managed project', async () => {
      const managed = await activate(m, 'WE_CONVERT_FOR_YOU');
      const { workspace } = await effective(m, managed.id);
      assert.equal(workspace.serviceMode, 'ALSM_MANAGED');
      const projects = await db.collection('projects').find({ organizationId: new ObjectId(m.orgId) }).toArray();
      assert.equal(projects.length, 1);
      assert.equal(projects[0].serviceType, 'MANAGED');
      managedProject = String(projects[0]._id);
      await m.login();
    });
    await test('TC06', 'Partner uploads sources and follows progress', async () => {
      const uploaded = await upload(m, managedProject, 'BNK1CAM.bms');
      assert(uploaded.status < 300, uploaded.text.slice(0, 300));
      await ok(`/projects/${managedProject}`, m.token);
      await ok(`/projects/${managedProject}/conversions`, m.token);
    });
    await test('TC07', 'Partner cannot convert, fix or export, even through the API', async () => {
      const screen = String((await db.collection('screens').findOne({ projectId: new ObjectId(managedProject) }))._id);
      const code = 'MANAGED_SERVICE_STAFF_ONLY';
      const base = `/projects/${managedProject}`;
      const none = new ObjectId().toHexString();
      await denied(403, code, `${base}/conversions`, m.token, 'POST', { screenId: screen });
      await denied(403, code, `${base}/conversions/bulk`, m.token, 'POST', { screenIds: [screen] });
      await denied(403, code, `${base}/screens/${screen}/ai-remediate`, m.token, 'POST', {});
      await denied(403, code, `${base}/export/preview`, m.token, 'POST', {});
      await denied(403, code, `${base}/conversions/${none}/validation-runs`, m.token, 'POST', {});
      await denied(403, code, `${base}/validation-runs/${none}/ai-suggestions/${none}/apply`, m.token, 'POST', {});
      await denied(403, undefined, `${base}/conversions/jobs`, m.token, 'POST', { screenId: screen });
      assert.equal(await db.collection('conversion_jobs').countDocuments({ projectId: new ObjectId(managedProject) }), 0);
      return '7 routes refused, 0 jobs created';
    });
    await test('TC08', 'Assigned staff convert the managed project', async () => {
      await ok(`/projects/${managedProject}/assign-staff`, admin.token, 'POST', { staffId: staff.userId, note: 'QA' });
      const jobs = await convertAll(staff.token, managedProject);
      assert(jobs.length > 0 && jobs.every((job) => job.status === 'COMPLETED'), JSON.stringify(jobs.map((job) => [job.status, job.errorCode])));
      return { conversionsByStaff: jobs.length };
    });

    await test('TC28', 'Each contract type gets its own menu right after activation', async () => {
      const routes = async (account) => {
        const list = (nodes) => nodes.flatMap((node) => [node.route, ...list(node.children ?? [])]);
        return list(await ok('/navigation?application=WEB_3', account.token)).filter(Boolean);
      };
      const [platformMenu, managedMenu] = [await routes(a), await routes(m)];
      assert(platformMenu.includes('/organization/analytics') && !platformMenu.includes('/deliverables'), platformMenu.join());
      assert(managedMenu.includes('/deliverables') && !managedMenu.includes('/organization/analytics'), managedMenu.join());
      return { platformMenu, managedMenu };
    });

    // Failure and recovery
    await test('TC11', 'Package assignment failure rolls back everything, then recovers once', async () => {
      const c = await customer('rollback');
      const id = await draft(c, 'SELF_SERVICE_CONVERSION');
      await sign(c, id);
      const invoice = await invoiceOf(id);
      await db.createCollection('subscriptions').catch(() => undefined);
      await db.command({ collMod: 'subscriptions', validator: { contractId: { $nin: [id, new ObjectId(id)] } }, validationLevel: 'strict' });
      try { await webhook(transfer(invoice.invoiceNumber, invoice.amountVnd)); }
      finally { await db.command({ collMod: 'subscriptions', validator: {}, validationLevel: 'off' }); }
      const failed = await contractDoc(id);
      assert.equal((await invoiceOf(id)).status, 'PAID');
      assert.equal(failed.activationStatus, 'FAILED');
      assert.notEqual(failed.status, 'ACTIVE');
      assert.equal((await org(c)).status, 'TRIAL');
      assert.notEqual((await usage(c)).plan?.contractStatus, 'EFFECTIVE');
      await ok(`/enterprise-contracts/${id}/retry-provisioning`, admin.token, 'POST', {});
      await ok(`/enterprise-contracts/${id}/retry-provisioning`, admin.token, 'POST', {});
      await effective(c, id);
      assert.equal(await db.collection('invoices').countDocuments({ contractId: id }), 1);
      return 'FAILED and workspace still TRIAL, then ACTIVE after two retries with 1 subscription and 1 invoice';
    });

    // Several workspaces, contracts and members
    await test('TC12', 'Only the contracted workspace is upgraded when there are two', async () => {
      const c = await customer('two-workspaces');
      const second = new ObjectId();
      await db.collection('organizations').insertOne({ ...(await org(c)), _id: second, name: `Second ${run}`, normalizedName: `second-${run}` });
      const { id } = await activate(c, 'SELF_SERVICE_CONVERSION');
      await effective(c, id);
      const other = await db.collection('organizations').findOne({ _id: second });
      assert.equal(other.status, 'TRIAL');
      assert(!other.contractId);
      const stats = await ok('/billing/usage', c.token, 'GET', undefined, { 'x-organization-id': String(second) });
      assert.notEqual(stats.plan?.contractStatus, 'EFFECTIVE');
    });
    await test('TC13', 'Two contracts: the workspace keeps the valid one when the other ends', async () => {
      const c = await customer('two-contracts');
      const one = await activate(c, 'SELF_SERVICE_CONVERSION');
      const two = await activate(c, 'SELF_SERVICE_CONVERSION', { scope: { screensQuota: 9, programsQuota: 4, storageGb: 5 } });
      const driving = String((await org(c)).contractId);
      const other = driving === one.id ? two.id : one.id;
      const end = { reason: 'QA', effectiveTerminationDate: date(0) };
      await ok(`/enterprise-contracts/${driving}/terminate`, admin.token, 'POST', end);
      const workspace = await org(c);
      assert.equal(workspace.status, 'ACTIVE');
      assert.equal(String(workspace.contractId), other);
      assert.equal((await usage(c)).plan.contractStatus, 'EFFECTIVE');
      await ok(`/enterprise-contracts/${other}/terminate`, admin.token, 'POST', end);
      assert.notEqual((await usage(c)).plan?.contractStatus, 'EFFECTIVE');
    });
    await test('TC14', 'A member of the organization sees the same entitlement', async () => {
      const member = await customer('member');
      await db.collection('organizations').deleteOne({ _id: new ObjectId(member.orgId) });
      await db.collection('organizations').updateOne({ _id: new ObjectId(a.orgId) }, { $push: { members: { userId: new ObjectId(member.userId), role: 'MEMBER' } } });
      await db.collection('users').updateOne({ _id: new ObjectId(member.userId) }, { $set: { organizationId: new ObjectId(a.orgId) } });
      await member.login();
      const [mine, owner] = [await usage(member), await usage(a)];
      assert.equal(mine.plan.contractStatus, 'EFFECTIVE');
      assert.equal(mine.plan.contractNumber, owner.plan.contractNumber);
    });
    await test('TC27', 'Another tenant cannot read or use the contract, usage or project', async () => {
      const x = await customer('outsider');
      for (const route of [`/enterprise-contracts/${platform.id}`, `/projects/${trial[0].id}`, `/projects/${trial[0].id}/export/builds`]) {
        const response = await api(route, x.token);
        assert([403, 404].includes(response.status), `${route} -> ${response.status}`);
      }
      await denied(403, undefined, '/billing/usage', x.token, 'GET', undefined, { 'x-organization-id': a.orgId });
      const started = await api(`/projects/${trial[0].id}/conversions`, x.token, 'POST', { screenId: String(converted[0].screenId) });
      assert([403, 404].includes(started.status), String(started.status));
    });

    // Lifecycle changes
    const l = await customer('lifecycle');
    const life = await activate(l, 'SELF_SERVICE_CONVERSION');
    const lifeProject = await project(l, 'life');
    const set = (fields) => db.collection('contracts').updateOne({ _id: new ObjectId(life.id) }, { $set: fields });
    await test('TC15', 'Expired contract blocks new work, is shown as expired, and data stays readable', async () => {
      const end = (await contractDoc(life.id)).endDate;
      await set({ endDate: date(-2) });
      try {
        const uploaded = await upload(l, lifeProject.id, 'BNK1ACC.bms');
        assert.equal(uploaded.status, 403, uploaded.text.slice(0, 200));
        assert.equal((await usage(l)).plan.contractStatus, 'EXPIRED');
        await ok(`/projects/${lifeProject.id}`, l.token);
        return uploaded.json;
      } finally { await set({ endDate: end }); }
    });
    await test('TC16', 'Suspended contract blocks new work and lifting it restores service', async () => {
      await set({ status: 'SUSPENDED' });
      let uploaded;
      try {
        uploaded = await upload(l, lifeProject.id, 'BNK1ACC.bms');
        assert.equal(uploaded.status, 403, uploaded.text.slice(0, 200));
        assert.equal((await usage(l)).plan.contractStatus, 'SUSPENDED');
      } finally { await set({ status: 'ACTIVE' }); }
      const restored = await upload(l, lifeProject.id, 'BNK1ACC.bms');
      assert(restored.status < 300, restored.text.slice(0, 200));
      return uploaded.json;
    });
    await test('TC18', 'Amendment raises the quota everywhere and leaves the paid invoice alone', async () => {
      const paid = await invoiceOf(life.id);
      await ok(`/enterprise-contracts/${life.id}/amend`, admin.token, 'POST',
        { amendmentTitle: 'More screens', effectiveDate: date(0), changesSummary: '+5 screens', additionalScreensQuota: 5 });
      assert.equal((await contractDoc(life.id)).scope.screensQuota, 8);
      assert.equal((await org(l)).contractCapacity.screenCapacity, 8);
      const after = await db.collection('invoices').findOne({ _id: paid._id });
      assert.equal(after.amountVnd, paid.amountVnd);
      assert.equal(after.status, 'PAID');
    });
    await test('TC17', 'Renewal extends the contract and the workspace together', async () => {
      const before = await contractDoc(life.id);
      await ok(`/enterprise-contracts/${life.id}/renew`, admin.token, 'POST', { renewalMonths: 12 });
      const [contract, workspace] = [await contractDoc(life.id), await org(l)];
      assert(new Date(contract.endDate) > new Date(before.endDate));
      assert.equal(new Date(workspace.contractExpiresAt).toISOString().slice(0, 10), new Date(contract.endDate).toISOString().slice(0, 10));
      assert.equal(workspace.status, 'ACTIVE');
    });
    await test('TC19', 'Instalment contract activates on the first stage only once', async () => {
      const c = await customer('instalment');
      const id = await draft(c, 'SELF_SERVICE_CONVERSION', { billingTerms: {
        mode: 'INSTALLMENT', activationStages: [1], deliveryStages: [], graceDays: 2, reminderDays: [0],
        restrictedActions: ['SOURCE_UPLOAD', 'CONVERSION_START'],
        stages: [
          { name: 'Initial', trigger: 'SIGNED', days: 3, basisPoints: 5000 },
          { name: 'Final', trigger: 'FIXED_DATE', paymentDate: date(30), basisPoints: 5000 },
        ],
      } });
      await sign(c, id);
      assert.equal((await org(c)).status, 'TRIAL');
      const { stages } = await ok(`/enterprise-contracts/${id}/billing`, c.token);
      const tx = transfer(stages[0].reference, Number(stages[0].amountVnd));
      await Promise.all([webhook(tx), webhook(tx)]);
      await effective(c, id);
      assert.equal(await db.collection('contract_payment_transactions').countDocuments({ contractId: id }), 1);
      return 'TRIAL until stage 1 is paid, then ACTIVE; duplicate delivery recorded once';
    });

    // Quota
    await test('TC20', 'Reaching the quota is reported exactly and blocks no other service', async () => {
      const q = await customer('quota');
      const { id } = await activate(q, 'SELF_SERVICE_CONVERSION');
      const p = await project(q, 'quota');
      await seedCompleted(q, p.id, 8, 'BMS_DSPF_TO_REACT', Array.from({ length: 4 }, () => new ObjectId()));
      await seedCompleted(q, p.id, 2, 'COBOL_TO_JAVA');
      await db.collection('conversion_jobs').insertOne({
        organizationId: new ObjectId(q.orgId), projectId: new ObjectId(p.id), conversionType: 'BMS_DSPF_TO_REACT',
        screenId: new ObjectId(), status: 'FAILED', priority: 'NORMAL', createdBy: new ObjectId(q.userId),
        completedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      });
      const text = JSON.stringify(await usage(q));
      assert(/"used":4/.test(text) && /"used":2/.test(text), text.slice(0, 700));
      await ok(`/projects/${p.id}/conversions`, q.token);
      const ready = await readiness(q, p.id);
      assert(!/QUOTA|CONTRACT/.test(ready.text), ready.text.slice(0, 200));
      const row = await ok(`/admin/organization-usage/${q.orgId}`, admin.token);
      assert.equal(row.screenUsage, 4);
      assert.equal(row.screenCapacity, 3);
      assert.equal((await contractDoc(id)).scope.screensQuota, 3);
      return '11 jobs (4 screens converted twice, 2 programs, 1 failed) -> 4/3 screens and 2/2 programs in both customer and admin views';
    });
    await test('TC21', 'Concurrent requests for one screen cost one quota unit', async () => {
      const q = await customer('race');
      await activate(q, 'SELF_SERVICE_CONVERSION');
      const p = await project(q, 'race');
      assert((await upload(q, p.id, 'BNK1ACC.bms')).status < 300);
      const screen = await db.collection('screens').findOne({ projectId: new ObjectId(p.id) });
      const responses = await Promise.all(Array.from({ length: 8 }, () =>
        api(`/projects/${p.id}/conversions`, q.token, 'POST', { screenId: String(screen._id) })));
      await sleep(10_000);
      const jobs = await db.collection('conversion_jobs').countDocuments({ projectId: new ObjectId(p.id) });
      const text = JSON.stringify(await usage(q));
      assert(/"used":1\b/.test(text), text.slice(0, 500));
      return { statuses: responses.map((response) => response.status), jobs, unitsUsed: 1 };
    });

    // The crash itself needs a restart of the API; scripts outside this file wait for the recovery cron.
    await test('TC10a', 'State left by a crash between payment and activation', async () => {
      const c = await customer('recovery');
      const id = await draft(c, 'SELF_SERVICE_CONVERSION');
      await sign(c, id);
      const now = new Date();
      await db.collection('invoices').updateOne({ contractId: id }, { $set: { status: 'PAID', paidAt: now } });
      await db.collection('contracts').updateOne({ _id: new ObjectId(id) },
        { $set: { paymentStatus: 'Payment Verified', activationStatus: 'PENDING', updatedAt: now } });
      assert.equal((await org(c)).status, 'TRIAL');
      return { contractId: id, organizationId: c.orgId };
    });
    results.push({ id: 'accounts', status: 'INFO', detail: { platform: a.email, managed: m.email, admin: admin.email, staff: staff.email } });
  } finally {
    if (process.env.QA_RESULT_FILE) fs.writeFileSync(process.env.QA_RESULT_FILE, JSON.stringify({ run, origin, results }, null, 2));
    const failed = results.filter((row) => row.status === 'FAIL').length;
    console.log(`\n${results.filter((row) => row.status === 'PASS').length} PASS, ${failed} FAIL`);
    process.exitCode = failed ? 1 : 0;
    await client.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
