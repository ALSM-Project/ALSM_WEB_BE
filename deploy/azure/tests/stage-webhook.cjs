// Payment regression on the throwaway stack: no conversion, no Internet. Reuses the repository test's helpers.
const fs = require('node:fs');
const source = fs.readFileSync('/app/pkg2/test/t.cjs', 'utf8');
const start = source.indexOf("    const a = await customer('platform');"), end = source.indexOf('\n  } finally {', start);
const probe = `
    const ledger = 'contract_payment_transactions';
    const stage = (name, extra) => ({ name, trigger: 'SIGNED', days: 3, ...extra });
    const later = (name, extra) => ({ name, trigger: 'FIXED_DATE', paymentDate: date(30), ...extra });
    const two = { mode: 'INSTALLMENT', activationStages: [1], stages: [stage('A', { basisPoints: 5000 }), later('B', { basisPoints: 5000 })] };
    const open = async (key, terms) => { const c = await customer(key); const id = await draft(c, 'SELF_SERVICE_CONVERSION', terms ? { billingTerms: terms } : {}); await sign(c, id);
      const bill = terms ? await ok('/enterprise-contracts/' + id + '/billing', c.token) : null; return { c, id, bill }; };
    const read = async (x) => { const d = await contractDoc(x.id); const rows = await db.collection('invoices').find({ contractId: x.id }).sort({ stageSequence: 1 }).toArray();
      return { status: d.status, activation: d.activationStatus, ledger: await db.collection(ledger).countDocuments({ contractId: x.id }), invoices: rows.map((r) => [r.stageSequence, r.amountVnd, r.status]), subs: (await subscriptionsOf(x.id)).length, org: (await org(x.c)).status }; };
    const active = async (x) => { const s = await read(x); assert.equal(s.status, 'ACTIVE'); assert.equal(s.activation, 'COMPLETED'); assert.equal(s.org, 'ACTIVE'); assert.equal(s.subs, 1); return s; };
    await test('PAY1', 'Instalment: signing issues stage 1 with amount, sequence and version', async () => {
      const x = await open('p1', two); const s = await read(x); assert.deepEqual(s.invoices, [[1, 60500, 'ISSUED']]); assert.equal(s.status, 'SIGNED'); assert.equal(s.org, 'TRIAL');
      assert.deepEqual(x.bill.stages.map((r) => r.amountVnd), [60500, 60500]); assert.equal(x.bill.outstandingVnd, 121000); });
    await test('PAY2', 'Instalment: first ever transfer delivered twice at once is recorded once and activates', async () => {
      const x = await open('p2', two); const tx = transfer(x.bill.stages[0].reference, 60500); await Promise.all([webhook(tx), webhook(tx)]); const s = await active(x); assert.equal(s.ledger, 1); assert.deepEqual(s.invoices[0], [1, 60500, 'PAID']); return s; });
    await test('PAY3', 'Instalment: 6 concurrent and 3 later replays change nothing', async () => {
      const x = await open('p3', two); const tx = transfer(x.bill.stages[0].reference, 60500); await Promise.all(Array.from({ length: 6 }, () => webhook(tx))); const s = await active(x);
      const at = String((await contractDoc(x.id)).activatedAt); for (let i = 0; i < 3; i++) await webhook(tx); assert.deepEqual(await read(x), s); assert.equal(String((await contractDoc(x.id)).activatedAt), at); assert.equal(s.ledger, 1); });
    await test('PAY4', 'Instalment: two partial transfers, active only when stage 1 is full', async () => {
      const x = await open('p4', two), ref = x.bill.stages[0].reference; await webhook(transfer(ref, 20000)); let s = await read(x); assert.equal(s.status, 'SIGNED'); assert.equal(s.invoices[0][2], 'PARTIALLY_PAID');
      await webhook(transfer(ref, 40500)); s = await active(x); assert.equal(s.ledger, 2); });
    await test('PAY5', 'Instalment: overpaying stage 1 is recorded and does not pay stage 2', async () => {
      const x = await open('p5', two); await webhook(transfer(x.bill.stages[0].reference, 65500)); await active(x); const row = await db.collection(ledger).findOne({ contractId: x.id });
      assert.equal(row.status, 'OVERPAID'); assert.equal(row.excessVnd, 5000); const b = await ok('/enterprise-contracts/' + x.id + '/billing', x.c.token); assert.equal(b.paidVnd, 60500); assert.equal(b.outstandingVnd, 60500); });
    await test('PAY6', 'Instalment: both stages due at signing are paid separately to FULLY_PAID', async () => {
      const x = await open('p6', { ...two, stages: [stage('A', { amountVnd: 51000 }), stage('B', { amountVnd: 70000 })] }); await webhook(transfer(x.bill.stages[0].reference, 51000)); await active(x);
      await webhook(transfer(x.bill.stages[1].reference, 70000)); const b = await ok('/enterprise-contracts/' + x.id + '/billing', x.c.token); assert.equal(b.paymentStatus, 'FULLY_PAID'); assert.equal((await active(x)).ledger, 2); });
    await test('PAY7', 'One-time schedule (what the staff portal creates)', async () => {
      const x = await open('p7', { mode: 'ONE_TIME', stages: [stage('All', { basisPoints: 10000 })] }); await webhook(transfer(x.bill.stages[0].reference, 121000)); const s = await active(x); assert.deepEqual(s.invoices, [[1, 121000, 'PAID']]); });
    await test('PAY8', 'Legacy one-time contract without terms', async () => {
      const x = await open('p8'); const i = await invoiceOf(x.id); const tx = transfer(i.invoiceNumber, i.amountVnd); await webhook(tx); await webhook(tx); await active(x); assert.equal((await invoiceOf(x.id)).status, 'PAID'); });
    await test('PAY9', 'Unknown reference and wrong token do not touch a contract', async () => {
      const x = await open('p9', two); await webhook(transfer('ALSMP0000000000000000', 60500)); const r = await api('/webhook/casso', null, 'POST', { error: 0, data: [transfer(x.bill.stages[0].reference, 60500)] }, { 'secure-token': 'wrong' });
      assert.equal(r.status, 401); const s = await read(x); assert.equal(s.status, 'SIGNED'); assert.equal(s.ledger, 0); });
`;
fs.writeFileSync('/app/pkg2/test/p.cjs', source.slice(0, start) + probe + source.slice(end));
require('/app/pkg2/test/p.cjs');
