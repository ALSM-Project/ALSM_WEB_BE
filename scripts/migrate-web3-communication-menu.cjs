/**
 * Idempotent migration: Align WEB_3 COMMUNICATION menu group & items across both
 * Service Models (SELF_SERVICE / PLATFORM-BASED MODERNIZATION and WE_CONVERT_FOR_YOU / MANAGED MODERNIZATION SERVICES).
 *
 * Usage:
 *   node scripts/migrate-web3-communication-menu.cjs --dry-run
 *   node scripts/migrate-web3-communication-menu.cjs
 *   node scripts/migrate-web3-communication-menu.cjs --rollback
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_IDS = ['web3_group_communication', 'web3_comm_conversations', 'web3_comm_meetings'];

const DESIRED_UPDATES = [
  {
    id: 'web3_group_communication',
    filter: { id: 'web3_group_communication', application: 'WEB_3' },
    update: {
      $set: {
        label: 'COMMUNICATION',
        type: 'GROUP',
        icon: 'MessageSquare',
        route: null,
        parentId: null,
        order: 5,
        visibility: true,
        status: 'ACTIVE',
        contractTypeVisibility: 'ALL',
        capability: 'conversations.view',
      },
    },
  },
  {
    id: 'web3_comm_conversations',
    filter: { id: 'web3_comm_conversations', application: 'WEB_3' },
    update: {
      $set: {
        label: 'Conversations',
        type: 'PAGE',
        icon: 'MessagesSquare',
        route: '/conversations',
        parentId: 'web3_group_communication',
        order: 1,
        visibility: true,
        status: 'ACTIVE',
        contractTypeVisibility: 'ALL',
        capability: 'conversations.view',
      },
    },
  },
  {
    id: 'web3_comm_meetings',
    filter: { id: 'web3_comm_meetings', application: 'WEB_3' },
    update: {
      $set: {
        label: 'Meeting Requests',
        type: 'PAGE',
        icon: 'Calendar',
        route: '/meetings',
        parentId: 'web3_group_communication',
        order: 2,
        visibility: true,
        status: 'ACTIVE',
        contractTypeVisibility: 'ALL',
        capability: 'meeting.view',
      },
    },
  },
];

async function run() {
  const args = new Set(process.argv.slice(2));
  const isDryRun = args.has('--dry-run');
  const isRollback = args.has('--rollback');

  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is not defined in environment');
  }

  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const col = db.collection('menu_items');
  const permCol = db.collection('menu_item_permissions');

  console.log(`Connected to database: ${db.databaseName}`);

  if (isRollback) {
    console.log('[ROLLBACK] Restoring contractTypeVisibility=WE_CONVERT_FOR_YOU on web3_group_communication and web3_comm_conversations');
    if (!isDryRun) {
      await col.updateOne(
        { id: 'web3_group_communication', application: 'WEB_3' },
        { $set: { contractTypeVisibility: 'WE_CONVERT_FOR_YOU' } },
      );
      await col.updateOne(
        { id: 'web3_comm_conversations', application: 'WEB_3' },
        { $set: { contractTypeVisibility: 'WE_CONVERT_FOR_YOU' } },
      );
    }
    const afterRollback = await col.find({ id: { $in: TARGET_IDS }, application: 'WEB_3' }).toArray();
    console.log('[ROLLBACK] Current state:', JSON.stringify(afterRollback, null, 2));
    await mongoose.disconnect();
    return;
  }

  const beforeDocs = await col.find({ id: { $in: TARGET_IDS }, application: 'WEB_3' }).sort({ order: 1 }).toArray();
  console.log('=== BEFORE ===');
  for (const d of beforeDocs) {
    console.log(JSON.stringify({
      id: d.id,
      label: d.label,
      type: d.type,
      parentId: d.parentId,
      order: d.order,
      visibility: d.visibility,
      status: d.status,
      contractTypeVisibility: d.contractTypeVisibility,
      capability: d.capability,
      route: d.route,
    }));
  }

  if (isDryRun) {
    console.log('[DRY-RUN] No changes written to MongoDB.');
    await mongoose.disconnect();
    return;
  }

  let modifiedCount = 0;
  for (const op of DESIRED_UPDATES) {
    const res = await col.updateOne(op.filter, op.update);
    modifiedCount += res.modifiedCount;
    console.log(`[UPDATE] ${op.id}: matched=${res.matchedCount}, modified=${res.modifiedCount}`);
  }

  // Ensure required permission mappings exist idempotently
  await permCol.updateOne(
    { menuItemId: 'web3_comm_conversations', permissionKey: 'conversations.view' },
    { $setOnInsert: { menuItemId: 'web3_comm_conversations', permissionKey: 'conversations.view' } },
    { upsert: true },
  );
  await permCol.updateOne(
    { menuItemId: 'web3_comm_meetings', permissionKey: 'meetings.view' },
    { $setOnInsert: { menuItemId: 'web3_comm_meetings', permissionKey: 'meetings.view' } },
    { upsert: true },
  );

  const afterDocs = await col.find({ id: { $in: TARGET_IDS }, application: 'WEB_3' }).sort({ order: 1 }).toArray();
  console.log('=== AFTER ===');
  for (const d of afterDocs) {
    console.log(JSON.stringify({
      id: d.id,
      label: d.label,
      type: d.type,
      parentId: d.parentId,
      order: d.order,
      visibility: d.visibility,
      status: d.status,
      contractTypeVisibility: d.contractTypeVisibility,
      capability: d.capability,
      route: d.route,
    }));
  }

  console.log(`Migration finished. Total modifiedCount=${modifiedCount}`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
