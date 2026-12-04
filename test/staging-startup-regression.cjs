/* Run in the same isolated Docker runtime as staging-payment-regression.cjs. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const appRequire = require('node:module').createRequire(path.resolve('package.json'));
const { MongoClient } = appRequire('mongodb');
const { Queue } = appRequire('bullmq');
const mongo = process.env.MONGODB_URI || '';
const output = process.env.QA_OUTPUT_DIR;
const mode = process.argv[2] || 'cold';
if (!/^mongodb:\/\/audit-mongo:27017\/alsm_fixes_20261130(?:_final|_rc)?\?/.test(mongo) || !output || process.env.QA_SYNTHETIC_ONLY !== 'true') throw Error('Synthetic isolation configuration required');
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
(async () => {
  const client = new MongoClient(mongo); await client.connect(); const db = client.db();
  try {
    if (mode === 'before-warm') {
      // Deliberate synthetic admin grant: warm seed must preserve manual grants.
      await db.collection('role_permissions').updateOne(
        { roleId: 'STAFF', permissionKey: 'billing.payments.confirm' },
        { $setOnInsert: { roleId: 'STAFF', permissionKey: 'billing.payments.confirm' } },
        { upsert: true },
      );
    }
    const uniqueness = [['roles', '$id'], ['permissions', '$key'], ['role_permissions', { role: '$roleId', permission: '$permissionKey' }], ['plans', '$tier']];
    for (const [collection, key] of uniqueness) {
      const duplicates = await db.collection(collection).aggregate([{ $group: { _id: key, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }]).toArray();
      assert.equal(duplicates.length, 0, collection + ' contains duplicate seeds');
    }
    assert.equal(await db.collection('organizations').countDocuments({ type: 'INTERNAL' }), 1);
    const workers = [];
    for (const name of ['conversion', 'ai-validation']) {
      const q = new Queue(name, { connection: { host: 'audit-redis', port: 6379 } });
      try { const count = (await q.getWorkers()).length; assert.equal(count, 1, name + ' worker topology'); workers.push({ queue: name, workers: count }); } finally { await q.close(); }
    }
    const readiness = await fetch('http://audit-api:3000/api/v1/health/ready'); assert.equal(readiness.status, 200);
    const bank = await db.collection('bank_configs').find().sort({ _id: 1 }).toArray();
    const grants = await db.collection('role_permissions').find({}, { projection: { roleId: 1, permissionKey: 1, _id: 0 } }).sort({ roleId: 1, permissionKey: 1 }).toArray();
    const snapshot = { bankHash: hash(bank), grantsHash: hash(grants), roleCount: await db.collection('roles').countDocuments(), permissionCount: await db.collection('permissions').countDocuments(), internalOrganizations: 1, plans: await db.collection('plans').countDocuments(), workers };
    if (mode === 'cold') assert.equal(bank.length, 0, 'Startup must not invent a receiving bank');
    if (mode === 'warm') assert.deepEqual(snapshot, JSON.parse(fs.readFileSync(path.join(output, 'startup-before-warm.json'), 'utf8')).snapshot, 'Warm startup changed bank configuration or role grants');
    const result = { mode, status: 'PASS', snapshot };
    fs.writeFileSync(path.join(output, `startup-${mode}.json`), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  } finally { await client.close(); }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
