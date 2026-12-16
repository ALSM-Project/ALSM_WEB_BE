const mongoose = require('mongoose');
require('dotenv').config();

async function run() {
  await mongoose.connect(process.env.MONGODB_URI);
  const col = mongoose.connection.db.collection('menu_items');

  // 1. Root Dashboard
  await col.updateOne(
    { id: 'web3_dashboard' },
    { $set: { label: 'Partner Dashboard', route: '/portal/dashboard', visibility: true, status: 'ACTIVE', order: 1, contractTypeVisibility: 'ALL', capability: 'dashboard.view' } }
  );

  // 2. Organization
  await col.updateOne({ id: 'web3_group_organization' }, { $set: { label: 'ORGANIZATION', visibility: true, status: 'ACTIVE', order: 2, contractTypeVisibility: 'ALL', capability: 'organization.view' } });
  await col.updateOne({ id: 'web3_org_profile' }, { $set: { label: 'Organization Profile', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', route: '/settings/organization', order: 1, capability: 'organization.view' } });
  await col.updateOne({ id: 'web3_org_members' }, { $set: { label: 'Team Management', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'SELF_SERVICE', route: '/settings/team', order: 2, capability: 'organization.members.view' } });
  await col.updateOne({ id: 'web3_org_teams' }, { $set: { label: 'Internal Teams', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'SELF_SERVICE', route: '/organization/teams', order: 3, capability: 'organization.teams.view' } });
  await col.updateOne({ id: 'web3_org_projects' }, { $set: { label: 'Organization Projects', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'SELF_SERVICE', route: '/projects', order: 4, capability: 'project.view' } });
  await col.updateOne({ id: 'web3_org_roles' }, { $set: { label: 'Roles & Permissions', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'SELF_SERVICE', route: '/settings/roles', order: 5, capability: 'organization.roles.manage' } });
  await col.updateOne({ id: 'web3_org_analytics' }, { $set: { label: 'Organization Analytics', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'SELF_SERVICE', route: '/organization/analytics', order: 6, capability: 'organization.analytics.view' } });

  // 3. Managed Modernization Project Management (Contract Type 2)
  await col.updateOne({ id: 'web3_group_project_management' }, { $set: { label: 'PROJECT MANAGEMENT', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'WE_CONVERT_FOR_YOU', order: 3, capability: 'project.view' } });
  await col.updateOne({ id: 'web3_mng_projects' }, { $set: { label: 'Projects', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'WE_CONVERT_FOR_YOU', parentId: 'web3_group_project_management', order: 1, route: '/projects', capability: 'project.view' } });
  await col.updateOne({ id: 'web3_mng_files' }, { $set: { label: 'Project Files', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'WE_CONVERT_FOR_YOU', parentId: 'web3_group_project_management', order: 2, route: '/project-files', capability: 'project.files.view' } });
  await col.updateOne({ id: 'web3_mng_deliverables' }, { $set: { label: 'Conversion Deliverables', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'WE_CONVERT_FOR_YOU', parentId: 'web3_group_project_management', order: 3, route: '/deliverables', capability: 'deliverable.view' } });

  // 4. CONTRACT & BILLING (Shared across both Contract Types)
  await col.updateOne({ id: 'web3_group_contract_billing' }, { $set: { label: 'CONTRACT & BILLING', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', order: 4, capability: 'contract.view' } });
  await col.updateOne({ id: 'web3_billing_contracts' }, { $set: { label: 'Enterprise Contracts', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', parentId: 'web3_group_contract_billing', order: 1, route: '/billing/contracts', capability: 'contract.view' } });
  await col.updateOne({ id: 'web3_billing_invoices' }, { $set: { label: 'Invoices & Payments', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', parentId: 'web3_group_contract_billing', order: 2, route: '/billing/invoices', capability: 'invoice.view' } });
  await col.updateOne({ id: 'web3_billing_usage' }, { $set: { label: 'Service Usage & Quotas', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', parentId: 'web3_group_contract_billing', order: 3, route: '/billing/usage', capability: 'service_usage.view' } });

  // 5. COMMUNICATION (Shared across both Contract Types)
  await col.updateOne({ id: 'web3_group_communication' }, { $set: { label: 'COMMUNICATION', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', order: 5, capability: 'conversations.view' } });
  await col.updateOne({ id: 'web3_comm_conversations' }, { $set: { label: 'Conversations', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', parentId: 'web3_group_communication', order: 1, route: '/conversations', icon: 'MessagesSquare', capability: 'conversations.view' } });
  await col.updateOne({ id: 'web3_comm_meetings' }, { $set: { label: 'Meeting Requests', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', parentId: 'web3_group_communication', order: 2, route: '/meetings', icon: 'Calendar', capability: 'meeting.view' } });

  // 6. COLLABORATION
  await col.updateOne({ id: 'web3_group_collaboration' }, { $set: { label: 'COLLABORATION', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', order: 6, capability: 'meeting.view' } });
  await col.updateOne({ id: 'web3_meetings' }, { $set: { label: 'Meeting Scheduler', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', parentId: 'web3_group_collaboration', order: 1, route: '/meetings', capability: 'meeting.view' } });

  // 7. ACCOUNT
  await col.updateOne({ id: 'web3_group_account' }, { $set: { label: 'ACCOUNT', visibility: true, status: 'ACTIVE', contractTypeVisibility: 'ALL', order: 7, capability: 'account.manage' } });
  await col.updateOne({ id: 'web3_acc_profile' }, { $set: { label: 'Profile & Security', visibility: true, status: 'ACTIVE', parentId: 'web3_group_account', order: 1, route: '/account/profile', capability: 'account.manage' } });
  await col.updateOne({ id: 'web3_acc_company' }, { $set: { label: 'Company Legal Profile', visibility: true, status: 'ACTIVE', parentId: 'web3_group_account', order: 2, route: '/settings/organization', capability: 'organization.view' } });
  await col.updateOne({ id: 'web3_acc_preferences' }, { $set: { label: 'Preferences', visibility: true, status: 'ACTIVE', parentId: 'web3_group_account', order: 3, route: '/account/preferences', capability: 'account.manage' } });
  await col.updateOne({ id: 'web3_acc_password' }, { $set: { label: 'Change Password', visibility: true, status: 'ACTIVE', parentId: 'web3_group_account', order: 4, route: '/account/security/password', capability: 'account.security' } });
  await col.updateOne({ id: 'web3_acc_2fa' }, { $set: { label: 'Two-Factor Authentication', visibility: true, status: 'ACTIVE', parentId: 'web3_group_account', order: 5, route: '/account/security/2fa', capability: 'account.security' } });
  await col.updateOne({ id: 'web3_acc_sessions' }, { $set: { label: 'Active Sessions', visibility: true, status: 'ACTIVE', parentId: 'web3_group_account', order: 6, route: '/account/security/sessions', capability: 'account.security' } });

  // 8. Deactivate legacy/unused groups and items
  await col.updateMany(
    { id: { $in: [
      'web3_group_resources', 'web3_docs', 'web3_user_guide', 'web3_modernization_guide', 'web3_contact',
      'web3_group_service_contract', 'web3_billing_upgrade',
      'web3_mng_documents', 'web3_mng_activity', 'web3_comm_support'
    ] } },
    { $set: { visibility: false, status: 'INACTIVE' } }
  );

  console.log('MongoDB menu_items updated successfully to match MenuBuilder!');
  process.exit(0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
