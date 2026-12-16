/*
 * Shows the shared conversion queue in the exact order BullMQ will serve it, with the
 * organization of every delivery. Read-only: it never changes Redis or MongoDB.
 *
 *   node scripts/show-conversion-queue.cjs          # print once
 *   node scripts/show-conversion-queue.cjs --watch  # refresh every 2 seconds
 */
const fs = require('fs');
const path = require('path');
const { Queue } = require('bullmq');
const { MongoClient, ObjectId } = require('mongodb');

function loadEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
    }
  }
}

const TIERS = [
  ['LOW', 1_000_000],
  ['NORMAL', 100_000],
  ['HIGH', 1],
];
function describePriority(value) {
  if (!value) return { tier: '-', rank: '-' };
  const [tier, base] = TIERS.find(([, start]) => value >= start);
  return { tier, rank: value - base };
}

async function main() {
  loadEnv();
  const queue = new Queue('conversion', {
    connection: {
      host: process.env.REDIS_HOST || 'localhost',
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD || undefined,
    },
  });
  const mongo = new MongoClient(process.env.MONGODB_URI);
  await mongo.connect();
  const db = mongo.db();
  const orgNames = new Map();

  async function organizationOf(job) {
    const deliveries = job.data.deliveries ?? [job.data];
    const id = deliveries[0]?.conversionJobId;
    if (!id || !ObjectId.isValid(id)) return '?';
    const record = await db
      .collection('conversion_jobs')
      .findOne({ _id: new ObjectId(id) }, { projection: { organizationId: 1 } });
    if (!record) return '?';
    const key = String(record.organizationId);
    if (!orgNames.has(key)) {
      const org = await db
        .collection('organizations')
        .findOne({ _id: record.organizationId }, { projection: { name: 1 } });
      orgNames.set(key, org?.name ?? key);
    }
    return orgNames.get(key);
  }

  async function print() {
    const active = await queue.getJobs(['active']);
    // getPrioritized returns jobs in serving order (priority, then arrival).
    const waiting = [...(await queue.getPrioritized()), ...(await queue.getWaiting())];
    const rows = [];
    for (const [state, jobs] of [
      ['RUNNING', active],
      ['WAITING', waiting],
    ]) {
      let position = 0;
      for (const job of jobs) {
        const { tier, rank } = describePriority(job.opts.priority);
        rows.push({
          state,
          next: state === 'WAITING' ? ++position : '',
          organization: await organizationOf(job),
          programs: (job.data.deliveries ?? [job.data]).length,
          tier,
          fairnessRank: rank,
          bullPriority: job.opts.priority ?? 0,
          delivery: job.id,
        });
      }
    }
    if (process.argv.includes('--watch')) console.clear();
    console.log(`Conversion queue at ${new Date().toLocaleTimeString()}`);
    if (rows.length) console.table(rows);
    else console.log('(queue is empty)');
  }

  if (process.argv.includes('--watch')) {
    await print();
    setInterval(() => print().catch((error) => console.error(error.message)), 2000);
  } else {
    await print();
    await queue.close();
    await mongo.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
