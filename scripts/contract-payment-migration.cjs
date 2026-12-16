const { MongoClient, ObjectId } = require('mongodb');

const args = new Set(process.argv.slice(2));
const uri = process.env.ALSM_PAYMENT_TEST_URI || '';
const local = /^mongodb:\/\/127\.0\.0\.1:\d+\/(alsm_payment_[a-z0-9_]+)(?:\?|$)/.exec(uri);
if (!local) {
  console.error('Set ALSM_PAYMENT_TEST_URI to a loopback fixture database named alsm_payment_*.');
  process.exit(2);
}

async function main() {
  const client = new MongoClient(uri);
  try {
    const db = client.db(local[1]);
    if (args.has('--indexes')) {
      await db.collection('contracts').createIndex({ billingNextCheckAt: 1 }, {
        name: 'contract_billing_due', partialFilterExpression: { billingNextCheckAt: { $exists: true } },
      });
      await db.collection('invoices').createIndex({ contractId: 1, stageSequence: 1 }, {
        name: 'invoice_contract_stage', unique: true, partialFilterExpression: { scheduleVersion: { $exists: true } },
      });
      await db.collection('invoices').createIndex({ referenceCode: 1 }, {
        name: 'invoice_stage_reference', unique: true, partialFilterExpression: { scheduleVersion: { $exists: true } },
      });
      await db.collection('invoices').createIndex({ organizationId: 1, status: 1, dueDate: 1 }, { name: 'invoice_scheduled_receivables' });
      await db.collection('contract_payment_transactions').createIndex({ contractId: 1, organizationId: 1, _id: -1 }, {
        name: 'contract_transaction_history',
      });
      await db.collection('contract_payment_transactions').createIndex({ status: 1, receivedAt: -1 }, {
        name: 'contract_transaction_exceptions',
      });
    }
    const contracts = db.collection('contracts');
    const invoices = db.collection('invoices');
    const report = { database: local[1], mode: args.has('--apply') ? 'apply' : 'dry-run',
      alreadyLinked: 0, eligible: 0, linked: 0, noInvoice: 0, manualReview: [] };
    for await (const contract of contracts.find({ billingTerms: { $exists: false } })) {
      if (contract.legacyBillingLink) { report.alreadyLinked++; continue; }
      const invoiceFilter = [
        { contractId: String(contract._id) }, { contractId: contract._id },
        ...(contract.contractNumber ? [{ contractNumber: contract.contractNumber }] : []),
      ];
      const matches = await invoices.find({ $or: invoiceFilter, scheduleVersion: { $exists: false } }).limit(2).toArray();
      if (matches.length === 0) { report.noInvoice++; continue; }
      const invoice = matches[0];
      const total = contract.commercialTerms?.totalValue ?? contract.totalValue;
      const amount = invoice.totalAmountVnd ?? invoice.amountVnd ?? invoice.amount;
      if (!(contract._id instanceof ObjectId) || matches.length !== 1 ||
          !Number.isSafeInteger(total) || total <= 0 || amount !== total ||
          (invoice.currency || 'VND') !== (contract.currency || 'VND') ||
          (invoice.organizationId && String(invoice.organizationId) !== String(contract.organizationId))) {
        report.manualReview.push({ contractId: String(contract._id), reason: 'Ambiguous invoice, amount, currency or organization' });
        continue;
      }
      report.eligible++;
      if (args.has('--apply')) {
        const result = await contracts.updateOne({ _id: contract._id, billingTerms: { $exists: false },
          legacyBillingLink: { $exists: false } }, { $set: { legacyBillingLink: {
          mode: 'ONE_TIME', sequence: 1, basisPoints: 10000, invoiceId: invoice._id, migrationVersion: 1,
        } } });
        report.linked += result.modifiedCount;
      }
    }
    console.log(JSON.stringify(report, null, 2));
  } finally { await client.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
