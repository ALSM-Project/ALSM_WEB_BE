const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createConnection, Types } = require('mongoose');
const { Test } = require('@nestjs/testing');
const supertest = require('supertest');
const { ContractBillingService } = require('../dist/modules/crm/application/contract-billing.service');
const { buildPaymentSchedule } = require('../dist/modules/crm/domain/contract-payment-schedule');
const { EnterpriseContractService } = require('../dist/modules/crm/application/enterprise-contract.service');
const { EnterpriseContractPdfService } = require('../dist/modules/crm/application/enterprise-contract-pdf.service');
const { PaymentService } = require('../dist/modules/billing/application/payment.service');
const { PaymentController } = require('../dist/modules/billing/presentation/payment.controller');
const { JwtAuthGuard } = require('../dist/shared/security/jwt-auth.guard');
const { PermissionsGuard } = require('../dist/shared/security/permissions.guard');

const uri = process.env.ALSM_PAYMENT_TEST_URI || '';
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/alsm_payment_[a-z0-9_]+\?/.test(uri)) {
  throw new Error('Supply the dedicated loopback replica-set fixture database.');
}
const oid = () => new Types.ObjectId();
const textId = id => String(id);
const day = 86_400_000;
const date = instant => new Date(instant).toISOString().slice(0, 10);
const now = Date.now();
const notifications = new Set();

async function test() {
  const connection = await createConnection(uri, { serverSelectionTimeoutMS: 6500 }).asPromise();
  const db = connection.db;
  const collection = name => db.collection(name);
  const admin = oid();
  const finance = oid();
  const customer = oid();
  const outsider = oid();
  const org = oid();
  const otherOrg = oid();
  const financePermissions = { getEffectivePermissions: async id => id === textId(finance) ? ['billing.payments.confirm'] : [] };
  const bank = '9900112233';
  const service = new ContractBillingService(connection, {
    details: async (amountVnd, currency, referenceCode) => ({ status: 'READY', amountVnd, currency, referenceCode }),
  }, financePermissions, {
    createForOrganizationMembers: async input => notifications.add(input.eventKey),
    createForEmails: async input => notifications.add(input.eventKey),
  });
  const ledger = collection('contract_payment_transactions');
  const contracts = collection('contracts');
  const invoices = collection('invoices');
  const testNumber = Math.floor(Math.random() * 10_000_000) + 100;
  try {
    assert((await db.admin().command({ hello: 1 })).setName, 'MongoDB transactions require a replica set');
    await collection('users').insertMany([
      { _id: admin, email: 'billing-admin@example.test', isPlatformAdmin: true },
      { _id: finance, email: 'billing-finance@example.test' },
      { _id: customer, email: 'billing-customer@example.test' },
      { _id: outsider, email: 'outsider@example.test', organizationId: otherOrg },
    ].map(user => ({ ...user, isActive: true, isEmailVerified: true })));
    await collection('organizations').insertMany([{ _id: org, members: [] }, { _id: otherOrg, members: [] }]);
    const trialOrg = oid();
    const leadId = oid();
    const unrelatedLead = oid();
    const crmTenant = oid();
    const enterpriseContracts = new EnterpriseContractService(connection, undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
    await collection('organizations').insertOne({
      _id: trialOrg, name: "Fixture Customer's Workspace", type: 'SELF_SERVICE',
      members: [{ userId: customer, role: 'OWNER' }, { userId: outsider, role: 'MEMBER' }],
    });
    await collection('users').updateOne({ _id: customer }, { $set: { organizationId: trialOrg } });
    await collection('leads').insertMany([
      { _id: leadId, organizationId: crmTenant, stage: 'QUALIFIED', contactEmail: 'billing-customer@example.test' },
      { _id: unrelatedLead, organizationId: crmTenant, stage: 'QUALIFIED', contactEmail: 'outsider@example.test' },
    ]);
    const staff = { userId: textId(admin), isPlatformAdmin: true };
    const customers = await enterpriseContracts.getSelectableCustomers(staff, { leadId: textId(leadId) });
    assert.equal(customers.recommendedOrganizationId, textId(trialOrg));
    assert(customers.organizations.some(organization => organization.id === textId(trialOrg)));
    assert.equal((await enterpriseContracts.getSelectableCustomers(staff, {
      leadId: textId(unrelatedLead),
    })).recommendedOrganizationId, undefined);
    await assert.rejects(enterpriseContracts.getSelectableCustomers(
      { userId: textId(outsider), roles: ['CUSTOMER'] }, { leadId: textId(leadId) },
    ), error => error.getStatus() === 403);
    const draft = {
      title: 'Synthetic trial upgrade', serviceMode: 'SELF_SERVICE_CONVERSION', contractType: 'SELF_SERVICE_SUBSCRIPTION',
      organizationId: customers.recommendedOrganizationId, leadId: textId(leadId), planTier: 'Enterprise Core Modernization',
      effectiveDate: date(now - day), endDate: date(now + 90 * day),
      customer: { companyName: 'Synthetic Billing Company', taxId: '0000000000', businessAddress: '10 Test Avenue',
        representativeName: 'Synthetic Customer', representativeTitle: 'Director', contactEmail: 'billing-customer@example.test' },
      scope: { screensQuota: 100 }, commercialTerms: { totalValue: 100, currency: 'VND', vatRate: 0 },
      billingTerms: { mode: 'ONE_TIME', stages: [{ name: 'Initial', trigger: 'SIGNED', amountVnd: 100 }] },
    };
    await assert.rejects(enterpriseContracts.createContract({ ...draft, organizationId: textId(crmTenant) }, textId(admin), staff),
      error => error.getResponse().code === 'CONTRACT_ORGANIZATION_NOT_FOUND');
    const created = await enterpriseContracts.createContract(draft, textId(admin), staff);
    assert.equal(textId((await contracts.findOne({ _id: new Types.ObjectId(created.id) })).organizationId), textId(trialOrg));
    const base = {
      effectiveDate: date(now - day), endDate: date(now + 90 * day), billingSignedAt: new Date(now - day),
      billingNextCheckAt: new Date(now), organizationId: org, status: 'SIGNED', lifecycleStatus: 'FULLY_SIGNED',
      activationStatus: 'ELIGIBLE', billingSignerUserId: textId(customer), organizationName: 'Billing local fixture',
      signingProcess: { customerSigner: { email: 'billing-customer@example.test' } },
    };
    let serial = 0;
    async function insert(mode, serviceMode, stages, extras = {}) {
      const _id = oid();
      const milestones = extras.billingMilestones ?? [];
      const billingTerms = buildPaymentSchedule({
        mode, stages, activationStages: [1], deliveryStages: mode === 'MILESTONE' ? [2] : [],
        graceDays: 2, reminderDays: [0], restrictedActions: ['SOURCE_UPLOAD', 'CONVERSION_START'],
      }, 100_000_000, 'VND', base.effectiveDate, base.endDate, milestones.length);
      const contract = { ...base, ...extras, _id, serviceMode, billingTerms, signedBillingTerms: billingTerms,
        currency: 'VND', totalValue: 100_000_000, contractNumber: 'PAY-FIXTURE-' + (++serial),
      };
      await contracts.insertOne(contract);
      return contract;
    }
    async function stages(contract) {
      return (await service.overview(textId(contract._id), textId(customer))).stages;
    }
    const initial = { name: 'Initial', trigger: 'SIGNED', days: 3, amountVnd: 40_000_000 };
    const installment = await insert('INSTALLMENT', 'SELF_SERVICE_CONVERSION', [
      initial, { name: 'Calendar', trigger: 'FIXED_DATE', paymentDate: date(now + 4 * day), amountVnd: 30_000_000 },
      { name: 'Final', trigger: 'RELATIVE_DATE', days: 12, amountVnd: 30_000_000 },
    ]);
    const contractId = textId(installment._id);
    const customerEmail = 'billing-customer@example.test';
    await contracts.updateOne({ _id: installment._id }, {
      $unset: { signedBillingTerms: '', billingSignedAt: '', billingSignerUserId: '' },
      $set: {
        status: 'WAITING_FOR_CUSTOMER_SIGN', lifecycleStatus: 'SENT_TO_CUSTOMER',
        signingProcess: { customerSigningStatus: 'PENDING', providerSigningStatus: 'PENDING' },
        customer: {
          companyName: 'Synthetic Billing Company', businessAddress: '10 Test Avenue, Local City', taxId: '0000000000',
          representativeName: 'Synthetic Customer', representativeTitle: 'Director', contactEmail: customerEmail,
        },
      },
    });
    await enterpriseContracts.signContract(contractId, {
      signerRole: 'ALSM_PROVIDER', signerName: 'Synthetic Provider', signerTitle: 'Director', signerEmail: 'billing-admin@example.test',
    }, '127.0.0.1', { userId: textId(admin), email: 'billing-admin@example.test', isPlatformAdmin: true });
    assert.equal(await invoices.countDocuments({ contractId }), 0);
    await enterpriseContracts.signContract(contractId, {
      signerRole: 'CUSTOMER', signerName: 'Synthetic Customer', signerTitle: 'Director', signerEmail: customerEmail,
    }, '127.0.0.1', { userId: textId(customer), email: customerEmail });
    const signed = await contracts.findOne({ _id: installment._id });
    assert.deepEqual(signed.signedBillingTerms, installment.billingTerms);
    assert.equal(signed.billingSignerUserId, textId(customer));
    assert.equal(await invoices.countDocuments({ contractId }), 1);
    const html = enterpriseContracts.renderContractHtml(signed, 'en');
    assert.match(html, /Payment Schedule/);
    assert.match(html, /40[.,]000[.,]000 VND/);
    const pdf = await new EnterpriseContractPdfService({ get: () => undefined }).renderContractPdf({
      contract: signed, kind: 'OFFICIAL_SIGNED', locale: 'en',
    });
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert(pdf.length > 1000, 'Signed contract fixture should render a complete PDF.');
    await assert.rejects(service.overview(contractId, textId(outsider)), error => error.getStatus() === 403);
    await assert.rejects(enterpriseContracts.updateContract(contractId, { billingTerms: {} }, textId(admin)),
      error => error.getStatus() === 400);
    await Promise.all([service.issueDue(installment), service.issueDue(installment), service.issueDue(installment)]);
    const [first, scheduled] = await stages(installment);
    assert(first.invoiceId && first.reference);
    assert(!scheduled.invoiceId);
    await assert.rejects(service.paymentRequest(contractId, first.invoiceId, textId(outsider)), error => error.getStatus() === 403);
    assert.equal(await invoices.countDocuments({ contractId }), 1);
    const bankTx = (id, amount, ref) => ({ id: testNumber + id, amount, description: ref, accountNumber: bank });
    const partial = bankTx(1, 10_000_000, first.reference);
    await Promise.all(Array.from({ length: 8 }, () => service.reconcile(partial, bank)));
    assert.equal((await stages(installment))[0].paidVnd, 10_000_000);
    assert.equal(await service.activateIfEligible(contractId), false);
    const request = await service.paymentRequest(contractId, first.invoiceId, textId(customer));
    assert.equal(request.remainingVnd, 30_000_000);
    assert.equal(request.payment.amountVnd, 30_000_000);
    await Promise.all([
      service.reconcile(bankTx(2, 20_000_000, first.reference), bank),
      service.reconcile(bankTx(3, 12_000_000, first.reference), bank),
    ]);
    assert.equal(await ledger.countDocuments({ contractId }), 3);
    assert.equal((await ledger.findOne({ contractId, status: 'OVERPAID' })).excessVnd, 2_000_000);
    const activation = await Promise.all([service.activateIfEligible(contractId), service.activateIfEligible(contractId)]);
    assert.equal(activation.filter(Boolean).length, 1);
    assert.equal(await collection('subscriptions').countDocuments({ contractId }), 1);
    let overview = await service.overview(contractId, textId(customer));
    assert.equal(overview.paymentStatus, 'PARTIALLY_PAID');
    assert.equal(overview.accessStatus, 'ACTIVE');
    assert.equal(overview.paidVnd, 40_000_000);
    await service.issueDue(installment, new Date(now + 5 * day));
    const second = (await stages(installment))[1];
    assert(second.invoiceId && second.reference !== first.reference);
    const project = oid();
    await collection('projects').insertOne({ _id: project, contractId, organizationId: org });
    assert.equal((await service.overview(contractId, textId(customer), new Date(now + 5 * day))).accessStatus, 'GRACE_PERIOD');
    assert.equal((await service.overview(contractId, textId(customer), new Date(now + 8 * day))).accessStatus, 'RESTRICTED');
    await service.reconcile(bankTx(4, 30_000_000, 'ALSMPFFFFFFFFFFFFFFFF'), bank);
    const unmatched = await ledger.findOne({ providerId: String(testNumber + 4) });
    assert.equal(unmatched.status, 'UNMATCHED');
    await assert.rejects(service.reconcileManually(textId(outsider), textId(unmatched._id), second.invoiceId, 'Synthetic fixture'), error => error.getStatus() === 403);
    await service.reconcileManually(textId(finance), textId(unmatched._id), second.invoiceId, 'Fixture statement confirmed');
    assert.equal((await service.overview(contractId, textId(customer), new Date(now + 8 * day))).accessStatus, 'ACTIVE');

    const proposedTerms = { ...installment.signedBillingTerms, stages: installment.signedBillingTerms.stages.map(stage =>
      stage.sequence === 3 ? { ...stage, days: 16 } : stage) };
    const amendment = await service.amend(contractId, textId(finance), { action: 'PROPOSE', reason: 'Move unissued final date', totalVnd: 100_000_000, terms: proposedTerms });
    await service.amend(contractId, textId(admin), { action: 'APPROVE', amendmentId: amendment.id });
    await service.amend(contractId, textId(customer), { action: 'ACCEPT', amendmentId: amendment.id, sha256: amendment.sha256, accepted: true });
    assert.equal((await contracts.findOne({ _id: installment._id })).signedBillingTerms.stages[2].days, 12);
    assert.equal((await stages(installment))[2].days, 16);
    await service.issueDue(installment, new Date(now + 17 * day));
    const final = (await stages(installment))[2];
    await service.reconcile(bankTx(5, 30_000_000, final.reference), bank);
    overview = await service.overview(contractId, textId(customer));
    assert.equal(overview.paymentStatus, 'FULLY_PAID');
    assert.equal((await contracts.findOne({ _id: installment._id })).status, 'ACTIVE');

    const milestone = await insert('MILESTONE', 'WE_CONVERT_FOR_YOU', [
      initial, { name: 'Final review', trigger: 'FINAL_ACCEPTANCE', days: 15, milestone: 1, amountVnd: 60_000_000 },
    ], { billingMilestones: [{ sequence: 1, status: 'PENDING', title: 'Deliverable acceptance' }] });
    await service.issueDue(milestone);
    const milestoneId = textId(milestone._id);
    assert.equal(await invoices.countDocuments({ contractId: milestoneId }), 1);
    await service.reconcile(bankTx(6, 40_000_000, (await stages(milestone))[0].reference), bank);
    assert(await service.activateIfEligible(milestoneId));
    const managed = await collection('projects').findOne({ contractId: milestoneId });
    assert(managed);
    assert.equal(await service.completeManagedContract(milestoneId), false);
    await assert.rejects(service.assertProjectAction(textId(managed._id), textId(org), 'DELIVERABLE_RELEASE'), error => error.getStatus() === 403);
    for (const action of ['START', 'SUBMIT', 'APPROVE', 'REQUEST_ACCEPTANCE']) {
      await service.updateMilestone(milestoneId, 1, textId(admin), { action, projectId: textId(managed._id), reason: 'Fixture review evidence' });
    }
    assert.equal(await invoices.countDocuments({ contractId: milestoneId }), 1);
    await assert.rejects(service.updateMilestone(milestoneId, 1, textId(outsider), { action: 'ACCEPT' }), error => error.getStatus() === 403);
    await service.updateMilestone(milestoneId, 1, textId(customer), { action: 'REQUEST_REVISION', reason: 'Revise the synthetic preview.' });
    assert.equal(await invoices.countDocuments({ contractId: milestoneId }), 1);
    for (const action of ['START', 'SUBMIT', 'APPROVE', 'REQUEST_ACCEPTANCE']) {
      await service.updateMilestone(milestoneId, 1, textId(admin), { action, projectId: textId(managed._id), reason: 'Updated fixture evidence' });
    }
    await service.updateMilestone(milestoneId, 1, textId(customer), { action: 'ACCEPT' });
    await service.updateMilestone(milestoneId, 1, textId(customer), { action: 'ACCEPT' });
    assert.equal(await invoices.countDocuments({ contractId: milestoneId }), 2);
    const [_, finalMilestone] = await stages(milestone);
    await service.reconcile(bankTx(7, 60_000_000, finalMilestone.reference), bank);
    await service.assertProjectAction(textId(managed._id), textId(org), 'DELIVERABLE_RELEASE');
    assert.equal(await service.completeManagedContract(milestoneId), false);
    await collection('export_bundles').insertOne({ projectId: managed._id, organizationId: org, storageReference: 'test-only.zip' });
    assert.equal((await Promise.all([service.completeManagedContract(milestoneId), service.completeManagedContract(milestoneId)])).filter(Boolean).length, 1);
    assert((await service.overview(milestoneId, textId(customer))).completedAt);
    assert.equal((await collection('organizations').findOne({ _id: org })).members.length, 1);

    const oneTime = await insert('ONE_TIME', 'SELF_SERVICE_CONVERSION', [{ ...initial, amountVnd: 100_000_000 }]);
    await service.issueDue(oneTime);
    const webhookToken = 'fixture-webhook-token';
    const payment = new PaymentService({}, {
      getActiveConfig: async () => ({
        approvedAt: new Date(), approvedBy: textId(admin), bankId: '970436',
        bankName: 'Vietcombank', accountNumber: bank, accountName: 'Synthetic fixture',
      }),
    }, {}, { get: key => key === 'CASSO_WEBHOOK_TOKEN' ? webhookToken : undefined }, {}, service);
    payment.recordWebhookLog = () => {};
    const httpModule = await Test.createTestingModule({
      controllers: [PaymentController],
      providers: [{ provide: PaymentService, useValue: payment }],
    })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: () => false })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => false })
      .compile();
    const app = httpModule.createNestApplication({ logger: false });
    try {
      app.setGlobalPrefix('api/v1');
      await app.init();
      const reference = (await stages(oneTime))[0].reference;
      const partial = bankTx(8, 40_000_000, reference);
      const full = bankTx(9, 60_000_000, reference);
      const webhook = tx => supertest(app.getHttpServer()).post('/api/v1/webhook/casso').send({ error: 0, data: [tx] });
      await webhook(partial).set('secure-token', 'wrong-test-token').expect(401);
      assert.equal(await ledger.countDocuments({ contractId: textId(oneTime._id) }), 0);
      await webhook({ ...partial, accountNumber: '8899000000' }).set('secure-token', webhookToken).expect(200);
      assert.equal(await ledger.countDocuments({ contractId: textId(oneTime._id) }), 0);
      await webhook(partial).set('secure-token', webhookToken).expect(200);
      await webhook(partial).set('secure-token', webhookToken).expect(200);
      assert.equal(await ledger.countDocuments({ contractId: textId(oneTime._id) }), 1);
      assert.equal(await service.activateIfEligible(textId(oneTime._id)), false);
      await webhook(full).set('Authorization', `Apikey ${webhookToken}`).expect(200);
      assert.equal((await service.overview(textId(oneTime._id), textId(customer))).paymentStatus, 'FULLY_PAID');
      assert.equal((await contracts.findOne({ _id: oneTime._id })).activationStatus, 'COMPLETED');
    } finally {
      await app.close();
    }

    const legacyCount = [oid(), oid(), oid()];
    for (const [index, _id] of legacyCount.entries()) {
      await contracts.insertOne({ _id, organizationId: org, totalValue: 100, currency: 'VND', status: 'SIGNED' });
      await invoices.insertOne({ contractId: textId(_id), organizationId: org, amountVnd: 100, status: ['PAID', 'ISSUED', 'PAYMENT_SUBMITTED'][index] });
    }
    const migrate = (...args) => {
      const child = spawnSync(process.execPath, ['scripts/contract-payment-migration.cjs', ...args], { encoding: 'utf8' });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    assert.equal(migrate().eligible, 3);
    assert.equal(migrate('--apply', '--indexes').linked, 3);
    assert.equal(migrate('--apply').linked, 0);
    assert.deepEqual((await invoices.find({ contractId: { $in: legacyCount.map(textId) } }).toArray()).map(row => row.status).sort(),
      ['ISSUED', 'PAID', 'PAYMENT_SUBMITTED']);
    const financeSummary = await service.receivables(textId(finance), { contractId });
    assert.equal(financeSummary.totals.collectedVnd, '100000000');
    assert.equal(financeSummary.totals.signedValueVnd, '100000000');
    assert.equal(financeSummary.totals.totalOutstandingVnd, '0');
    assert.equal(financeSummary.totals.fullyPaidContracts, '1');
    assert.equal(financeSummary.totals.collectionBasisPoints, '10000');
    assert.deepEqual(financeSummary.analytics.upcoming, []);
    assert.equal((await service.receivables(textId(finance), { contractId, serviceMode: 'SELF_SERVICE_CONVERSION' })).rows.length, 3);
    assert.equal((await service.receivables(textId(finance), { contractId, serviceMode: 'HYBRID' })).rows.length, 0);
    console.log(JSON.stringify({
      mongo: 'replica set', concurrentDuplicateDeliveries: 8, installments: 'PASS', signedTermsHtmlPdf: 'PASS',
      trialOrganizationResolutionAndDraftCreation: 'PASS',
      partialOverpaymentManualAllocation: 'PASS', activationIdempotency: 'PASS', graceAndRecovery: 'PASS',
      milestoneAcceptanceAndRelease: 'PASS', managedCompletion: 'PASS', versionedAmendment: 'PASS', oneTime: 'PASS',
      webhookHttpAuthenticationAndReplay: 'PASS', migrationFixtures: legacyCount.length,
      migrationRepeat: 'PASS', crossTenant: 'PASS', financeTotals: 'PASS',
    }, null, 2));
  } finally { await connection.close(); }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
