/* Opt-in HTTP regression: synthetic fixtures, real login/session/auth guards,
 * isolated Docker Mongo/Redis. Never run against an existing application DB. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const appRequire = require('node:module').createRequire(path.resolve('package.json'));
const { MongoClient, ObjectId } = appRequire('mongodb');
const bcrypt = appRequire('bcrypt');

const mongo = process.env.MONGODB_URI || '';
const origin = process.env.QA_API_ORIGIN || 'http://audit-api:3000/api/v1';
const output = process.env.QA_OUTPUT_DIR;
if (
  !/^mongodb:\/\/audit-mongo:27017\/alsm_fixes_20261130(?:_final|_rc)?\?/.test(mongo) ||
  origin !== 'http://audit-api:3000/api/v1' ||
  !output ||
  process.env.QA_SYNTHETIC_ONLY !== 'true'
) {
  throw new Error('Explicit synthetic-only isolation configuration is required.');
}
const results = [];
async function check(name, fn) {
  try {
    results.push({ name, status: 'PASS', detail: await fn() });
  } catch (error) {
    results.push({ name, status: 'FAIL', error: error.message });
  }
}
async function request(route, token, method = 'GET', body) {
  const r = await fetch(origin + route, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const bytes = Buffer.from(await r.arrayBuffer());
  let json;
  try {
    json = JSON.parse(bytes.toString());
  } catch {
    /* binary */
  }
  return {
    status: r.status,
    type: r.headers.get('content-type'),
    disposition: r.headers.get('content-disposition'),
    bytes,
    json,
  };
}
function status(r, expected) {
  assert.equal(
    r.status,
    expected,
    `HTTP ${r.status} expected ${expected}: ${r.json?.message || r.json?.code || ''}`,
  );
}
async function main() {
  const client = new MongoClient(mongo);
  await client.connect();
  const db = client.db();
  try {
    const marker = 'ALSM-FUNCTIONAL-FIXES-SYNTHETIC';
    if (await db.collection('users').countDocuments({ _qaRun: marker }))
      throw new Error(
        'Fixture DB already used. Select a new isolated DB, never clear existing data.',
      );
    const keys = [
      'owner',
      'other',
      'sameOrg',
      'staff',
      'finance',
      'admin',
      'orgA',
      'orgB',
      'view',
      'submit',
      'financePay',
      'adminPay',
      'mismatch',
      'legacy',
      'meeting',
    ];
    const ids = Object.fromEntries(keys.map((k) => [k, new ObjectId().toHexString()]));
    const oid = (k) => new ObjectId(ids[k]);
    const now = new Date(),
      password = 'Synthetic-Only-No-Provider-20261130!',
      hash = await bcrypt.hash(password, 4);
    for (const key of ['owner', 'other', 'sameOrg', 'staff', 'finance', 'admin']) {
      await db
        .collection('users')
        .insertOne({
          _id: oid(key),
          _qaRun: marker,
          email: `fix-${key.toLowerCase()}@example.invalid`,
          fullName: key === 'owner' ? 'Trần Giả Lập' : 'Người Dùng Giả Lập',
          passwordHash: hash,
          accountType: 'STANDARD',
          organizationId: oid(key === 'owner' || key === 'sameOrg' ? 'orgA' : 'orgB'),
          role: key === 'finance' ? 'QA_FINANCE' : key === 'staff' ? 'STAFF' : 'QA_CUSTOMER',
          isActive: true,
          isEmailVerified: true,
          isLocked: false,
          mustChangePassword: false,
          isPlatformAdmin: key === 'admin',
          mfa: { enabled: false, secret: null, setupFailureCount: 0, backupCodeHashes: [] },
          createdAt: now,
          updatedAt: now,
        });
    }
    await db
      .collection('roles')
      .insertOne({ id: 'QA_FINANCE', name: 'Synthetic Finance', isSystem: false });
    await db
      .collection('role_permissions')
      .insertOne({ roleId: 'QA_FINANCE', permissionKey: 'billing.payments.confirm' });
    for (const [org, members] of [
      ['orgA', ['owner', 'sameOrg']],
      ['orgB', ['other']],
    ])
      await db
        .collection('organizations')
        .insertOne({
          _id: oid(org),
          _qaRun: marker,
          name: org === 'orgA' ? 'CÔNG TY GIẢ LẬP KIỂM THỬ' : 'CÔNG TY GIẢ LẬP KHÁC',
          normalizedName: marker + org,
          type: 'SELF_SERVICE',
          members: members.map((k) => ({
            userId: oid(k),
            role: k === 'sameOrg' ? 'MEMBER' : 'OWNER',
          })),
          status: 'TRIAL',
          createdAt: now,
          updatedAt: now,
        });
    await db
      .collection('provider_company_profiles')
      .insertOne({
        _qaRun: marker,
        isActive: true,
        signatoryConfig: { autoCounterSignEnabled: false },
      });
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'fixtures/staging-contract.json'), 'utf8'),
    );
    for (const key of ['view', 'submit', 'financePay', 'adminPay', 'mismatch', 'legacy']) {
      await db
        .collection('contracts')
        .insertOne({
          ...fixture,
          _id: oid(key),
          _qaRun: marker,
          id: undefined,
          createRequestId: 'QA-' + ids[key],
          contractNumber: 'QA-' + key.toUpperCase() + '-20261130',
          customerUserId: ids.owner,
          createdByUserId: ids.admin,
          organizationId: ids.orgA,
          organizationName: 'CÔNG TY GIẢ LẬP KIỂM THỬ',
          customer: {
            ...fixture.customer,
            taxId: '9900000000',
            contactEmail: 'fix-owner@example.invalid',
          },
          status: 'SIGNED',
          lifecycleStatus: 'COMPLETED',
          totalValue: 110000,
          currency: 'VND',
          auditTrail: [],
          signingProcess: {
            customerSigningStatus: 'SIGNED',
            providerSigningStatus: 'SIGNED',
            customerSigner: {
              name: 'Trần Giả Lập',
              email: 'fix-owner@example.invalid',
              authenticatedUserId: ids.owner,
            },
          },
          createdAt: now,
          updatedAt: now,
        });
      await db
        .collection('invoices')
        .insertOne({
          _qaRun: marker,
          contractId: ids[key],
          contractNumber: 'QA-' + key.toUpperCase() + '-20261130',
          userId: oid('owner'),
          organizationId: oid('orgA'),
          invoiceNumber: 'QA-INV-' + key.toUpperCase(),
          planTier: 'ENTERPRISE',
          planName: 'Synthetic QA',
          amountVnd: key === 'mismatch' ? 121000 : 110000,
          amount: key === 'mismatch' ? 121000 : 110000,
          ...(key === 'legacy'
            ? {}
            : { subtotalVnd: 100000, vatRate: 10, taxAmountVnd: 10000, totalAmountVnd: 110000 }),
          currency: 'VND',
          status: 'PENDING',
          billingPeriodStart: now,
          billingPeriodEnd: new Date('2026-12-30'),
          paymentMethod: 'SYNTHETIC ONLY',
          createdAt: now,
          updatedAt: now,
        });
    }
    ids.sign = new ObjectId().toHexString();
    await db.collection('contracts').insertOne({ ...fixture, _id: oid('sign'), _qaRun: marker, id: undefined, createRequestId: 'QA-' + ids.sign, contractNumber: 'QA-SIGN-20261130', customerUserId: ids.owner, createdByUserId: ids.admin, organizationId: ids.orgA, organizationName: 'CÔNG TY GIẢ LẬP KIỂM THỬ', customer: { ...fixture.customer, taxId:'9900000000', contactEmail:'fix-owner@example.invalid' }, status:'SENT_TO_CUSTOMER', lifecycleStatus:'APPROVED', totalValue:110000, currency:'VND', auditTrail:[], signingProcess:{customerSigningStatus:'PENDING',providerSigningStatus:'PENDING'}, createdAt:now, updatedAt:now });
    const tokens = {};
    for (const key of ['owner', 'other', 'sameOrg', 'staff', 'finance', 'admin']) {
      const r = await request('/auth/login', null, 'POST', {
        email: `fix-${key.toLowerCase()}@example.invalid`,
        password,
      });
      assert([200, 201].includes(r.status), `Real login failed for ${key}: ${r.status}`);
      assert(r.json.accessToken);
      tokens[key] = r.json.accessToken;
    }
    const sensitive = ['bank_configs', 
      'contracts',
      'invoices',
      'payments',
      'organizations',
      'subscriptions',
      'organization_memberships',
      'user_roles',
    ];
    async function snapshot() {
      const s = {};
      for (const c of sensitive) s[c] = await db.collection(c).find({}).sort({ _id: 1 }).toArray();
      return JSON.stringify(s);
    }
    async function denied(name, route, actor, method, body, expected) {
      await check(name, async () => {
        const before = await snapshot();
        const r = await request(route, actor ? tokens[actor] : null, method, body);
        status(r, expected);
        assert.equal(await snapshot(), before, 'Denied request mutated financial/activation state');
        return { httpStatus: r.status, unchangedCollections: sensitive };
      });
    }
    const action = (key, suffix) => `/enterprise-contracts/${ids[key]}/${suffix}`;
    await check('real-auth-health-ready', async () => {
      const r = await request('/health/ready');
      status(r, 200);
      return r.json;
    });
    await denied(
      'anonymous-submit-401-no-effects',
      action('submit', 'submit-payment'),
      null,
      'POST',
      {},
      401,
    );
    await denied(
      'anonymous-confirm-401-no-effects',
      action('submit', 'confirm-payment'),
      null,
      'POST',
      {},
      401,
    );
    for (const actor of ['other', 'sameOrg', 'staff', 'admin'])
      await denied(
        `${actor}-wrong-owner-submit-403-no-effects`,
        action('submit', 'submit-payment'),
        actor,
        'POST',
        { transactionRef: 'SYNTHETIC' },
        403,
      );
    for (const actor of ['owner', 'other', 'staff'])
      await denied(
        `${actor}-nonfinance-confirm-403-no-effects`,
        action('financePay', 'confirm-payment'),
        actor,
        'POST',
        {},
        403,
      );
    await denied(
      'client-authority-spoof-rejected',
      action('submit', 'submit-payment'),
      'other',
      'POST',
      { userId: ids.owner, organizationId: ids.orgA, role: 'ADMIN', paymentStatus: 'PAID' },
      400,
    );
    await denied(
      'customer-force-activation-denied',
      action('submit', 'activate'),
      'owner',
      'POST',
      {},
      403,
    );
    await denied(
      'customer-retry-provisioning-denied',
      action('submit', 'retry-provisioning'),
      'owner',
      'POST',
      {},
      403,
    );
    await denied(
      'public-payment-simulator-removed',
      '/billing/payment/webhook/casso/test-simulate',
      'owner',
      'POST',
      { referenceCode: 'QA-INV-SUBMIT', amount: 110000 },
      404,
    );
    await denied(
      'test-description-does-not-bypass-webhook-auth',
      '/billing/payment/webhook/casso',
      null,
      'POST',
      { error: 0, data: [{ id: 0, amount: 110000, description: 'thu nghiem QA-INV-SUBMIT' }] },
      401,
    );
    await check('unconfirmed-bank-does-not-enable-QR', async () => {
      const inv = await db.collection('invoices').findOne({ contractId: ids.view });
      const r = await request(`/billing/invoices/${inv._id}`, tokens.owner);
      status(r, 200);
      assert.equal(r.json.paymentDetails.status, 'UNAVAILABLE');
      assert(!r.json.paymentDetails.qrDataUrl);
      assert.equal(await db.collection('bank_configs').countDocuments(), 0);
      return 'No default account was selected or written';
    });
    await denied('unconfirmed-bank-blocks-finance-confirmation', action('submit','confirm-payment'),'finance','POST',{},400);
    const bank = {
      bankId: '970422',
      bankName: 'SYNTHETIC BANK',
      accountNumber: '0000001234',
      accountName: 'SYNTHETIC BENEFICIARY',
    };
    await denied(
      'customer-cannot-configure-receiving-account',
      '/billing/payment/bank-config',
      'owner',
      'PUT',
      bank,
      403,
    );
    await check('admin-explicitly-confirms-synthetic-bank', async () => {
      const r = await request('/billing/payment/bank-config', tokens.admin, 'PUT', bank);
      status(r, 200);
      const saved = await db.collection('bank_configs').findOne({ isActive: true });
      assert.equal(saved.approvedBy, ids.admin);
      assert(saved.approvedAt);
      return { approvedByServer: true, bank: 'synthetic only' };
    });
    await check('legitimate-owner-submit', async () => {
      const r = await request(action('submit', 'submit-payment'), tokens.owner, 'POST', {
        transactionRef: 'SYNTHETIC-NO-TRANSFER',
        note: 'Local fixture only',
      });
      status(r, 201);
      const saved = await db.collection('contracts').findOne({ _id: oid('submit') });
      assert.equal(saved.paymentStatus, 'Payment Submitted');
      assert.notEqual(saved.activationStatus, 'COMPLETED');
      return r.status;
    });
    for (const [key, actor] of [
      ['financePay', 'finance'],
      ['adminPay', 'admin'],
    ])
      await check(`${actor}-authorized-confirmation`, async () => {
        const r = await request(action(key, 'confirm-payment'), tokens[actor], 'POST', {
          note: 'SYNTHETIC LOCAL CONFIRMATION, NO TRANSFER',
        });
        status(r, 201);
        const saved = await db.collection('contracts').findOne({ _id: oid(key) });
        const inv = await db.collection('invoices').findOne({ contractId: ids[key] });
        assert.equal(saved.activationStatus, 'COMPLETED');
        assert.equal(inv.status, 'PAID');
        assert.equal(inv.amountVnd, 110000);
        assert.equal(inv.totalAmountVnd, 110000);
        assert.equal(inv.verifiedBy, ids[actor]);
        return { httpStatus: r.status, amount: inv.amountVnd, activation: saved.activationStatus };
      });
    await denied(
      'inconsistent-history-confirmation-blocked-no-rewrite',
      action('mismatch', 'confirm-payment'),
      'finance',
      'POST',
      {},
      409,
    );
    const inv = await db.collection('invoices').findOne({ contractId: ids.view });
    const { EnterpriseContractService } = appRequire('./dist/modules/crm/application/enterprise-contract.service');
    const { InvoicePaymentService } = appRequire('./dist/modules/billing/application/invoice-payment.service');
    const internalService = new EnterpriseContractService({db}, undefined, undefined, undefined, undefined, new InvoicePaymentService({getActiveConfig:()=>db.collection('bank_configs').findOne({isActive:true})}));
    for (const amount of [100000,121000]) await check('internal-bank-amount-'+amount+'-rejected-without-effects',async()=>{
      const before=await snapshot();
      await assert.rejects(internalService.confirmBankTransfer(ids.submit,amount,'QA-SYNTHETIC-NO-TRANSFER'),error=>error.getStatus()===400);
      assert.equal(await snapshot(),before);return{received:amount,issued:110000,unchanged:true};
    });
    await check('invoice-JSON-and-QR-use-approved-total-and-bank', async () => {
      const r = await request(`/billing/invoices/${inv._id}`, tokens.owner);
      status(r, 200);
      assert.equal(r.json.subtotalVnd, 100000);
      assert.equal(r.json.taxAmountVnd, 10000);
      assert.equal(r.json.totalAmountVnd, 110000);
      assert.equal(r.json.paymentDetails.amountVnd, 110000);
      for (const [k, v] of Object.entries(bank)) assert.equal(r.json.paymentDetails[k], v);
      fs.writeFileSync(
        path.join(output, 'invoice-qr-data-url.txt'),
        r.json.paymentDetails.qrDataUrl,
      );
      fs.writeFileSync(path.join(output, 'invoice-detail.json'), JSON.stringify(r.json, null, 2));
      return {
        subtotal: 100000,
        tax: 10000,
        total: 110000,
        bankSource: 'admin-approved synthetic bank_configs',
      };
    });
    await check('contract-invoice-total-preserved', async () => {
      const r = await request(action('view', 'invoice'), tokens.owner);
      status(r, 200);
      assert.equal(r.json.totalAmountVnd, 110000);
      assert.equal(r.json.status, 'PENDING');
      assert.equal(r.json.paymentDetails.amountVnd, 110000);
      return r.status;
    });
    await check('legacy-invoice-read-does-not-invent-or-rewrite-VAT', async () => {
      const legacy = await db.collection('invoices').findOne({ contractId: ids.legacy });
      const before = JSON.stringify(legacy);
      const r = await request(`/billing/invoices/${legacy._id}`, tokens.owner);
      status(r, 200);
      assert.equal(r.json.totalAmountVnd, 110000);
      assert.equal(r.json.financialDataStatus, 'LEGACY_TOTAL_ONLY');
      assert.equal(r.json.taxAmountVnd, undefined);
      assert.equal(
        JSON.stringify(await db.collection('invoices').findOne({ _id: legacy._id })),
        before,
      );
      return r.status;
    });
    await db.collection('role_permissions').deleteOne({roleId:'QA_FINANCE',permissionKey:'billing.payments.confirm'});
    await denied('revoked-finance-permission-denied-with-existing-token',action('submit','confirm-payment'),'finance','POST',{},403);
    await db.collection('role_permissions').insertOne({roleId:'QA_FINANCE',permissionKey:'billing.payments.confirm'});
    const signature={signerRole:'CUSTOMER',signerName:'Trần Giả Lập',signerTitle:'Đại diện QA',signerEmail:'fix-owner@example.invalid',authMethod:'SYNTHETIC LOCAL ONLY'};
    await denied('anonymous-sign-401',action('sign','sign'),null,'POST',signature,401);
    await denied('wrong-owner-sign-403',action('sign','sign'),'other','POST',signature,403);
    await denied('customer-cannot-sign-as-provider',action('sign','sign'),'owner','POST',{...signature,signerRole:'ALSM_PROVIDER'},403);
    await check('synthetic-owner-and-provider-signing-preserves-invoice-total',async()=>{
      status(await request(action('sign','sign'),tokens.owner,'POST',signature),201);
      status(await request(action('sign','sign'),tokens.admin,'POST',{...signature,signerRole:'ALSM_PROVIDER',signerName:'Nguyễn Kiểm Thử',signerEmail:'fix-admin@example.invalid'}),201);
      const created=await db.collection('invoices').findOne({contractId:ids.sign}); assert(created);assert.equal(created.amountVnd,110000);assert.equal(created.subtotalVnd,100000);assert.equal(created.taxAmountVnd,10000);return{recordOnly:true,providerTransaction:false,total:created.amountVnd};
    });
    await denied('anonymous-contract-PDF', action('view', 'pdf'), null, 'GET', null, 401);
    await denied('wrong-owner-contract-PDF', action('view', 'pdf'), 'other', 'GET', null, 403);
    await denied(
      'wrong-owner-invoice-PDF',
      `/billing/invoices/${inv._id}/receipt.pdf`,
      'other',
      'GET',
      null,
      403,
    );
    for (const [name, route] of [
      ['contract', action('view', 'pdf?download=true')],
      ['invoice', `/billing/invoices/${inv._id}/receipt.pdf`],
    ])
      await check(`authenticated-${name}-PDF-valid-MIME`, async () => {
        const r = await request(route, tokens.owner);
        status(r, 200);
        assert.equal(r.type, 'application/pdf');
        assert.match(r.disposition, name === 'contract' ? /attachment/ : /inline|attachment/);
        assert.equal(r.bytes.subarray(0, 5).toString(), '%PDF-');
        assert.match(r.bytes.toString('latin1'), /%%EOF\s*$/);
        fs.writeFileSync(path.join(output, `api-${name}.pdf`), r.bytes);
        return { bytes: r.bytes.length, mime: r.type };
      });
    await check('meeting-conversion-route-and-DTO', async () => {
      await db
        .collection('meeting_requests')
        .insertOne({
          _id: oid('meeting'),
          _qaRun: marker,
          requestId: 'QA-MEETING-20261130',
          customer: {
            fullName: 'Trần Giả Lập',
            companyName: 'CÔNG TY GIẢ LẬP KIỂM THỬ',
            email: 'fix-owner@example.invalid',
          },
          topic: 'Synthetic consultation',
          status: 'NEW_REQUEST',
          requirements: { legacySystemType: 'IBM 3270 BMS', estimatedScreens: 1 },
          assignment: {},
          meetingHistory: [],
        });
      status(
        await request(
          `/meeting-requests/${ids.meeting}/convert-to-opportunity`,
          tokens.admin,
          'POST',
          { estimatedValue: 'invalid' },
        ),
        400,
      );
      const r = await request(
        `/meeting-requests/${ids.meeting}/convert-to-opportunity`,
        tokens.admin,
        'POST',
        { title: 'Synthetic Opportunity', estimatedValue: 110000, notes: 'Synthetic only' },
      );
      status(r, 201);
      assert(r.json.leadId);
      return { httpStatus: r.status, leadCreated: true };
    });
    await check('managed-contract-list-route', async () => {
      const r = await request('/enterprise-contracts?limit=100&page=1', tokens.admin);
      status(r, 200);
      assert(Array.isArray(r.json.items));
      assert(r.json.items.some((c) => c.contractNumber === 'QA-VIEW-20261130'));
      return { httpStatus: r.status, items: r.json.items.length };
    });
    fs.writeFileSync(path.join(output, 'fixture-ids.json'), JSON.stringify(ids, null, 2));
    const summary = {
      scope:
        'Isolated local Docker, synthetic users, real JWT login/session stack, no real provider',
      passed: results.filter((r) => r.status === 'PASS').length,
      failed: results.filter((r) => r.status === 'FAIL').length,
      results,
    };
    fs.writeFileSync(path.join(output, 'http-regression.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary));
    if (summary.failed) process.exitCode = 1;
  } finally {
    await client.close();
  }
}
main().catch((e) => {
  console.error('SYNTHETIC_HARNESS_ERROR: ' + e.message);
  process.exitCode = 2;
});
