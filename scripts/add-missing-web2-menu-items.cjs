/**
 * Adds the WEB_2 sidebar pages that used to be hardcoded in the staff portal to the Menu Builder
 * data, so that the Menu Builder is the only place that decides what the sidebar shows.
 *
 * Dry run (default):  node scripts/add-missing-web2-menu-items.cjs
 * Write changes:      node scripts/add-missing-web2-menu-items.cjs --apply
 *
 * Safe to repeat: existing items are left alone, and an item an admin has deleted is not re-added.
 */
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

const ITEMS = [
  { id: 'web2_contracts_esign', key: 'commercial.contracts', label: 'Contracts & E-Sign', icon: 'FileText', route: '/sales/contracts', parentId: 'web2_group_commercial', order: 2, permission: 'billing.quotes.manage' },
  { id: 'web2_tl_transfer_approvals', key: 'team_lead.transfer_approvals', label: 'Transfer Approvals', icon: 'ArrowRightLeft', route: '/team-lead/resource-transfers', parentId: 'web2_group_team_lead', order: 2.5, permission: 'teams.manage' },
  { id: 'web2_tl_offboarding_approvals', key: 'team_lead.offboarding_approvals', label: 'Offboarding Approvals', icon: 'UserMinus', route: '/team-lead/offboarding-approvals', parentId: 'web2_group_team_lead', order: 2.6, permission: 'users.offboard' },
  { id: 'web2_support_conversations', key: 'support.conversations', label: 'Customer Conversations', icon: 'MessagesSquare', route: '/crm/conversations', parentId: 'web2_group_support', order: 3, permission: 'conversations.view' },
  { id: 'web2_support_feedback', key: 'support.feedback', label: 'Feedback & Reviews', icon: 'Star', route: '/support/feedback', parentId: 'web2_group_support', order: 4, permission: 'feedback.view' },
];

// Stored without any permission, so every staff role would see it. The client used to mask this.
const PERMISSION_FIX = { menuItemId: 'web2_meeting_requests', permissionKey: 'billing.quotes.manage' };

async function main() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  const db = mongoose.connection.db;
  const menuItems = db.collection('menu_items');
  const itemPermissions = db.collection('menu_item_permissions');
  console.log(apply ? 'APPLYING changes' : 'DRY RUN - nothing is written');

  for (const { permission, ...item } of ITEMS) {
    if (await menuItems.findOne({ $or: [{ id: item.id }, { application: 'WEB_2', key: item.key }] })) {
      console.log(`skip  ${item.label}: already exists`);
      continue;
    }
    if (await db.collection('audit_logs').findOne({ action: 'MENU_ITEM_DELETED', resourceId: item.id })) {
      console.log(`skip  ${item.label}: deleted by an admin`);
      continue;
    }
    if (!(await menuItems.findOne({ id: item.parentId, application: 'WEB_2' }))) {
      console.log(`skip  ${item.label}: parent group ${item.parentId} does not exist`);
      continue;
    }
    if (!(await db.collection('permissions').findOne({ key: permission }))) {
      throw new Error(`Permission ${permission} does not exist`);
    }
    console.log(`add   ${item.label} -> ${item.route} [${permission}]`);
    if (!apply) continue;

    const now = new Date();
    // Permission first: an interrupted run must never leave an unrestricted item.
    await itemPermissions.updateOne(
      { menuItemId: item.id, permissionKey: permission },
      { $setOnInsert: { menuItemId: item.id, permissionKey: permission } },
      { upsert: true },
    );
    await menuItems.updateOne(
      { id: item.id },
      {
        $setOnInsert: {
          ...item,
          application: 'WEB_2',
          type: 'PAGE',
          visibility: true,
          status: 'ACTIVE',
          openInNewTab: false,
          hideParentLabel: false,
          contractTypeVisibility: 'ALL',
          requiredRoles: [],
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true },
    );
  }

  const target = await menuItems.findOne({ id: PERMISSION_FIX.menuItemId });
  const restricted = await itemPermissions.findOne({ menuItemId: PERMISSION_FIX.menuItemId });
  if (target && !restricted) {
    console.log(`limit ${target.label} to [${PERMISSION_FIX.permissionKey}]`);
    if (apply) {
      await itemPermissions.updateOne(PERMISSION_FIX, { $setOnInsert: PERMISSION_FIX }, { upsert: true });
    }
  }
}

main()
  .catch((error) => {
    console.error(String(error.message).replace(/\/\/[^@]*@/g, '//***@'));
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
