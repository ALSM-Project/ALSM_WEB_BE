#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * ALSM Enterprise Realistic Demo Dataset Seeder
 *
 * Updates/upserts realistic synthetic enterprise data in-place (preserving deterministic ObjectIds
 * for demoSeedBatch: 'alsm-enterprise-demo-v1'). Never modifies real user/production records.
 *
 * Usage:
 *   node scripts/seed-enterprise-demo.cjs             # Upsert / update demo dataset in-place
 *   node scripts/seed-enterprise-demo.cjs --dry-run   # Preview counts without writing
 *   node scripts/seed-enterprise-demo.cjs --backup    # Backup existing demo batch to backups/
 *   node scripts/seed-enterprise-demo.cjs --cleanup   # Remove ONLY documents created by this demo batch
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const bcrypt = require('bcrypt');
const { MongoClient, ObjectId } = require('mongodb');

const SEED_BATCH = 'alsm-enterprise-demo-v1';
const args = new Set(process.argv.slice(2));
const IS_DRY_RUN = args.has('--dry-run');
const IS_CLEANUP = args.has('--cleanup');
const IS_BACKUP = args.has('--backup');
const ALLOW_STAGING = args.has('--allow-staging');

function assertNonProductionEnvironment() {
  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
  const appEnv = String(process.env.APP_ENV || '').trim().toLowerCase();
  const mongoUri = String(process.env.MONGODB_URI || '').trim();

  if (!mongoUri) {
    console.error('ERROR: MONGODB_URI is not configured.');
    process.exit(1);
  }
  if (nodeEnv === 'production' || appEnv === 'production') {
    console.error(
      `REFUSED: Seed script cannot run when NODE_ENV=${nodeEnv || 'unset'} or APP_ENV=${appEnv || 'unset'} is production.`,
    );
    process.exit(1);
  }
  if (!ALLOW_STAGING && /\b(prod|production|live)\b/i.test(mongoUri)) {
    console.error('REFUSED: MONGODB_URI appears to target a production database. Aborting seed.');
    process.exit(1);
  }
}

function assertSafeDatabaseTarget(dbName, mongoUri) {
  const normalizedDb = String(dbName || '').trim().toLowerCase();
  const allowedLocalOrStaging = ['alsm', 'alsm_dev', 'alsm_local', 'alsm_staging', 'alsm_test', 'test'];
  const looksSafe =
    allowedLocalOrStaging.includes(normalizedDb) ||
    /(local|dev|staging|test|demo)/i.test(normalizedDb);

  if (!normalizedDb || /\b(prod|production|live)\b/i.test(normalizedDb) || (!looksSafe && !ALLOW_STAGING)) {
    console.error(
      `REFUSED: Database target "${dbName}" is not an approved local/staging database.`,
    );
    process.exit(1);
  }
  if (/\bprod\b/i.test(mongoUri) && !ALLOW_STAGING) {
    console.error('REFUSED: MongoDB URI target rejected by safety check.');
    process.exit(1);
  }
}

function seedObjectId(key) {
  const hex = crypto.createHash('sha256').update(`${SEED_BATCH}:${key}`).digest('hex').slice(0, 24);
  return new ObjectId(hex);
}

function daysAgo(days, hoursOffset = 0) {
  return new Date(Date.now() - days * 86_400_000 + hoursOffset * 3_600_000);
}

function daysAhead(days, hoursOffset = 0) {
  return new Date(Date.now() + days * 86_400_000 + hoursOffset * 3_600_000);
}

const INDUSTRIES = [
  'Banking & Financial Services',
  'Insurance',
  'Healthcare',
  'Manufacturing',
  'Logistics & Supply Chain',
  'Telecommunications',
  'Retail & Distribution',
  'Enterprise IT Services',
];

// 80 distinct realistic corporate names (10 per industry) — zero "Demo" suffixes or numbers
const ENTERPRISE_NAMES_BY_INDUSTRY = {
  'Banking & Financial Services': [
    'Meridian Financial Solutions',
    'Oakbridge Commercial Bank',
    'Clearwater Trust Bancorp',
    'Crestline Capital Holdings',
    'Sterling Merchant Banking',
    'Northstar Treasury Services',
    'Harborview Credit Union',
    'Sovereign Clearing Partners',
    'Beacon Settlement Group',
    'Canyon Reserve Financial',
  ],
  Insurance: [
    'Asterline Insurance Group',
    'Silvercrest Mutual Assurance',
    'Keystone Risk & Indemnity',
    'Vanguard Casualty Underwriters',
    'Summit Life & Annuity',
    'Ironbridge Reinsurance Corp',
    'Evergreen Health & Life',
    'Continental Protection Group',
    'Monarch Actuarial Holdings',
    'Solstice Marine Insurance',
  ],
  Healthcare: [
    'Silvercrest Healthcare Systems',
    'Cascade Clinical Networks',
    'Redwood Medical Partners',
    'Halcyon Care Solutions',
    'Oakridge Diagnostics Group',
    'Pacific Valley Health',
    'Atlas Hospital Systems',
    'Beacon Clinical Informatics',
    'Trident Health Administration',
    'Horizon Medical Clearinghouse',
  ],
  Manufacturing: [
    'Northvale Industrial Technologies',
    'Ironbridge Precision Works',
    'Vertex Heavy Manufacturing',
    'Cobalt Automation Systems',
    'Keystone Steel & Fabrication',
    'Summit Aerospace Components',
    'Redwood Robotics Engineering',
    'Centurion Materials Corp',
    'Frontier Turbine Works',
    'Atlas Packaging Industries',
  ],
  'Logistics & Supply Chain': [
    'Mekong Integrated Logistics',
    'Pacific Harbor Distribution',
    'Harborview Maritime Lines',
    'Stratos Global Freight',
    'Clearwater Supply Chain',
    'Horizon Cold Chain Express',
    'Vantage Intermodal Systems',
    'Kestrel Port Operations',
    'Continental Cargo Networks',
    'Albatross Fleet Services',
  ],
  Telecommunications: [
    'Stratos Carrier Networks',
    'Nexus Fiber Communications',
    'Vantage Broadband Group',
    'Meridian Telecom Systems',
    'Summit Wireless Infrastructure',
    'Trident Backbone Holdings',
    'Vector Packet Services',
    'Pacific Core Telecom',
    'Northstar Satellite Relay',
    'Cascade Metro Fiber',
  ],
  'Retail & Distribution': [
    'Evergreen Retail Holdings',
    'Pacific Harbor Merchandising',
    'Solstice Commerce Group',
    'Oakridge Consumer Supply',
    'Beacon Wholesale Partners',
    'Canyon Apparel Distribution',
    'Sterling Home & Living',
    'Cascade Grocery Networks',
    'Horizon Omnichannel Retail',
    'Summit Fulfillment Co',
  ],
  'Enterprise IT Services': [
    'Vertex Systems Integration',
    'Nexus Enterprise Cloud',
    'Cobalt Digital Platforms',
    'Vanguard Mainframe Advisory',
    'Aegis Core Modernization',
    'Vector Data Solutions',
    'Halcyon Managed Systems',
    'Kestrel Software Engineering',
    'Paramount Legacy Consulting',
    'Atlas Infrastructure Partners',
  ],
};

const PROJECTS_BY_INDUSTRY = {
  'Banking & Financial Services': [
    'Core Banking Account Modernization',
    'Customer Account Inquiry Migration',
    'ATM Transaction Processing',
    'Interbank Settlement System',
    'Commercial Loan Origination Core',
  ],
  Insurance: [
    'Policy Administration Modernization',
    'Claims Processing Migration',
    'Premium Calculation System',
    'Underwriting Rules Engine Upgrade',
    'Actuarial Reserve Reporting',
  ],
  Healthcare: [
    'Patient Scheduling & Billing Core',
    'Clinical Claims Interchange',
    'Laboratory Results Dispatch',
    'Hospital Pharmacy Inventory',
    'Member Eligibility Verification',
  ],
  Manufacturing: [
    'Inventory Control Migration',
    'Production Planning System',
    'Procurement Management Modernization',
    'Shop Floor Quality Tracking',
    'Bill of Materials Consolidation',
  ],
  'Logistics & Supply Chain': [
    'Warehouse Management Modernization',
    'Shipment Tracking Migration',
    'Freight Billing System',
    'Customs Manifest Processing',
    'Container Yard Dispatch Core',
  ],
  Telecommunications: [
    'Subscriber Billing & Provisioning',
    'Interconnect CDR Mediation',
    'SIM Activation Gateway',
    'Network Fault Ticketing Core',
    'Enterprise SIP Trunk Portal',
  ],
  'Retail & Distribution': [
    'Order Fulfillment & POS Migration',
    'Regional Warehouse Replenishment',
    'Loyalty Ledger Modernization',
    'Vendor EDI Settlement Suite',
    'Omnichannel Returns Processing',
  ],
  'Enterprise IT Services': [
    'Enterprise Batch Scheduler Migration',
    'General Ledger & Treasury Portal',
    'HR Payroll & Tax Consolidation',
    'Identity Directory Synchronization',
    'Mainframe Report Archive Viewer',
  ],
};

const CONTACT_NAMES = [
  'Nguyễn Minh Khánh', 'Trần Hoàng Nam', 'Lê Phương Anh', 'Phạm Đức Anh',
  'Võ Thảo Linh', 'Đặng Tuấn Kiệt', 'Bùi Ngọc Diệp', 'Hoàng Gia Huy',
  'Ngô Thanh Tùng', 'Đỗ Mai Phương', 'Vũ Quốc Bảo', 'Phan Khánh Linh',
  'Trương Minh Khôi', 'Lý Hải Đăng', 'Huỳnh Bảo Ngọc', 'Dương Trọng Nghĩa',
  'Daniel Mitchell', 'Olivia Bennett', 'Ethan Morgan', 'Hannah Carter',
  'Lucas Anderson', 'Sophia Reynolds', 'Nathan Brooks', 'Claire Donovan',
  'Marcus Holloway', 'Evelyn Foster', 'Julian Hayes', 'Victoria Grant',
  'Benjamin Cole', 'Natalie Turner', 'Samuel Wright', 'Grace Dawson',
];

const CITIES_AND_STREETS = [
  '42 Nguyễn Huệ, District 1, Ho Chi Minh City',
  '118 Trần Hưng Đạo, Hoàn Kiếm, Hanoi',
  '255 Lê Duẩn, Hải Châu, Da Nang',
  '84 Hai Bà Trưng, District 3, Ho Chi Minh City',
  '19 Lý Thường Kiệt, Hoàn Kiếm, Hanoi',
  '310 Võ Văn Tần, District 3, Ho Chi Minh City',
  '65 Bạch Đằng, Hải Châu, Da Nang',
  '150 Láng Hạ, Đống Đa, Hanoi',
  '210 Market Street, Suite 1400, San Francisco, CA',
  '88 Bishopsgate, Level 12, London',
  '12 Marina Boulevard, Tower 3, Singapore',
  '400 George Street, Sydney, NSW',
];

const TRANSFER_REASONS = [
  'Workload Balancing',
  'Employee Offboarding',
  'Project Reallocation',
  'Technical Expertise Matching',
  'Resource Availability',
  'Internal Team Restructuring',
];

const TRANSFER_JUSTIFICATIONS = [
  'Reallocating COBOL CICS batch modules to balance sprint capacity across the modernization pod.',
  'Transitioning primary ownership prior to scheduled staff offboarding and handover audit.',
  'Matching senior BMS/DSPF React engineer to resolve complex multi-map cursor navigation.',
  'Reassigning secondary conversion queue items while primary engineer supports UAT sign-off.',
  'Aligning project supervision with specialized Spring Boot transaction boundary expertise.',
  'Consolidating regional enterprise accounts under the updated conversion team structure.',
];

const MEETING_TOPICS = [
  'Legacy System Assessment',
  'COBOL Modernization Consultation',
  'Enterprise Migration Planning',
  'Technical Architecture Review',
  'Project Delivery Review',
  'Contract Scope Discussion',
  'Conversion Quality Assessment',
];

const TEMP_ROLE_JUSTIFICATIONS = [
  'Temporary project supervision during primary Team Lead annual leave.',
  'Staff coverage during leave for active COBOL migration sprint.',
  'Urgent technical review for production-readiness gate on batch jobs.',
  'Customer escalation support for high-priority BMS screen mapping.',
];

const SUPPORT_FEEDBACK_ITEMS = [
  {
    category: 'Conversion Quality',
    title: 'COPYBOOK dependency resolution on nested OCCURS clauses',
    message: 'The COBOL analyzer resolved 14 shared COPYBOOKs cleanly, and our team verified the generated Java DTO field offsets against VSAM layouts.',
  },
  {
    category: 'System Performance',
    title: 'Batch CICS program parsing throughput',
    message: 'Uploading 45 interrelated CICS programs completed within expected SLA; dependency graph accurately flagged missing BMS mapset headers.',
  },
  {
    category: 'Customer Support',
    title: 'Guidance on BMS DFHMDF attribute mapping to React components',
    message: 'Support engineers walked us through custom field mapping overrides for protected numeric fields and function-key handlers.',
  },
  {
    category: 'Conversion Quality',
    title: 'Java compilation parity on EXEC SQL cursor loops',
    message: 'Generated Spring Boot repository methods compiled cleanly after resolving two custom host-variable date formats.',
  },
  {
    category: 'User Interface',
    title: 'Side-by-side COBOL paragraph comparison workspace',
    message: 'Paragraph-to-method navigation makes it straightforward for our mainframe architects to sign off on business logic equivalence.',
  },
  {
    category: 'Overall Experience',
    title: 'Ready-to-Run export bundle and subscription quota clarity',
    message: 'Exported Maven project built on the first attempt and organization quota metrics matched our contracted screen allocation.',
  },
];

async function countTargetCollections(db, names) {
  const counts = {};
  for (const name of names) {
    counts[name] = await db.collection(name).countDocuments().catch(() => 0);
  }
  return counts;
}

async function backupDemoBatch(db, colNames) {
  const backupDir = path.resolve(__dirname, '../backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(backupDir, `demo-seed-backup-${stamp}.json`);
  const payload = { backedUpAt: new Date().toISOString(), seedBatch: SEED_BATCH, collections: {} };

  for (const colName of colNames) {
    const docs = await db.collection(colName).find({ demoSeedBatch: SEED_BATCH }).toArray();
    if (docs.length > 0) {
      payload.collections[colName] = docs;
    }
  }
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
  console.log(`Backup written to ${filePath}`);
  return filePath;
}

async function main() {
  assertNonProductionEnvironment();

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db();
  assertSafeDatabaseTarget(db.databaseName, process.env.MONGODB_URI);

  const targetCollections = [
    'organizations',
    'users',
    'org_memberships',
    'user_roles',
    'partners',
    'projects',
    'screens',
    'conversion_jobs',
    'resource_transfer_requests',
    'offboarding_requests',
    'teams',
    'team_job_assignments',
    'temporary_roles',
    'meeting_requests',
    'meetings',
    'leads',
    'quote_requests',
    'contracts',
    'subscriptions',
    'crm_conversations',
    'crm_conversation_messages',
    'support_feedbacks',
    'audit_logs',
  ];

  const beforeCounts = await countTargetCollections(db, targetCollections);
  console.log('Target database:', db.databaseName);
  console.log('Mode:', IS_CLEANUP ? 'CLEANUP' : IS_BACKUP ? 'BACKUP' : IS_DRY_RUN ? 'DRY-RUN' : 'IN-PLACE UPSERT');

  if (IS_BACKUP) {
    await backupDemoBatch(db, targetCollections);
    await client.close();
    return;
  }

  if (IS_CLEANUP) {
    let removedTotal = 0;
    for (const colName of targetCollections) {
      const res = await db.collection(colName).deleteMany({ demoSeedBatch: SEED_BATCH });
      if (res.deletedCount > 0) {
        console.log(`  - ${colName}: deleted ${res.deletedCount} synthetic docs`);
        removedTotal += res.deletedCount;
      }
    }
    const afterCounts = await countTargetCollections(db, targetCollections);
    console.log(`Cleanup complete. Total removed: ${removedTotal}`);
    console.log('After counts:', JSON.stringify(afterCounts, null, 2));
    await client.close();
    return;
  }

  const internalOrg = await db.collection('organizations').findOne({ type: 'INTERNAL' });
  const rolesList = await db.collection('roles').find({}).toArray();
  const engagementTypes = await db.collection('engagement_types').find({}).toArray();
  const plans = await db.collection('plans').find({}).toArray();

  if (!internalOrg) {
    console.error('ERROR: Internal organization (type: INTERNAL) not found in database.');
    await client.close();
    process.exit(1);
  }

  const roleByName = new Map(rolesList.map((r) => [String(r.name).toLowerCase(), r]));
  const findRoleId = (...names) => {
    for (const n of names) {
      const found = roleByName.get(n.toLowerCase());
      if (found) return found._id;
    }
    return rolesList[0]?._id;
  };

  const trialEng = engagementTypes.find((e) => /trial/i.test(e.name)) || engagementTypes[0];
  const pilotEng = engagementTypes.find((e) => /pilot/i.test(e.name)) || engagementTypes[0];
  const prodEng = engagementTypes.find((e) => /production/i.test(e.name)) || engagementTypes[engagementTypes.length - 1];

  const starterPlan = plans.find((p) => p.tier === 'STARTER') || plans[0];
  const proPlan = plans.find((p) => p.tier === 'PROFESSIONAL') || plans[1] || plans[0];
  const entPlan = plans.find((p) => p.tier === 'ENTERPRISE') || plans[plans.length - 1];

  const demoPasswordHash = await bcrypt.hash('ALSM_Enterprise_2026!', 10);
  const now = new Date();

  // ── 1. Internal Staff Accounts (12 realistic Vietnamese & international names) ──
  const internalStaffSpecs = [
    { key: 'staff-lead-1', email: 'khanh.nguyen@alsm-internal.example', fullName: 'Nguyễn Minh Khánh', role: 'TEAM_LEAD', roleName: 'Team Lead', isAdmin: false },
    { key: 'staff-lead-2', email: 'anh.le@alsm-internal.example', fullName: 'Lê Phương Anh', role: 'TEAM_LEAD', roleName: 'Team Lead', isAdmin: false },
    { key: 'staff-lead-3', email: 'daniel.mitchell@alsm-internal.example', fullName: 'Daniel Mitchell', role: 'TEAM_LEAD', roleName: 'Team Lead', isAdmin: false },
    { key: 'staff-sales-mgr', email: 'ha.tran@alsm-internal.example', fullName: 'Trần Thu Hà', role: 'SALES_MANAGER', roleName: 'Sales Manager', isAdmin: false },
    { key: 'staff-sales-1', email: 'ducanh.pham@alsm-internal.example', fullName: 'Phạm Đức Anh', role: 'INTERNAL_SALES', roleName: 'Internal Sales', isAdmin: false },
    { key: 'staff-sales-2', email: 'olivia.bennett@alsm-internal.example', fullName: 'Olivia Bennett', role: 'INTERNAL_SALES', roleName: 'Internal Sales', isAdmin: false },
    { key: 'staff-conv-1', email: 'kiet.dang@alsm-internal.example', fullName: 'Đặng Tuấn Kiệt', role: 'CONVERSION_STAFF', roleName: 'conversion staff', isAdmin: false },
    { key: 'staff-conv-2', email: 'diep.bui@alsm-internal.example', fullName: 'Bùi Ngọc Diệp', role: 'CONVERSION_STAFF', roleName: 'conversion staff', isAdmin: false },
    { key: 'staff-conv-3', email: 'ethan.morgan@alsm-internal.example', fullName: 'Ethan Morgan', role: 'CONVERSION_STAFF', roleName: 'conversion staff', isAdmin: false },
    { key: 'staff-conv-4', email: 'linh.vo@alsm-internal.example', fullName: 'Võ Thảo Linh', role: 'CONVERSION_STAFF', roleName: 'conversion staff', isAdmin: false },
    { key: 'staff-support-1', email: 'tung.ngo@alsm-internal.example', fullName: 'Ngô Thanh Tùng', role: 'INTERNAL_SUPPORT', roleName: 'Internal Support', isAdmin: false },
    { key: 'staff-admin-1', email: 'nam.tran@alsm-internal.example', fullName: 'Trần Hoàng Nam', role: 'PLATFORM_ADMIN', roleName: 'Platform Admin', isAdmin: true },
  ];

  const usersToUpsert = [];
  const membershipsToUpsert = [];
  const userRolesToUpsert = [];

  for (let i = 0; i < internalStaffSpecs.length; i++) {
    const spec = internalStaffSpecs[i];
    const userId = seedObjectId(`user:${spec.key}`);
    const roleId = findRoleId(spec.roleName);
    usersToUpsert.push({
      _id: userId,
      email: spec.email,
      passwordHash: demoPasswordHash,
      fullName: spec.fullName,
      role: spec.role,
      roles: [spec.role],
      isPlatformAdmin: spec.isAdmin,
      isActive: true,
      emailVerified: true,
      organizationId: internalOrg._id,
      accountType: 'STANDARD',
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(120 - i),
      updatedAt: now,
    });
    membershipsToUpsert.push({
      _id: seedObjectId(`membership:internal:${spec.key}`),
      userId,
      organizationId: internalOrg._id,
      role: spec.isAdmin ? 'ADMIN' : 'MEMBER',
      memberType: 'INTERNAL_EMPLOYEE',
      status: 'ACTIVE',
      employmentStatus: 'ACTIVE',
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(120 - i),
      updatedAt: now,
    });
    if (roleId) {
      userRolesToUpsert.push({
        _id: seedObjectId(`userrole:internal:${spec.key}`),
        userId,
        roleId,
        organizationId: internalOrg._id,
        assignedAt: daysAgo(120 - i),
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
      });
    }
  }

  // ── 2. 80 Distinct Enterprise, Partner & Trial Organizations ────────────────
  const orgsToUpsert = [];
  const partnersToUpsert = [];
  const subscriptionsToUpsert = [];
  const orgSpecs = [];

  const partnerStaffPool = [
    { name: 'Đặng Tuấn Kiệt', id: seedObjectId('user:staff-conv-1') },
    { name: 'Bùi Ngọc Diệp', id: seedObjectId('user:staff-conv-2') },
    { name: 'Ethan Morgan', id: seedObjectId('user:staff-conv-3') },
    { name: 'Võ Thảo Linh', id: seedObjectId('user:staff-conv-4') },
  ];
  const partnerEngagementTiers = [
    'Enterprise Production',
    'Enterprise Pilot',
    'Dedicated Modernization',
    'Managed Migration SLA',
  ];

  // Build 80 unique (industry, orgName) pairs deterministically
  const flatCompanyCatalog = [];
  for (let round = 0; round < 10; round++) {
    for (const industry of INDUSTRIES) {
      flatCompanyCatalog.push({
        industry,
        orgName: ENTERPRISE_NAMES_BY_INDUSTRY[industry][round],
      });
    }
  }

  for (let i = 0; i < 80; i++) {
    const { industry, orgName } = flatCompanyCatalog[i];
    const group = i < 40 ? 'ENTERPRISE' : i < 70 ? 'PARTNER' : 'TRIAL';
    const domainSlug = orgName.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const domain = `${domainSlug.slice(0, 28)}.example`;
    const orgId = seedObjectId(`org:${i}`);
    const ownerUserId = seedObjectId(`user:org-owner:${i}`);
    const ownerName = CONTACT_NAMES[i % CONTACT_NAMES.length];
    const emailLocal = ownerName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .reverse()
      .join('.');
    const ownerEmail = `${emailLocal}@${domain}`;

    let orgStatus = 'ACTIVE';
    let subStatus = 'ACTIVE';
    if (group === 'TRIAL') {
      orgStatus = 'TRIAL';
      subStatus = i % 2 === 0 ? 'TRIAL' : 'PENDING_PAYMENT';
    } else if (i % 13 === 0) {
      orgStatus = 'SUSPENDED';
      subStatus = 'SUSPENDED';
    } else if (i % 17 === 0) {
      orgStatus = 'ACTIVE';
      subStatus = 'EXPIRED';
    }

    const serviceMode = group === 'PARTNER' ? 'ALSM_MANAGED' : 'CUSTOMER_SELF_SERVICE';
    const engType = group === 'TRIAL' ? trialEng : i % 3 === 0 ? pilotEng : prodEng;
    const plan = group === 'TRIAL' ? starterPlan : group === 'PARTNER' ? entPlan : i % 2 === 0 ? entPlan : proPlan;

    const screenQuota = group === 'TRIAL' ? 20 : group === 'PARTNER' ? 200 + (i % 5) * 50 : 80 + (i % 4) * 30;
    const programQuota = group === 'TRIAL' ? 10 : group === 'PARTNER' ? 100 + (i % 4) * 25 : 40 + (i % 4) * 15;
    const storageQuotaGb = group === 'TRIAL' ? 5 : group === 'PARTNER' ? 80 + (i % 3) * 20 : 40 + (i % 3) * 10;
    const address = CITIES_AND_STREETS[i % CITIES_AND_STREETS.length];
    const contactPhone = `+8490${String(1450000 + i * 137).padStart(7, '0')}`;
    const taxId = `010${String(8123400 + i * 19).padStart(7, '0')}`;

    usersToUpsert.push({
      _id: ownerUserId,
      email: ownerEmail,
      passwordHash: demoPasswordHash,
      fullName: ownerName,
      role: group === 'PARTNER' ? 'PARTNER_USER' : 'CUSTOMER',
      roles: [group === 'PARTNER' ? 'PARTNER_USER' : 'CUSTOMER'],
      isPlatformAdmin: false,
      isActive: orgStatus !== 'SUSPENDED',
      emailVerified: true,
      organizationId: orgId,
      accountType: 'STANDARD',
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(90 - (i % 60)),
      updatedAt: now,
    });

    membershipsToUpsert.push({
      _id: seedObjectId(`membership:org:${i}`),
      userId: ownerUserId,
      organizationId: orgId,
      role: 'OWNER',
      memberType: group === 'PARTNER' ? 'PARTNER_EMPLOYEE' : 'CUSTOMER_MEMBER',
      status: orgStatus === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE',
      employmentStatus: 'ACTIVE',
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(90 - (i % 60)),
      updatedAt: now,
    });

    const orgRoleId = findRoleId(group === 'PARTNER' ? 'Partner User' : 'Organization Owner');
    if (orgRoleId) {
      userRolesToUpsert.push({
        _id: seedObjectId(`userrole:org:${i}`),
        userId: ownerUserId,
        roleId: orgRoleId,
        organizationId: orgId,
        assignedAt: daysAgo(90 - (i % 60)),
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
      });
    }

    orgsToUpsert.push({
      _id: orgId,
      name: orgName,
      normalizedName: orgName.trim().toLowerCase(),
      type: group === 'PARTNER' ? 'PARTNER' : group === 'TRIAL' ? 'SELF_SERVICE' : 'ENTERPRISE',
      status: orgStatus,
      serviceMode,
      engagementTypeId: engType?._id,
      engagementType: engType?.name || 'Enterprise Production',
      industry,
      domain,
      isTrial: group === 'TRIAL',
      planTier: plan?.tier || 'ENTERPRISE',
      members: [
        {
          userId: ownerUserId,
          role: 'OWNER',
          joinedAt: daysAgo(90 - (i % 60)),
        },
      ],
      contractCapacity: {
        screenCapacity: screenQuota,
        programCapacity: programQuota,
        storageCapacityGb: storageQuotaGb,
        userSeats: group === 'TRIAL' ? 5 : 25,
      },
      contractExpiresAt: subStatus === 'EXPIRED' ? daysAgo(10) : daysAhead(240),
      legalProfile: {
        taxId,
        legalCompanyName: orgName,
        registeredAddress: address,
        businessRegistrationNumber: taxId,
        legalRepresentative: ownerName,
        representativeTitle: i % 2 === 0 ? 'Chief Information Officer' : 'VP of Core Engineering',
        contactEmail: ownerEmail,
        contactPhone,
        companyStatus: orgStatus === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE',
        dataSource: 'MANUAL_ENTRY',
        verificationStatus: i % 3 === 0 ? 'TAX_VERIFIED' : 'UNVERIFIED',
      },
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(90 - (i % 60)),
      updatedAt: now,
    });

    orgSpecs.push({
      index: i,
      orgId,
      orgName,
      industry,
      domain,
      group,
      orgStatus,
      subStatus,
      serviceMode,
      ownerUserId,
      ownerEmail,
      ownerName,
      address,
      contactPhone,
      taxId,
      screenQuota,
      programQuota,
      storageQuotaGb,
    });

    if (group === 'PARTNER') {
      const assignedStaff = partnerStaffPool[i % partnerStaffPool.length];
      const hasAssignedStaff = i % 6 !== 0; // Realistic mix: ~83% assigned, ~17% awaiting assignment
      partnersToUpsert.push({
        _id: seedObjectId(`partner:${i}`),
        name: orgName,
        companyName: orgName,
        contactName: ownerName,
        contactEmail: ownerEmail,
        contactPhone,
        primaryDomain: domain,
        domain,
        industry,
        engagementType: partnerEngagementTiers[i % partnerEngagementTiers.length],
        ...(hasAssignedStaff ? { assignedStaffName: assignedStaff.name } : {}),
        status: orgStatus === 'SUSPENDED' ? 'INACTIVE' : 'ACTIVE',
        organizationId: orgId,
        completedExportCount: 0,
        latestActivity: `${industry} legacy migration program`,
        createdBy: seedObjectId('user:staff-admin-1'),
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(85 - (i % 50)),
        updatedAt: now,
      });
    }

    if (i < 45) {
      subscriptionsToUpsert.push({
        _id: seedObjectId(`subscription:${i}`),
        userId: ownerUserId,
        organizationId: orgId,
        planId: plan?._id,
        planTier: plan?.tier || 'ENTERPRISE',
        billingCycle: i % 2 === 0 ? 'ANNUAL' : 'MONTHLY',
        status: subStatus,
        currentPeriodStart: daysAgo(30),
        currentPeriodEnd: subStatus === 'EXPIRED' ? daysAgo(5) : daysAhead(335),
        quotaLimits: {
          maxScreens: screenQuota,
          maxPrograms: programQuota,
          maxStorageGb: storageQuotaGb,
        },
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(60),
        updatedAt: now,
      });
    }
  }

  // ── 3. Teams (6 teams: 2 SALES, 4 CONVERSION) ───────────────────────────────
  const lead1 = seedObjectId('user:staff-lead-1');
  const lead2 = seedObjectId('user:staff-lead-2');
  const lead3 = seedObjectId('user:staff-lead-3');
  const salesMgr = seedObjectId('user:staff-sales-mgr');
  const sales1 = seedObjectId('user:staff-sales-1');
  const sales2 = seedObjectId('user:staff-sales-2');
  const conv1 = seedObjectId('user:staff-conv-1');
  const conv2 = seedObjectId('user:staff-conv-2');
  const conv3 = seedObjectId('user:staff-conv-3');
  const conv4 = seedObjectId('user:staff-conv-4');
  const support1 = seedObjectId('user:staff-support-1');
  const demoAdmin = seedObjectId('user:staff-admin-1');

  const teamSpecs = [
    { key: 'ent-sales', name: 'Enterprise Sales Team', kind: 'SALES', managerIds: [salesMgr, demoAdmin], memberIds: [salesMgr, sales1] },
    { key: 'partner-sales', name: 'Partner Sales Team', kind: 'SALES', managerIds: [salesMgr, demoAdmin], memberIds: [salesMgr, sales2] },
    { key: 'cobol-mod', name: 'COBOL Modernization Team', kind: 'CONVERSION', managerIds: [lead1, demoAdmin], memberIds: [lead1, conv1, conv2] },
    { key: 'bms-mod', name: 'BMS/DSPF Modernization Team', kind: 'CONVERSION', managerIds: [lead2, demoAdmin], memberIds: [lead2, conv3, conv4] },
    { key: 'tech-val', name: 'Technical Validation Team', kind: 'CONVERSION', managerIds: [lead3, demoAdmin], memberIds: [lead3, conv1, conv3] },
    { key: 'cust-support', name: 'Customer Support Team', kind: 'CONVERSION', managerIds: [lead3, demoAdmin], memberIds: [lead3, support1, conv2] },
  ];

  const teamsToUpsert = teamSpecs.map((t, idx) => ({
    _id: seedObjectId(`team:${t.key}`),
    organizationId: internalOrg._id,
    name: t.name,
    kind: t.kind,
    managerIds: t.managerIds.map(String),
    memberIds: t.memberIds.map(String),
    revision: 1,
    isSyntheticDemo: true,
    demoSeedBatch: SEED_BATCH,
    createdAt: daysAgo(90 - idx),
    updatedAt: now,
  }));

  // ── 4. Projects (70 Partner Projects + 60 Supervised Projects) ──────────────
  const projectsToUpsert = [];
  const screensToUpsert = [];
  const jobsToUpsert = [];
  const teamJobAssignmentsToUpsert = [];

  const convStaffPool = [conv1, conv2, conv3, conv4];
  const teamLeadPool = [lead1, lead2, lead3];
  const convTeamIds = [
    seedObjectId('team:cobol-mod'),
    seedObjectId('team:bms-mod'),
    seedObjectId('team:tech-val'),
  ];
  const supervisedProjectRefs = [];

  // Varied distribution of projects across partners (1 to 4 per partner)
  const partnerProjectDistribution = [];
  for (let pIdx = 0; pIdx < 30; pIdx++) {
    const count = pIdx < 10 ? 3 : pIdx < 20 ? 2 : pIdx < 25 ? 4 : 0; // total = 30+20+20 = 70, leaving 5 partners with 0 projects for variety
    for (let k = 0; k < count; k++) {
      partnerProjectDistribution.push({ orgSpec: orgSpecs[40 + pIdx], seq: k });
    }
  }

  for (let p = 0; p < partnerProjectDistribution.length; p++) {
    const { orgSpec, seq } = partnerProjectDistribution[p];
    const projectId = seedObjectId(`project:partner:${p}`);
    const isCobol = p % 2 === 0;
    const industryProjects = PROJECTS_BY_INDUSTRY[orgSpec.industry];
    const baseTitle = industryProjects[seq % industryProjects.length];
    const name = `${baseTitle} — ${orgSpec.orgName}`;

    const statuses = ['READY_FOR_ASSIGNMENT', 'ACTIVE', 'IN_PROGRESS', 'AWAITING_CUSTOMER_REVIEW', 'COMPLETED'];
    const status = statuses[p % statuses.length];
    const assignedTeamLeadId = status === 'READY_FOR_ASSIGNMENT' ? undefined : teamLeadPool[p % teamLeadPool.length];
    const assignedStaffId = status === 'READY_FOR_ASSIGNMENT' ? undefined : convStaffPool[p % convStaffPool.length];
    const createdAt = daysAgo(65 - (p % 45));
    const startedAt = status === 'READY_FOR_ASSIGNMENT' ? undefined : new Date(createdAt.getTime() + 86_400_000);
    const completedAt = status === 'COMPLETED' ? new Date(startedAt.getTime() + 7 * 86_400_000) : undefined;

    projectsToUpsert.push({
      _id: projectId,
      name,
      description: `Managed ${isCobol ? 'COBOL to Java/Spring Boot' : 'BMS/DSPF to React/TypeScript'} modernization program for ${orgSpec.orgName}.`,
      organizationId: orgSpec.orgId,
      partnerId: seedObjectId(`partner:${orgSpec.index}`),
      createdBy: orgSpec.ownerUserId,
      conversionType: isCobol ? 'COBOL_TO_JAVA' : 'BMS_DSPF_TO_REACT',
      serviceType: 'MANAGED',
      status,
      currentStage:
        status === 'COMPLETED'
          ? 'DELIVERY'
          : status === 'AWAITING_CUSTOMER_REVIEW'
            ? 'CUSTOMER_REVIEW'
            : status === 'IN_PROGRESS'
              ? 'CONVERSION'
              : 'LEGACY_ANALYSIS',
      ...(assignedTeamLeadId ? { assignedTeamLeadId, teamLeadAssignedBy: demoAdmin } : {}),
      ...(assignedStaffId ? { assignedStaffId, staffAssignedBy: assignedTeamLeadId || demoAdmin } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt,
      updatedAt: completedAt || startedAt || createdAt,
    });

    const screenCount = status === 'READY_FOR_ASSIGNMENT' ? 2 : 3 + (p % 3);
    const convertedCount =
      status === 'COMPLETED'
        ? screenCount
        : status === 'AWAITING_CUSTOMER_REVIEW'
          ? screenCount - 1
          : status === 'IN_PROGRESS'
            ? Math.max(1, Math.floor(screenCount / 2))
            : 0;

    for (let s = 0; s < screenCount; s++) {
      const screenId = seedObjectId(`screen:partner:${p}:${s}`);
      const isDone = s < convertedCount;
      const prefix = isCobol ? 'MODCBL' : 'MODBMS';
      screensToUpsert.push({
        _id: screenId,
        projectId,
        organizationId: orgSpec.orgId,
        name: `${prefix}${String(p + 10).padStart(2, '0')}_${s + 1}.${isCobol ? 'cbl' : 'bms'}`,
        sourceType: isCobol ? 'COBOL' : 'BMS',
        status: isDone ? 'CONVERTED' : 'PENDING',
        sizeBytes: 24_576 + s * 4096,
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt,
        updatedAt: completedAt || now,
      });

      const jobId = seedObjectId(`job:partner:${p}:${s}`);
      jobsToUpsert.push({
        _id: jobId,
        projectId,
        organizationId: orgSpec.orgId,
        screenId: String(screenId),
        conversionType: isCobol ? 'COBOL_TO_JAVA' : 'BMS_DSPF_TO_REACT',
        status: isDone ? 'COMPLETED' : 'CANCELLED',
        priority: 'NORMAL',
        attemptCount: isDone ? 1 : 0,
        maxAttempts: 3,
        executionGeneration: 0,
        createdBy: assignedStaffId || orgSpec.ownerUserId,
        ...(isDone ? { startedAt: createdAt, completedAt: completedAt || now } : {}),
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt,
        updatedAt: completedAt || now,
      });

      if (s === 0 && assignedStaffId) {
        teamJobAssignmentsToUpsert.push({
          _id: seedObjectId(`tja:partner:${p}`),
          organizationId: internalOrg._id,
          teamId: convTeamIds[p % convTeamIds.length],
          projectId,
          jobId,
          assigneeUserId: assignedStaffId,
          isSyntheticDemo: true,
          demoSeedBatch: SEED_BATCH,
          createdAt,
        });
      }
    }
  }

  for (let p = 0; p < 60; p++) {
    const orgSpec = orgSpecs[p % 45];
    const projectId = seedObjectId(`project:supervised:${p}`);
    const isCobol = p % 2 === 1;
    const industryProjects = PROJECTS_BY_INDUSTRY[orgSpec.industry];
    const baseTitle = industryProjects[(p + 1) % industryProjects.length];
    const name = `${baseTitle} — ${orgSpec.orgName}`;

    const statuses = ['READY_FOR_ASSIGNMENT', 'ACTIVE', 'IN_PROGRESS', 'AWAITING_CUSTOMER_REVIEW', 'COMPLETED'];
    const status = statuses[p % statuses.length];
    const assignedTeamLeadId = status === 'READY_FOR_ASSIGNMENT' ? undefined : teamLeadPool[p % teamLeadPool.length];
    const initialStaff = convStaffPool[p % convStaffPool.length];
    const assignedStaffId = status === 'READY_FOR_ASSIGNMENT' ? undefined : initialStaff;
    const createdAt = daysAgo(70 - (p % 50));
    const startedAt = status === 'READY_FOR_ASSIGNMENT' ? undefined : new Date(createdAt.getTime() + 86_400_000);
    const completedAt = status === 'COMPLETED' ? new Date(startedAt.getTime() + 8 * 86_400_000) : undefined;

    projectsToUpsert.push({
      _id: projectId,
      name,
      description: `Enterprise ${isCobol ? 'COBOL to Java/Spring Boot' : 'BMS/DSPF to React/TypeScript'} engagement for ${orgSpec.orgName}.`,
      organizationId: orgSpec.orgId,
      createdBy: orgSpec.ownerUserId,
      conversionType: isCobol ? 'COBOL_TO_JAVA' : 'BMS_DSPF_TO_REACT',
      serviceType: 'MANAGED',
      status,
      currentStage:
        status === 'COMPLETED'
          ? 'DELIVERY'
          : status === 'AWAITING_CUSTOMER_REVIEW'
            ? 'TEAM_LEAD_REVIEW'
            : status === 'IN_PROGRESS'
              ? 'CONVERSION'
              : 'REQUIREMENTS_GATHERING',
      ...(assignedTeamLeadId ? { assignedTeamLeadId, teamLeadAssignedBy: demoAdmin } : {}),
      ...(assignedStaffId ? { assignedStaffId, staffAssignedBy: assignedTeamLeadId || demoAdmin } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt,
      updatedAt: completedAt || startedAt || createdAt,
    });

    supervisedProjectRefs.push({
      index: p,
      projectId,
      orgId: orgSpec.orgId,
      status,
      assignedTeamLeadId: assignedTeamLeadId || lead1,
      assignedStaffId: assignedStaffId || initialStaff,
    });

    const usageScreens = orgSpec.index % 7 === 0 ? 18 : orgSpec.index % 5 === 0 ? 10 : 4;
    const converted = status === 'COMPLETED' ? usageScreens : Math.floor(usageScreens / 2);

    for (let s = 0; s < usageScreens; s++) {
      const screenId = seedObjectId(`screen:sup:${p}:${s}`);
      const isDone = s < converted;
      screensToUpsert.push({
        _id: screenId,
        projectId,
        organizationId: orgSpec.orgId,
        name: `${isCobol ? 'CORECBL' : 'COREBMS'}${String(p + 10).padStart(2, '0')}_${s + 1}.${isCobol ? 'cbl' : 'bms'}`,
        sourceType: isCobol ? 'COBOL' : 'BMS',
        status: isDone ? 'CONVERTED' : 'PENDING',
        sizeBytes: 32_768 + s * 2048,
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt,
        updatedAt: completedAt || now,
      });
    }
  }

  // ── 5. Resource Transfer Requests (45: 28 APPROVED, 10 PENDING, 7 REJECTED) ──
  const staffById = new Map(
    internalStaffSpecs.map((s) => [String(seedObjectId(`user:${s.key}`)), s]),
  );
  const transfersToUpsert = [];
  for (let t = 0; t < 45; t++) {
    const projRef = supervisedProjectRefs[t % supervisedProjectRefs.length];
    const projDoc = projectsToUpsert.find((p) => p._id.equals(projRef.projectId));
    const status = t < 28 ? 'APPROVED' : t < 38 ? 'PENDING' : 'REJECTED';
    const currentAssigneeId = convStaffPool[t % convStaffPool.length];
    const targetAssigneeId = convStaffPool[(t + 1) % convStaffPool.length];
    const currentStaff = staffById.get(String(currentAssigneeId));
    const targetStaff = staffById.get(String(targetAssigneeId));
    const requesterStaff = staffById.get(String(projRef.assignedTeamLeadId));
    const adminStaff = staffById.get(String(demoAdmin));
    const requestedAt = daysAgo(45 - t);
    const reviewedAt = status === 'PENDING' ? undefined : new Date(requestedAt.getTime() + 6 * 3_600_000);

    if (status === 'APPROVED') {
      if (projDoc && projDoc.status !== 'READY_FOR_ASSIGNMENT') {
        projDoc.assignedStaffId = targetAssigneeId;
      }
    }

    transfersToUpsert.push({
      _id: seedObjectId(`transfer:${t}`),
      organizationId: projRef.orgId,
      projectId: projRef.projectId,
      projectName: projDoc?.name || 'Enterprise Modernization Project',
      currentAssigneeId,
      currentAssigneeName: currentStaff?.fullName || 'Unallocated',
      targetAssigneeId,
      targetAssigneeName: targetStaff?.fullName || 'Conversion Engineer',
      targetAssigneeEmail: targetStaff?.email,
      requestedById: projRef.assignedTeamLeadId,
      requestedByName: requesterStaff?.fullName || 'Team Lead',
      ...(status !== 'PENDING' ? { reviewedById: demoAdmin, reviewedByName: adminStaff?.fullName || 'Trần Hoàng Nam' } : {}),
      status,
      reason: TRANSFER_REASONS[t % TRANSFER_REASONS.length],
      note: TRANSFER_JUSTIFICATIONS[t % TRANSFER_JUSTIFICATIONS.length],
      justification: TRANSFER_JUSTIFICATIONS[t % TRANSFER_JUSTIFICATIONS.length],
      ...(status === 'REJECTED' ? { rejectionReason: 'Target engineer is currently at full sprint capacity.' } : {}),
      ...(status === 'APPROVED' ? { reviewNote: 'Approved for workload balancing.' } : {}),
      ...(reviewedAt ? { reviewedAt } : {}),
      approvalHistory:
        status === 'PENDING'
          ? [{ action: 'REQUESTED', actorId: projRef.assignedTeamLeadId, at: requestedAt }]
          : [
              { action: 'REQUESTED', actorId: projRef.assignedTeamLeadId, at: requestedAt },
              { action: status, actorId: demoAdmin, at: reviewedAt },
            ],
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: requestedAt,
      updatedAt: reviewedAt || requestedAt,
    });
  }

  // ── 6. Temporary Roles (40: 6 ACTIVE, 9 PENDING, 25 History) ────────────────
  const tempRolesToUpsert = [];
  const tempRoleTargetPool = [conv1, conv2, conv3, conv4, support1, sales1, sales2];
  const tempRoleKey = 'team_lead';

  for (let r = 0; r < 40; r++) {
    const userId = tempRoleTargetPool[r % tempRoleTargetPool.length];
    const projRef = supervisedProjectRefs[r % supervisedProjectRefs.length];
    const justification = TEMP_ROLE_JUSTIFICATIONS[r % TEMP_ROLE_JUSTIFICATIONS.length];
    const requestedAt = daysAgo(50 - r);

    let status = 'ACTIVE';
    let requestStatus = 'APPROVED';
    let grantedAt = new Date(requestedAt.getTime() + 2 * 3_600_000);
    let expiresAt = daysAhead(14 + (r % 10));
    let revokedAt;
    let revokedBy;

    if (r < 6) {
      status = 'ACTIVE';
      requestStatus = 'APPROVED';
    } else if (r < 15) {
      status = 'ACTIVE';
      requestStatus = 'PENDING';
      grantedAt = requestedAt;
      expiresAt = daysAhead(7);
    } else if (r < 25) {
      status = 'EXPIRED';
      requestStatus = 'APPROVED';
      expiresAt = daysAgo(5 + (r % 10));
    } else if (r < 33) {
      status = 'REVOKED';
      requestStatus = 'APPROVED';
      expiresAt = daysAhead(5);
      revokedAt = daysAgo(2);
      revokedBy = demoAdmin;
    } else {
      status = 'REVOKED';
      requestStatus = 'REJECTED';
      grantedAt = requestedAt;
      expiresAt = daysAgo(1);
    }

    tempRolesToUpsert.push({
      _id: seedObjectId(`temprole:${r}`),
      userId,
      roleId: tempRoleKey,
      projectId: projRef.projectId,
      requestedBy: projRef.assignedTeamLeadId,
      grantedBy: demoAdmin,
      grantedAt,
      durationHours: 24,
      ...(revokedBy ? { revokedBy, revokedAt } : {}),
      status,
      requestStatus,
      reason: justification,
      justification,
      requestedAt,
      expiresAt,
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: requestedAt,
      updatedAt: revokedAt || grantedAt || requestedAt,
    });
  }

  // ── 7. Leads, Quotes, Contracts, Conversations, Feedback, Offboarding, Meetings ──
  const leadsToUpsert = [];
  const quoteRequestsToUpsert = [];
  const contractsToUpsert = [];
  const conversationsToUpsert = [];
  const messagesToUpsert = [];
  const feedbacksToUpsert = [];
  const offboardingsToUpsert = [];
  const meetingRequestsToUpsert = [];
  const meetingsToUpsert = [];
  const auditLogsToUpsert = [];

  const leadStages = ['NEW', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST'];
  const salesPool = [
    { id: sales1, name: 'Phạm Đức Anh' },
    { id: sales2, name: 'Olivia Bennett' },
    { id: salesMgr, name: 'Trần Thu Hà' },
  ];

  for (let l = 0; l < 55; l++) {
    const orgSpec = orgSpecs[l % 70];
    const stage = leadStages[l % leadStages.length];
    const leadId = seedObjectId(`lead:${l}`);
    const salesRep = salesPool[l % salesPool.length];
    const leadEmail = `procurement.${orgSpec.ownerEmail}`;

    leadsToUpsert.push({
      _id: leadId,
      organizationId: orgSpec.orgId,
      ...(stage === 'WON' ? { convertedOrganizationId: orgSpec.orgId, convertedAt: daysAgo(15) } : {}),
      title: `${orgSpec.orgName} — ${orgSpec.industry} Modernization`,
      contactName: orgSpec.ownerName,
      company: orgSpec.orgName,
      companyName: orgSpec.orgName,
      contactEmail: leadEmail,
      dedupeKey: leadEmail.toLowerCase(),
      sourceReference: `alsm-crm-lead-${l + 1}`,
      phone: orgSpec.contactPhone,
      taxId: orgSpec.taxId,
      address: orgSpec.address,
      representativeName: orgSpec.ownerName,
      representativeTitle: 'Chief Information Officer',
      signatoryEmail: orgSpec.ownerEmail,
      source: l % 2 === 0 ? 'WEBSITE' : 'PARTNER',
      status: stage === 'WON' ? 'CONVERTED' : 'ASSIGNED',
      stage,
      priority: l % 4 === 0 ? 'HIGH' : 'MEDIUM',
      score: 55 + (l % 40),
      estimatedScreens: 40 + (l % 120),
      estimatedPrograms: 20 + (l % 80),
      dealValue: (25 + (l % 75)) * 1_000_000,
      estimatedValue: (25 + (l % 75)) * 1_000_000,
      assignedToUserId: salesRep.id,
      assignedTo: String(salesRep.id),
      assignedToName: salesRep.name,
      quotes:
        l % 2 === 0
          ? [
              {
                id: `q-ent-${l}`,
                quoteNumber: `QTE-2026-${String(2100 + l)}`,
                planName: 'Enterprise',
                serviceType: orgSpec.serviceMode,
                status: stage === 'WON' ? 'ACCEPTED' : l % 4 === 0 ? 'PENDING_APPROVAL' : 'SENT',
                discountPercent: l % 5 === 0 ? 15 : 5,
                totalAmountVnd: (25 + (l % 75)) * 1_000_000,
                createdAt: daysAgo(30 - (l % 20)),
              },
            ]
          : [],
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(60 - (l % 45)),
      updatedAt: daysAgo(l % 10),
    });

    if (l < 30) {
      const qStatuses = ['PENDING', 'CONTACTED', 'APPROVED', 'REJECTED', 'SUSPENDED', 'CLOSED'];
      quoteRequestsToUpsert.push({
        _id: seedObjectId(`quotereq:${l}`),
        userId: orgSpec.ownerUserId,
        organizationId: orgSpec.orgId,
        currentPlanTier: l % 2 === 0 ? 'ENTERPRISE' : 'PROFESSIONAL',
        requestedScreens: 80 + l * 5,
        requestedPrograms: 40 + l * 3,
        status: qStatuses[l % qStatuses.length],
        notes: `Enterprise modernization capacity request for ${orgSpec.industry} COBOL/BMS inventory.`,
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(45 - l),
        updatedAt: now,
      });
    }

    if (l < 35) {
      const cStatuses = ['DRAFT', 'INTERNAL_REVIEW', 'SENT_TO_CUSTOMER', 'COMPLETED', 'ACTIVE'];
      const cLifecycle = cStatuses[l % cStatuses.length];
      const isSigned = cLifecycle === 'COMPLETED' || cLifecycle === 'ACTIVE';
      const dealValueVnd = (25 + (l % 75)) * 1_000_000;
      const effDate = daysAgo(40 - (l % 30));
      const expDate = new Date(effDate.getTime() + 365 * 24 * 60 * 60 * 1000);
      contractsToUpsert.push({
        _id: seedObjectId(`contract:${l}`),
        contractNumber: `ALSM-SYN-2026-${String(l + 101).padStart(4, '0')}`,
        title: `${orgSpec.orgName} — Enterprise Modernization Agreement`,
        plan: orgSpec.serviceMode === 'WE_CONVERT_FOR_YOU' ? 'Enterprise Managed' : 'Enterprise Self-Service',
        leadId,
        organizationId: orgSpec.orgId,
        organizationName: orgSpec.orgName,
        customerUserId: orgSpec.ownerUserId,
        createdByUserId: salesRep.id,
        serviceMode: orgSpec.serviceMode,
        status: cLifecycle === 'ACTIVE' ? 'ACTIVE' : isSigned ? 'SIGNED' : 'DRAFT',
        lifecycleStatus: cLifecycle,
        reviewStatus: cLifecycle === 'DRAFT' ? 'NOT_SUBMITTED' : 'APPROVED',
        activationStatus: cLifecycle === 'ACTIVE' ? 'COMPLETED' : 'NOT_ELIGIBLE',
        totalValue: dealValueVnd,
        currency: 'VND',
        commercialTerms: {
          totalValue: dealValueVnd,
          currency: 'VND',
          billingCycle: 'ANNUAL',
        },
        effectiveDate: effDate.toISOString().slice(0, 10),
        endDate: expDate.toISOString().slice(0, 10),
        ...(isSigned ? { signedDate: daysAgo(10).toISOString().slice(0, 10) } : {}),
        customer: {
          companyName: orgSpec.orgName,
          taxId: orgSpec.taxId,
          businessAddress: orgSpec.address,
          representativeName: orgSpec.ownerName,
          representativeTitle: 'Chief Information Officer',
          contactEmail: orgSpec.ownerEmail,
          contactPhone: orgSpec.contactPhone,
        },
        signingProcess: isSigned
          ? {
              customerSigningStatus: 'SIGNED',
              providerSigningStatus: 'SIGNED',
              customerSigner: {
                name: orgSpec.ownerName,
                email: orgSpec.ownerEmail,
                authenticatedUserId: String(orgSpec.ownerUserId),
                signedAt: daysAgo(10).toISOString(),
                otpVerified: true,
                otpChannel: 'EMAIL',
                signatureHash: crypto.createHash('sha256').update(`alsm-syn-sig-${l}`).digest('hex'),
              },
            }
          : {
              customerSigningStatus: 'NOT_SIGNED',
              providerSigningStatus: 'NOT_SIGNED',
            },
        scope: {
          screensQuota: orgSpec.screenQuota,
          programsQuota: orgSpec.programQuota,
        },
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(40 - (l % 30)),
        updatedAt: now,
      });
    }

    if (l < 35) {
      const convId = seedObjectId(`conv:${l}`);
      const convStatuses = ['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER', 'CLOSED'];
      const convChannels = ['EMAIL', 'PORTAL', 'PHONE', 'CHAT'];
      const convTopics = [
        'COPYBOOK dependency resolution and CICS program scope',
        'BMS mapset field mapping and React layout verification',
        'Java compilation parity and Spring Batch job scheduling',
        'Ready-to-Run export bundle and subscription screen quota',
      ];
      conversationsToUpsert.push({
        _id: convId,
        leadId,
        organizationId: orgSpec.orgId,
        assignedToUserId: l % 2 === 0 ? salesRep.id : support1,
        status: convStatuses[l % convStatuses.length],
        channel: convChannels[l % convChannels.length],
        conversationType: l % 3 === 0 ? 'SUPPORT' : 'PROJECT',
        subject: `${orgSpec.orgName} — ${convTopics[l % convTopics.length]}`,
        lastMessageAt: daysAgo(l % 12),
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(35 - (l % 25)),
        updatedAt: daysAgo(l % 12),
      });

      messagesToUpsert.push(
        {
          _id: seedObjectId(`convmsg:${l}:0`),
          conversationId: convId,
          senderUserId: orgSpec.ownerUserId,
          senderRole: 'CUSTOMER',
          content: `We uploaded our ${orgSpec.industry} COBOL and BMS copybooks and would like confirmation on dependency validation before conversion.`,
          isSyntheticDemo: true,
          demoSeedBatch: SEED_BATCH,
          createdAt: daysAgo((l % 12) + 1),
        },
        {
          _id: seedObjectId(`convmsg:${l}:1`),
          conversationId: convId,
          senderUserId: l % 2 === 0 ? salesRep.id : support1,
          senderRole: l % 2 === 0 ? 'SALES_REP' : 'STAFF',
          content: 'Our conversion engineers verified the COPYBOOK references and updated the target Java/React mapping timeline for your review.',
          isSyntheticDemo: true,
          demoSeedBatch: SEED_BATCH,
          createdAt: daysAgo(l % 12),
        },
      );
    }

    if (l < 35) {
      const fb = SUPPORT_FEEDBACK_ITEMS[l % SUPPORT_FEEDBACK_ITEMS.length];
      const fbStatuses = ['SUBMITTED', 'IN_REVIEW', 'ACKNOWLEDGED', 'RESOLVED'];
      feedbacksToUpsert.push({
        _id: seedObjectId(`feedback:${l}`),
        userId: orgSpec.ownerUserId,
        userEmail: orgSpec.ownerEmail,
        userName: orgSpec.ownerName,
        organizationId: orgSpec.orgId,
        category: fb.category,
        rating: 4 + (l % 2),
        description: `${fb.title}: ${fb.message}`,
        status: fbStatuses[l % fbStatuses.length],
        ...(l % 4 >= 2 ? { reviewedByUserId: support1, reviewedByName: 'Ngô Thanh Tùng' } : {}),
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(45 - l),
        updatedAt: now,
      });
    }
  }

  for (let m = 0; m < 65; m++) {
    const orgSpec = orgSpecs[m % 70];
    const leadId = seedObjectId(`lead:${m % 55}`);
    const salesRep = salesPool[m % salesPool.length];
    const pastOrFuture = m < 35 ? 'PAST' : 'FUTURE';
    const scheduledDate = pastOrFuture === 'PAST' ? daysAgo(60 - m, 2) : daysAhead((m - 34) + 1, 3);
    const status =
      pastOrFuture === 'PAST'
        ? m % 5 === 0
          ? 'CANCELLED'
          : 'COMPLETED'
        : m % 4 === 0
          ? 'NEW_REQUEST'
          : m % 4 === 1
            ? 'PENDING_SCHEDULING'
            : m % 4 === 2
              ? 'CONFIRMED'
              : 'SCHEDULED';

    const topic = MEETING_TOPICS[m % MEETING_TOPICS.length];
    meetingRequestsToUpsert.push({
      _id: seedObjectId(`meetingreq:${m}`),
      requestId: `MTG-REQ-2026-${String(m + 101).padStart(4, '0')}`,
      title: `${topic} — ${orgSpec.orgName}`,
      consultationType: m % 2 === 0 ? 'LEGACY_MODERNIZATION' : 'TECHNICAL',
      priority: m % 4 === 0 ? 'HIGH' : 'MEDIUM',
      status,
      customer: {
        userId: orgSpec.ownerUserId,
        organizationId: orgSpec.orgId,
        name: orgSpec.ownerName,
        email: orgSpec.ownerEmail,
        companyName: orgSpec.orgName,
        customerType: orgSpec.group === 'PARTNER' ? 'PARTNER' : 'EXISTING_CUSTOMER',
      },
      requirements: {
        serviceMode: orgSpec.serviceMode,
        estimatedProjectScale: orgSpec.group === 'TRIAL' ? 'SMALL' : 'ENTERPRISE',
        notes: `${topic} covering COBOL copybook dependencies, CICS mapping, and ${orgSpec.industry} cutover plan.`,
      },
      assignment: {
        assignedSalesId: salesRep.id,
        assignedBy: salesMgr,
        assignedAt: daysAgo(5),
      },
      scheduling: {
        preferredDate: scheduledDate,
        scheduledStartTime: scheduledDate,
        scheduledEndTime: new Date(scheduledDate.getTime() + 3_600_000),
        format: 'GOOGLE_MEET',
      },
      relatedLeadId: leadId,
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(65 - (m % 55)),
      updatedAt: now,
    });

    if (m < 20) {
      meetingsToUpsert.push({
        _id: seedObjectId(`meeting:${m}`),
        title: `${topic} (${orgSpec.orgName})`,
        hostUserId: salesRep.id,
        organizationId: orgSpec.orgId,
        projectId: String(supervisedProjectRefs[m % supervisedProjectRefs.length].projectId),
        status: m < 10 ? 'COMPLETED' : m < 16 ? 'SCHEDULED' : 'CANCELLED',
        scheduledAt: m < 10 ? daysAgo(20 - m) : daysAhead(m - 9),
        durationMinutes: 45,
        isSyntheticDemo: true,
        demoSeedBatch: SEED_BATCH,
        createdAt: daysAgo(25),
        updatedAt: now,
      });
    }
  }

  for (let o = 0; o < 20; o++) {
    const statuses = ['PENDING', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'COMPLETED'];
    const st = statuses[o % statuses.length];
    const targetId = convStaffPool[o % convStaffPool.length];
    const reqId = teamLeadPool[o % teamLeadPool.length];
    const succId = convStaffPool[(o + 1) % convStaffPool.length];
    const targetStaff = staffById.get(String(targetId));
    const reqStaff = staffById.get(String(reqId));
    const succStaff = staffById.get(String(succId));
    const adminStaff = staffById.get(String(demoAdmin));
    const teamDoc = teamsToUpsert.find((t) => t._id.equals(convTeamIds[o % convTeamIds.length]));

    offboardingsToUpsert.push({
      _id: seedObjectId(`offboarding:${o}`),
      organizationId: internalOrg._id,
      teamId: convTeamIds[o % convTeamIds.length],
      teamName: teamDoc?.name || 'COBOL Modernization Team',
      targetUserId: targetId,
      targetUserName: targetStaff?.fullName || 'Conversion Engineer',
      targetUserEmail: targetStaff?.email || 'engineer@alsm-internal.example',
      targetUserRoles: [targetStaff?.role || 'CONVERSION_STAFF'],
      requestedById: reqId,
      requestedByName: reqStaff?.fullName || 'Team Lead',
      requestedByEmail: reqStaff?.email || 'lead@alsm-internal.example',
      transferToUserId: succId,
      transferToUserName: succStaff?.fullName || 'Conversion Engineer',
      ...(st !== 'PENDING' && st !== 'PENDING_APPROVAL' ? { reviewedById: demoAdmin, reviewedByName: adminStaff?.fullName || 'Trần Hoàng Nam' } : {}),
      status: st,
      reason: o % 2 === 0 ? 'Planned Rotation & Handover' : 'End of Engagement Assignment',
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(30 - o),
      updatedAt: now,
    });
  }

  for (let a = 0; a < 80; a++) {
    auditLogsToUpsert.push({
      _id: seedObjectId(`audit:${a}`),
      actorUserId: a % 2 === 0 ? demoAdmin : lead1,
      organizationId: orgSpecs[a % 80].orgId,
      action: a % 3 === 0 ? 'CONTRACT_REVIEW_RECORDED' : a % 3 === 1 ? 'PROJECT_STAFF_ASSIGNED' : 'TRANSFER_REQUEST_EVALUATED',
      resourceType: a % 3 === 0 ? 'CONTRACT' : a % 3 === 1 ? 'PROJECT' : 'TRANSFER_REQUEST',
      resourceId: String(supervisedProjectRefs[a % supervisedProjectRefs.length].projectId),
      metadata: { isSyntheticDemo: true, summary: 'Enterprise modernization workflow state recorded' },
      isSyntheticDemo: true,
      demoSeedBatch: SEED_BATCH,
      createdAt: daysAgo(40 - (a % 40)),
      expiresAt: daysAhead(365 * 7),
    });
  }

  const planSummary = {
    organizations: orgsToUpsert.length,
    users: usersToUpsert.length,
    org_memberships: membershipsToUpsert.length,
    user_roles: userRolesToUpsert.length,
    partners: partnersToUpsert.length,
    projects: projectsToUpsert.length,
    screens: screensToUpsert.length,
    conversion_jobs: jobsToUpsert.length,
    resource_transfer_requests: transfersToUpsert.length,
    offboarding_requests: offboardingsToUpsert.length,
    teams: teamsToUpsert.length,
    team_job_assignments: teamJobAssignmentsToUpsert.length,
    temporary_roles: tempRolesToUpsert.length,
    meeting_requests: meetingRequestsToUpsert.length,
    meetings: meetingsToUpsert.length,
    leads: leadsToUpsert.length,
    quote_requests: quoteRequestsToUpsert.length,
    contracts: contractsToUpsert.length,
    subscriptions: subscriptionsToUpsert.length,
    crm_conversations: conversationsToUpsert.length,
    crm_conversation_messages: messagesToUpsert.length,
    support_feedbacks: feedbacksToUpsert.length,
    audit_logs: auditLogsToUpsert.length,
  };

  if (IS_DRY_RUN) {
    console.log('DRY-RUN Summary (planned in-place upsert):', JSON.stringify(planSummary, null, 2));
    await client.close();
    return;
  }

  async function bulkIdempotentUpsert(colName, docs) {
    if (!docs.length) return;
    const col = db.collection(colName);
    const ids = docs.map((d) => d._id);
    const existingNonDemo = new Set(
      (
        await col
          .find(
            { _id: { $in: ids }, demoSeedBatch: { $ne: SEED_BATCH } },
            { projection: { _id: 1 } },
          )
          .toArray()
      ).map((d) => String(d._id)),
    );
    const safeDocs = docs.filter((d) => !existingNonDemo.has(String(d._id)));
    if (!safeDocs.length) return;

    const ops = safeDocs.map((doc) => ({
      updateOne: {
        filter: { _id: doc._id },
        update: { $set: doc },
        upsert: true,
      },
    }));
    await col.bulkWrite(ops, { ordered: false });
  }

  await bulkIdempotentUpsert('users', usersToUpsert);
  await bulkIdempotentUpsert('organizations', orgsToUpsert);
  await bulkIdempotentUpsert('org_memberships', membershipsToUpsert);
  await bulkIdempotentUpsert('user_roles', userRolesToUpsert);
  await bulkIdempotentUpsert('partners', partnersToUpsert);
  await bulkIdempotentUpsert('teams', teamsToUpsert);
  await bulkIdempotentUpsert('projects', projectsToUpsert);
  await bulkIdempotentUpsert('screens', screensToUpsert);
  await bulkIdempotentUpsert('conversion_jobs', jobsToUpsert);
  await bulkIdempotentUpsert('team_job_assignments', teamJobAssignmentsToUpsert);
  await bulkIdempotentUpsert('resource_transfer_requests', transfersToUpsert);
  await bulkIdempotentUpsert('offboarding_requests', offboardingsToUpsert);
  await bulkIdempotentUpsert('temporary_roles', tempRolesToUpsert);
  await bulkIdempotentUpsert('leads', leadsToUpsert);
  await bulkIdempotentUpsert('quote_requests', quoteRequestsToUpsert);
  await bulkIdempotentUpsert('contracts', contractsToUpsert);
  await bulkIdempotentUpsert('subscriptions', subscriptionsToUpsert);
  await bulkIdempotentUpsert('crm_conversations', conversationsToUpsert);
  await bulkIdempotentUpsert('crm_conversation_messages', messagesToUpsert);
  await bulkIdempotentUpsert('support_feedbacks', feedbacksToUpsert);
  await bulkIdempotentUpsert('meeting_requests', meetingRequestsToUpsert);
  await bulkIdempotentUpsert('meetings', meetingsToUpsert);
  await bulkIdempotentUpsert('audit_logs', auditLogsToUpsert);

  const afterCounts = await countTargetCollections(db, targetCollections);
  console.log('\n=== SEED SUMMARY (Before -> After) ===');
  for (const col of targetCollections) {
    console.log(`  ${col.padEnd(28)}: ${String(beforeCounts[col]).padStart(6)} -> ${String(afterCounts[col]).padStart(6)}`);
  }

  // Referential integrity check on seeded data
  const orgIds = new Set((await db.collection('organizations').find({}, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id)));
  const userIds = new Set((await db.collection('users').find({}, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id)));
  const projIds = new Set((await db.collection('projects').find({}, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id)));

  let orphanErrors = 0;
  for (const p of projectsToUpsert) {
    if (!orgIds.has(String(p.organizationId))) orphanErrors++;
    if (!userIds.has(String(p.createdBy))) orphanErrors++;
  }
  for (const t of transfersToUpsert) {
    if (!projIds.has(String(t.projectId))) orphanErrors++;
    if (!userIds.has(String(t.currentAssigneeId)) || !userIds.has(String(t.targetAssigneeId))) orphanErrors++;
  }
  console.log(`\nReferential integrity check: ${orphanErrors === 0 ? 'PASSED (0 orphans)' : `FAILED (${orphanErrors} orphans)`}`);

  await client.close();
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
