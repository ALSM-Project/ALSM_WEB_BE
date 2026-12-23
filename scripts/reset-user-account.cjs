#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Remove ONE customer account and everything it owns so the email can register again as a new user.
 *
 *   node scripts/reset-user-account.cjs <email>              # dry-run (default): counts only
 *   node scripts/reset-user-account.cjs <email> --execute    # back up, then delete
 *   node scripts/reset-user-account.cjs <email> --execute --no-backup   # delete permanently, no rollback
 *   node scripts/reset-user-account.cjs --rollback <backup-dir>
 *
 * Safety: refuses production, refuses platform admins and users with a role in a shared organization,
 * keeps audit_logs, writes every deleted document to a JSON backup and MOVES (not deletes) stored files.
 */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { MongoClient, ObjectId } = require('mongodb');
const { EJSON } = require('bson');

const argv = process.argv.slice(2);
const EXECUTE = argv.includes('--execute');
const ROLLBACK = argv.includes('--rollback');
const NO_BACKUP = argv.includes('--no-backup');
const positional = argv.filter((a) => !a.startsWith('--'));
const BACKUP_ROOT = path.resolve(__dirname, '../../_db-backups');
const STORAGE_ROOT = path.resolve(__dirname, '..', process.env.STORAGE_ROOT || './storage');

const both = (ids) => ids.flatMap((i) => [i, String(i)]);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function main() {
  const uri = String(process.env.MONGODB_URI || '');
  if (!uri) throw new Error('MONGODB_URI missing');
  if (/prod|live/i.test(String(process.env.NODE_ENV) + String(process.env.APP_ENV))) throw new Error('Refusing: production environment');
  const client = new MongoClient(uri); await client.connect();
  const db = client.db();
  console.log('Database:', db.databaseName, '| mode:', ROLLBACK ? 'ROLLBACK' : EXECUTE ? 'EXECUTE' : 'DRY-RUN');

  if (ROLLBACK) {
    const dir = path.resolve(positional[0] || '');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    for (const name of Object.keys(manifest.collections)) {
      const docs = EJSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'), { relaxed: false });
      if (!docs.length) continue;
      const col = db.collection(name);
      for (let i = 0; i < docs.length; i += 500) {
        await col.bulkWrite(docs.slice(i, i + 500).map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } })));
      }
      console.log('restored', name, docs.length);
    }
    for (const m of manifest.movedFiles || []) {
      if (fs.existsSync(m.to) && !fs.existsSync(m.from)) { fs.mkdirSync(path.dirname(m.from), { recursive: true }); fs.renameSync(m.to, m.from); console.log('restored files', m.from); }
    }
    await client.close(); return;
  }

  const email = String(positional[0] || '').trim().toLowerCase();
  if (!email) throw new Error('email required');
  const emailRx = { $regex: `^${esc(email)}$`, $options: 'i' };
  const user = await db.collection('users').find({ email: emailRx }).toArray();
  if (user.length !== 1) throw new Error(`Expected exactly 1 user, found ${user.length}`);
  const uid = user[0]._id;
  if (user[0].isPlatformAdmin) throw new Error('Refusing: platform administrator');
  const roles = await db.collection('user_roles').countDocuments({ userId: { $in: both([uid]) } });
  if (roles > 0) throw new Error('Refusing: user has internal roles assigned');

  const orgs = await db.collection('organizations').find({ 'members.userId': { $in: both([uid]) } }).toArray();
  for (const o of orgs) {
    const others = (o.members || []).filter((m) => String(m.userId) !== String(uid));
    const otherMemberships = await db.collection('org_memberships').countDocuments({ organizationId: { $in: both([o._id]) }, userId: { $nin: both([uid]) } });
    if (others.length || otherMemberships) throw new Error(`Refusing: organization ${o.name} has other members`);
  }
  const orgIds = orgs.map((o) => o._id);
  const projs = await db.collection('projects').find({ $or: [{ createdBy: { $in: both([uid]) } }, { organizationId: { $in: both(orgIds) } }] }, { projection: { _id: 1, assignedTeamLeadId: 1, assignedStaffId: 1 } }).toArray();
  const pids = projs.map((p) => p._id);
  const assigned = projs.filter((p) => p.assignedTeamLeadId || p.assignedStaffId).length;
  if (assigned) console.log(`NOTE: ${assigned} project(s) have internal staff assigned; they will be removed with the project.`);

  const owned = (extra = []) => ({
    $or: [
      { projectId: { $in: both(pids) } }, { project: { $in: both(pids) } },
      { organizationId: { $in: both(orgIds) } }, { orgId: { $in: both(orgIds) } },
      ...['createdBy', 'uploadedBy', 'requestedBy', 'triggeredBy', 'userId'].map((k) => ({ [k]: { $in: both([uid]) } })),
      ...extra,
    ],
  });
  const convs = await db.collection('crm_conversations').find({ customerEmail: emailRx }, { projection: { _id: 1 } }).toArray();
  const plan = {
    ai_remediation_runs: owned(), aioutboundattempts: owned(), build_artifacts: owned(), conversion_jobs: owned(),
    data_migration_datasets: owned(), data_migration_jobs: owned(), data_migration_project_states: owned(), error_logs: owned(),
    screens: owned(), upload_sessions: owned(), validation_findings: owned(), validation_runs: owned(),
    export_bundles: owned(), deliverables: owned(), notifications: owned(), subscriptions: owned(),
    invoices: owned([{ customerEmail: emailRx }]), contracts: owned([{ 'customer.contactEmail': emailRx }, { 'signingProcess.customerSigner.email': emailRx }]),
    crm_conversation_messages: { $or: [{ conversationId: { $in: both(convs.map((c) => c._id)) } }, { senderUserId: { $in: both([uid]) } }, { senderEmail: emailRx }] },
    crm_conversations: { customerEmail: emailRx },
    leads: { $or: [{ contactEmail: emailRx }, { 'provisioning.adminEmail': emailRx }] },
    meeting_requests: { $or: [{ 'customer.email': emailRx }] },
    org_memberships: { $or: [{ userId: { $in: both([uid]) } }, { organizationId: { $in: both(orgIds) } }] },
    user_sessions: { userId: { $in: both([uid]) } }, usersessions: { userId: { $in: both([uid]) } },
    email_verifications: { email: emailRx }, password_resets: { userId: { $in: both([uid]) } },
    phone_verifications: { userId: { $in: both([uid]) } }, contract_signing_otps: { userId: { $in: both([uid]) } },
    user_preferences: { userId: { $in: both([uid]) } },
    projects: { _id: { $in: pids } }, organizations: { _id: { $in: orgIds } }, users: { _id: uid },
  };
  const existing = new Set((await db.listCollections().toArray()).map((c) => c.name));
  const counts = {};
  for (const [name, filter] of Object.entries(plan)) {
    if (!existing.has(name)) continue;
    counts[name] = await db.collection(name).countDocuments(filter);
  }
  console.log('User:', String(uid), '| organizations:', orgs.map((o) => o.name), '| projects:', pids.length);
  console.table(Object.fromEntries(Object.entries(counts).filter(([, n]) => n)));
  console.log('audit_logs kept untouched:', await db.collection('audit_logs').countDocuments({ actorUserId: { $in: both([uid]) } }));

  // stored files that belong to the removed organization / projects
  const fileDirs = [];
  const walk = (dir, depth) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (orgIds.some((o) => String(o) === e.name) || pids.some((p) => String(p) === e.name)) fileDirs.push(full);
      else walk(full, depth + 1);
    }
  };
  walk(STORAGE_ROOT, 0);
  console.log('storage folders to move:', fileDirs.length, fileDirs.map((d) => path.relative(STORAGE_ROOT, d)).slice(0, 8));

  if (!EXECUTE) { console.log('\nDry-run only. Re-run with --execute to apply.'); await client.close(); return; }

  if (NO_BACKUP) {
    const order0 = Object.keys(plan).filter((n) => n !== 'users').concat('users');
    for (const name of order0) {
      if (!counts[name]) continue;
      const res = await db.collection(name).deleteMany(plan[name]);
      console.log('deleted', name, res.deletedCount);
    }
    for (const from of fileDirs) fs.rmSync(from, { recursive: true, force: true });
    console.log('Files removed:', fileDirs.length, '(no backup, no rollback)');
    await client.close(); return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_ROOT, `user-reset-${email.replace(/[^a-z0-9]/gi, '_')}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { email, userId: String(uid), database: db.databaseName, createdAt: new Date().toISOString(), collections: {}, movedFiles: [] };
  for (const [name, filter] of Object.entries(plan)) {
    if (!counts[name]) continue;
    const docs = await db.collection(name).find(filter).toArray();
    fs.writeFileSync(path.join(dir, `${name}.json`), EJSON.stringify(docs, { relaxed: false }));
    manifest.collections[name] = docs.length;
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('Backup written to', dir);

  const order = Object.keys(plan).filter((n) => n !== 'users').concat('users');
  for (const name of order) {
    if (!counts[name]) continue;
    const res = await db.collection(name).deleteMany(plan[name]);
    console.log('deleted', name, res.deletedCount);
  }
  for (const from of fileDirs) {
    const to = path.join(dir, 'files', path.relative(STORAGE_ROOT, from));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    manifest.movedFiles.push({ from, to });
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('Files moved:', manifest.movedFiles.length);
  await client.close();
}
main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
