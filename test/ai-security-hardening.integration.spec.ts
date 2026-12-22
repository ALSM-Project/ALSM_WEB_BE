import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import * as fs from 'fs';
import { Connection, Types } from 'mongoose';
import * as os from 'os';
import * as path from 'path';
import { CONVERSION_QUEUE } from '../src/modules/conversions/domain/conversion-job.types';
import { ConversionType } from '../src/modules/projects/domain/project.types';
import { ExecuteAiValidationService } from '../src/modules/validation/application/execute-ai-validation.service';
import { VALIDATION_QUEUE } from '../src/modules/validation/domain/validation-queue.port';
import { ApiExceptionFilter } from '../src/shared/errors/api-exception.filter';
import { STORAGE_PORT, StoragePort } from '../src/shared/storage/storage.port';

const DATA_MIGRATION_QUEUE_TOKEN = 'DATA_MIGRATION_QUEUE';
const uri = process.env.AI_SECURITY_INTEGRATION_TEST_MONGODB_URI;
const integration = uri ? describe : describe.skip;

interface CapturedProviderCall {
  url: string;
  body: Record<string, unknown>;
}

function buildGeminiEnvelope(jsonPayload: unknown) {
  return new Response(
    JSON.stringify({
      modelVersion: 'gemini-3.5-flash-lite',
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [{ text: JSON.stringify(jsonPayload) }],
          },
        },
      ],
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

integration('AI Security Hardening Acceptance (real AppModule, HTTP, MongoDB)', () => {
  let app: INestApplication;
  let connection: Connection;
  let baseUrl: string;
  let jwt: JwtService;
  let storage: StoragePort;
  let executeValidation: ExecuteAiValidationService;
  let config: ConfigService;
  let storageTempDir: string;

  const previousEnvironment = { ...process.env };
  const realFetch = global.fetch;
  const secret = 'ai-security-acceptance-secret-32-chars!!';

  const ownerUser = new Types.ObjectId();
  const memberUser = new Types.ObjectId();
  const viewerUser = new Types.ObjectId();
  const assignedStaffUser = new Types.ObjectId();
  const unassignedStaffUser = new Types.ObjectId();
  const platformAdminUser = new Types.ObjectId();
  const outsiderUser = new Types.ObjectId();

  const ownerSession = new Types.ObjectId();
  const memberSession = new Types.ObjectId();
  const viewerSession = new Types.ObjectId();
  const assignedStaffSession = new Types.ObjectId();
  const unassignedStaffSession = new Types.ObjectId();
  const platformAdminSession = new Types.ObjectId();
  const outsiderSession = new Types.ObjectId();

  const orgId = new Types.ObjectId();
  const otherOrgId = new Types.ObjectId();
  const projectId = new Types.ObjectId();
  const managedProjectId = new Types.ObjectId();
  const teamId = new Types.ObjectId();
  const bmsJobId = new Types.ObjectId();
  const cobolJobId = new Types.ObjectId();
  const managedJobId = new Types.ObjectId();

  const capturedProviderCalls: CapturedProviderCall[] = [];
  let nextGeminiResponder: (() => Response) | null = null;
  let configOverrides: Record<string, unknown> = {};

  const collections = [
    'users',
    'user_sessions',
    'organizations',
    'projects',
    'screens',
    'conversion_jobs',
    'conversion_quality_reviews',
    'teams',
    'validation_runs',
    'validation_findings',
    'ai_fix_suggestions',
    'audit_logs',
  ];

  function signFor(userId: Types.ObjectId, sessionId: Types.ObjectId, isPlatformAdmin = false) {
    return jwt.sign(
      {
        sub: userId.toString(),
        sid: sessionId.toString(),
        sv: 'sec-v1',
        email: `${userId}@example.invalid`,
        isPlatformAdmin,
      },
      { secret },
    );
  }

  async function api(
    route: string,
    method: 'GET' | 'POST' | 'PATCH' = 'GET',
    options: { token?: string; org?: string; body?: unknown } = {},
  ) {
    const res = await realFetch(`${baseUrl}/api/v1${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.org ? { 'x-organization-id': options.org } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed as Record<string, unknown> };
  }

  beforeAll(async () => {
    if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/alsm_ai_security_test_[a-z\d_]+$/.test(uri!)) {
      throw new Error('Use a disposable loopback database named alsm_ai_security_test_*');
    }

    storageTempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-sec-int-storage-'));
    Object.assign(process.env, {
      NODE_ENV: 'production',
      APP_ENV: 'test',
      MONGODB_URI: uri,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: '6379',
      REDIS_PASSWORD: '',
      JWT_ACCESS_SECRET: secret,
      JWT_REFRESH_SECRET: secret,
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      CORS_ORIGINS: 'http://localhost:5173',
      STORAGE_ROOT: storageTempDir,
      AI_VALIDATION_ENABLED: 'true',
      AI_PROVIDER: 'gemini',
      GEMINI_API_KEY: 'synthetic-gemini-key-not-real',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_ALLOWED_MODELS: 'gemini-3.5-flash-lite',
      AI_PROVIDER_PRIVACY_APPROVED: 'true',
      AI_SECRET_BLOCK_MODE: 'BLOCK_HIGH_CONFIDENCE',
      AI_RATE_LIMIT_MAX_PER_MIN: '50',
      AI_VALIDATION_ARTIFACT_RETENTION_DAYS: '30',
      AI_MAX_RETRIES: '0',
      GEMINI_MIN_REQUEST_INTERVAL_MS: '0',
      CONVERSION_WORKER_ENABLED: 'false',
      VALIDATION_WORKER_ENABLED: 'false',
      DATA_MIGRATION_WORKER_ENABLED: 'false',
    });

    global.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://generativelanguage.googleapis.com/')) {
        const parsedBody =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        capturedProviderCalls.push({ url, body: parsedBody });
        if (nextGeminiResponder) {
          return nextGeminiResponder();
        }
        return buildGeminiEnvelope({ findings: [] });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const { AppModule } = await import('../src/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CONVERSION_QUEUE)
      .useValue({ enqueue: jest.fn().mockResolvedValue(undefined) })
      .overrideProvider(VALIDATION_QUEUE)
      .useValue({ enqueue: jest.fn().mockResolvedValue(undefined) })
      .overrideProvider(DATA_MIGRATION_QUEUE_TOKEN)
      .useValue({ enqueue: jest.fn().mockResolvedValue(undefined) })
      .compile();

    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    connection = app.get(getConnectionToken());
    jwt = app.get(JwtService);
    storage = app.get<StoragePort>(STORAGE_PORT);
    executeValidation = app.get(ExecuteAiValidationService);
    config = app.get(ConfigService);

    const originalGet = config.get.bind(config);
    jest.spyOn(config, 'get').mockImplementation((key: string, defaultValue?: unknown) => {
      if (Object.prototype.hasOwnProperty.call(configOverrides, key)) {
        return configOverrides[key] as never;
      }
      return originalGet(key as never, defaultValue as never);
    });
  }, 60000);

  afterAll(async () => {
    global.fetch = realFetch;
    if (connection) {
      await connection.dropDatabase();
    }
    if (app) {
      await app.close();
    }
    if (storageTempDir) {
      await fs.promises.rm(storageTempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    process.env = previousEnvironment;
  });

  beforeEach(async () => {
    capturedProviderCalls.length = 0;
    nextGeminiResponder = null;
    configOverrides = {};

    for (const name of collections) {
      await connection.collection(name).deleteMany({});
    }

    await connection.collection('permissions').updateOne(
      { key: 'organizations.manage' },
      { $setOnInsert: { key: 'organizations.manage', description: 'Manage organizations' } },
      { upsert: true },
    );
    await connection.collection('permissions').updateOne(
      { key: 'quality-review.manage' },
      { $setOnInsert: { key: 'quality-review.manage', description: 'Manage AI quality review' } },
      { upsert: true },
    );
    await connection.collection('permissions').updateOne(
      { key: 'conversion.execute' },
      { $setOnInsert: { key: 'conversion.execute', description: 'Execute conversion' } },
      { upsert: true },
    );

    const staffRoleId = new Types.ObjectId();
    const ownerRoleId = new Types.ObjectId();
    await connection.collection('roles').insertMany([
      { _id: staffRoleId, id: staffRoleId.toString(), name: 'CONVERSION_STAFF', isSystem: true },
      { _id: ownerRoleId, id: ownerRoleId.toString(), name: 'CUSTOMER_OWNER', isSystem: true },
    ]);
    await connection.collection('role_permissions').insertMany([
      { roleId: staffRoleId.toString(), permissionKey: 'quality-review.manage' },
      { roleId: staffRoleId.toString(), permissionKey: 'conversion.execute' },
      { roleId: ownerRoleId.toString(), permissionKey: 'quality-review.manage' },
      { roleId: ownerRoleId.toString(), permissionKey: 'conversion.execute' },
    ]);
    await connection.collection('user_roles').insertMany([
      { userId: assignedStaffUser.toString(), roleId: staffRoleId.toString() },
      { userId: unassignedStaffUser.toString(), roleId: staffRoleId.toString() },
      { userId: ownerUser.toString(), roleId: ownerRoleId.toString() },
    ]);

    const userSpecs = [
      { _id: ownerUser, role: 'CUSTOMER', isPlatformAdmin: false },
      { _id: memberUser, role: 'CUSTOMER', isPlatformAdmin: false },
      { _id: viewerUser, role: 'CUSTOMER', isPlatformAdmin: false },
      { _id: assignedStaffUser, role: 'CONVERSION_STAFF', isPlatformAdmin: false },
      { _id: unassignedStaffUser, role: 'CONVERSION_STAFF', isPlatformAdmin: false },
      { _id: platformAdminUser, role: 'ADMIN', isPlatformAdmin: true },
      { _id: outsiderUser, role: 'CUSTOMER', isPlatformAdmin: false },
    ];
    await connection.collection('users').insertMany(
      userSpecs.map((u) => ({
        _id: u._id,
        email: `${u._id}@example.invalid`,
        fullName: `Synthetic User ${u._id}`,
        role: u.role,
        isPlatformAdmin: u.isPlatformAdmin,
        isActive: true,
        isLocked: false,
        mustChangePassword: false,
      })),
    );

    const sessionPairs: Array<[Types.ObjectId, Types.ObjectId]> = [
      [ownerSession, ownerUser],
      [memberSession, memberUser],
      [viewerSession, viewerUser],
      [assignedStaffSession, assignedStaffUser],
      [unassignedStaffSession, unassignedStaffUser],
      [platformAdminSession, platformAdminUser],
      [outsiderSession, outsiderUser],
    ];
    await connection.collection('user_sessions').insertMany(
      sessionPairs.map(([sid, uid]) => ({
        _id: sid,
        userId: uid,
        tokenId: sid.toString(),
        accessVersion: 'sec-v1',
        refreshTokenHash: 'fixture-hash',
        expiresAt: new Date(Date.now() + 3600_000),
      })),
    );

    await connection.collection('organizations').insertMany([
      {
        _id: orgId,
        name: 'Synthetic Bank Corp',
        type: 'ENTERPRISE',
        status: 'ACTIVE',
        engagementType: 'Enterprise',
        serviceMode: 'HYBRID',
        aiPrivacyPolicy: 'EXTERNAL_AI_ALLOWED',
        aiConsent: {
          policy: 'EXTERNAL_AI_ALLOWED',
          validation: true,
          suggestedFix: true,
        },
        limits: {
          maxScreens: 50,
          maxPrograms: 50,
          maxStorageGb: 10,
          maxProjects: 10,
          maxConversionsPerMonth: 100,
          aiValidationEnabled: true,
          aiSuggestedFixEnabled: true,
          trialScreens: 15,
          trialPrograms: 8,
          trialStorageGb: 5,
        },
        members: [
          { userId: ownerUser, role: 'OWNER' },
          { userId: memberUser, role: 'MEMBER' },
          { userId: viewerUser, role: 'VIEWER' },
          { userId: assignedStaffUser, role: 'MEMBER' },
          { userId: unassignedStaffUser, role: 'MEMBER' },
        ],
      },
      {
        _id: otherOrgId,
        name: 'Competitor Bank Corp',
        type: 'ENTERPRISE',
        status: 'ACTIVE',
        aiPrivacyPolicy: 'RULE_BASED_ONLY',
        limits: {
          aiValidationEnabled: false,
          aiSuggestedFixEnabled: false,
        },
        members: [{ userId: outsiderUser, role: 'OWNER' }],
      },
    ]);

    await connection.collection('teams').insertOne({
      _id: teamId,
      name: 'Conversion Delivery Team A',
      kind: 'CONVERSION',
      organizationId: orgId,
      memberIds: [assignedStaffUser.toString(), unassignedStaffUser.toString()],
      managerIds: [],
      projectAssignments: [
        {
          projectId: managedProjectId.toString(),
          memberIds: [assignedStaffUser.toString()],
        },
      ],
      revision: 1,
      changes: [],
    });

    await connection.collection('projects').insertMany([
      {
        _id: projectId,
        organizationId: orgId,
        name: 'Synthetic BMS Modernization',
        conversionType: ConversionType.BMS_DSPF_TO_REACT,
        serviceType: 'SELF_SERVICE',
        status: 'ACTIVE',
        createdBy: ownerUser,
      },
      {
        _id: managedProjectId,
        organizationId: orgId,
        name: 'Synthetic Managed Portal',
        conversionType: ConversionType.BMS_DSPF_TO_REACT,
        serviceType: 'MANAGED',
        status: 'ACTIVE',
        createdBy: ownerUser,
        assignedStaffId: assignedStaffUser,
      },
    ]);

    await connection.collection('contracts').deleteMany({});
    await connection.collection('contracts').insertOne({
      _id: new Types.ObjectId(),
      contractNumber: `CTR-AI-SEC-${orgId.toString()}`,
      organizationId: orgId,
      status: 'ACTIVE',
      lifecycleStatus: 'ACTIVE',
      serviceMode: 'HYBRID',
      effectiveDate: new Date(Date.now() - 86400_000),
      endDate: new Date(Date.now() + 86400_000 * 30),
    });
  });

  async function seedBmsArtifacts(targetProjectId: Types.ObjectId, targetJobId: Types.ObjectId) {
    const srcRef = await storage.writeFiles('synthetic-bms-src', [
      {
        relativePath: 'screens/ORDM01.bms',
        content: Buffer.from(
          [
            "ORDM01   DFHMSD TYPE=MAP,MODE=INOUT,LANG=COBOL",
            "CUSTEML  DFHMDF POS=(5,10),LENGTH=30,ATTRB=(UNPROT,IC)",
            "ORDDATE  DFHMDF POS=(6,10),LENGTH=8,ATTRB=(UNPROT,NUM)",
            "         DFHMSD TYPE=FINAL",
          ].join('\n'),
          'utf8',
        ),
      },
      {
        relativePath: 'data-migration/customers.csv',
        content: Buffer.from('ssn,email\n123-45-6789,alice.synth@example.com\n', 'utf8'),
      },
      {
        relativePath: 'vsam/records.dat',
        content: Buffer.from('RAW VSAM BINARY PAYLOAD 999-88-7777', 'utf8'),
      },
    ]);

    const resRef = await storage.writeFiles('synthetic-bms-res', [
      {
        relativePath: 'src/screens/Ordm01Screen.tsx',
        content: Buffer.from(
          [
            "import React from 'react';",
            'export function Ordm01Screen() {',
            '  // Contact synth.admin@example.com or 415-555-0199 SSN 123-45-6789',
            '  return (',
            '    <form>',
            "      <input id='CUSTEML' name='CUSTEML' type='text' maxLength={30} />",
            "      <input id='ORDDATE' name='ORDDATE' type='text' maxLength={8} />",
            '    </form>',
            '  );',
            '}',
          ].join('\n'),
          'utf8',
        ),
      },
    ]);

    await connection.collection('conversion_jobs').insertOne({
      _id: targetJobId,
      organizationId: orgId,
      projectId: targetProjectId,
      screenId: 'ORDM01',
      conversionType: ConversionType.BMS_DSPF_TO_REACT,
      status: 'COMPLETED',
      priority: 'NORMAL',
      attemptCount: 0,
      maxAttempts: 3,
      inputReference: srcRef,
      resultReference: resRef,
      createdBy: ownerUser,
    });

    const runId = new Types.ObjectId();
    const findingId = new Types.ObjectId();
    await connection.collection('validation_runs').insertOne({
      _id: runId,
      organizationId: orgId,
      projectId: targetProjectId,
      conversionJobId: targetJobId,
      screenId: 'ORDM01',
      status: 'COMPLETED',
      aiValidationEnabled: true,
      ruleValidationEnabled: false,
      findingCount: 1,
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
    });
    await connection.collection('validation_findings').insertOne({
      _id: findingId,
      organizationId: orgId,
      projectId: targetProjectId,
      conversionJobId: targetJobId,
      validationRunId: runId,
      screenId: 'ORDM01',
      source: 'AI',
      category: 'COMPONENT_SEMANTIC_MISMATCH',
      severity: 'MEDIUM',
      status: 'PENDING',
      title: 'ORDDATE renders plain text input instead of date field',
      explanation: 'ORDDATE is an 8-digit date field mapped to type=text.',
      fieldName: 'ORDDATE',
      targetFile: 'src/screens/Ordm01Screen.tsx',
      targetLocation: 'src/screens/Ordm01Screen.tsx:4',
    });

    return { srcRef, resRef, runId, findingId };
  }

  it('enforces organization AI policy endpoints for Owner and Platform Admin only', async () => {
    const ownerToken = signFor(ownerUser, ownerSession);
    const memberToken = signFor(memberUser, memberSession);
    const adminToken = signFor(platformAdminUser, platformAdminSession, true);

    const getRes = await api('/organization/ai-policy', 'GET', {
      token: ownerToken,
      org: orgId.toString(),
    });
    expect(getRes.status).toBe(200);
    expect(getRes.body.aiProcessingPolicy).toBe('EXTERNAL_AI_ALLOWED');

    const memberPatch = await api('/organization/ai-policy', 'PATCH', {
      token: memberToken,
      org: orgId.toString(),
      body: {
        aiProcessingPolicy: 'RULE_BASED_ONLY',
        aiValidationEnabled: false,
        aiSuggestedFixEnabled: false,
      },
    });
    expect(memberPatch.status).toBe(403);

    const ownerPatch = await api('/organization/ai-policy', 'PATCH', {
      token: ownerToken,
      org: orgId.toString(),
      body: {
        aiProcessingPolicy: 'RULE_BASED_ONLY',
        aiValidationEnabled: false,
        aiSuggestedFixEnabled: false,
      },
    });
    expect(ownerPatch.status).toBe(200);
    expect(ownerPatch.body.aiProcessingPolicy).toBe('RULE_BASED_ONLY');

    const nonAdminEngagement = await api(`/admin/organizations/${orgId}/engagement`, 'PATCH', {
      token: ownerToken,
      body: { aiPrivacyPolicy: 'EXTERNAL_AI_ALLOWED' },
    });
    expect(nonAdminEngagement.status).toBe(403);

    const adminEngagement = await api(`/admin/organizations/${orgId}/engagement`, 'PATCH', {
      token: adminToken,
      body: {
        aiPrivacyPolicy: 'EXTERNAL_AI_ALLOWED',
        limits: { aiValidationEnabled: true, aiSuggestedFixEnabled: true },
      },
    });
    if (adminEngagement.status === 503) {
      // Standalone local mongod without replica-set fails closed on transactional admin mutations
      expect(adminEngagement.body.code).toBe('MONGO_TRANSACTIONS_REQUIRED');
    } else {
      expect(adminEngagement.status).toBe(200);
    }
  });

  it('blocks external AI when disabled globally, privacy-unapproved, org-disallowed, or unassigned', async () => {
    const ownerToken = signFor(ownerUser, ownerSession);
    const assignedToken = signFor(assignedStaffUser, assignedStaffSession);
    const unassignedToken = signFor(unassignedStaffUser, unassignedStaffSession);
    const outsiderToken = signFor(outsiderUser, outsiderSession);

    const selfBms = await seedBmsArtifacts(projectId, bmsJobId);
    const managedBms = await seedBmsArtifacts(managedProjectId, managedJobId);

    // 1. Global AI disabled -> 503 & 0 outbound provider calls
    configOverrides = { AI_VALIDATION_ENABLED: false };
    const globalDisabled = await api(
      `/projects/${projectId}/conversions/${bmsJobId}/validation-runs`,
      'POST',
      { token: ownerToken, org: orgId.toString() },
    );
    expect(globalDisabled.status).toBe(503);
    expect(capturedProviderCalls).toHaveLength(0);

    // 2. Provider privacy tier unapproved -> 503 & 0 outbound provider calls
    configOverrides = { AI_PROVIDER_PRIVACY_APPROVED: false };
    const unapprovedPreview = await api(
      `/projects/${projectId}/validation-runs/${selfBms.runId}/findings/${selfBms.findingId}/ai-suggestions`,
      'POST',
      { token: ownerToken, org: orgId.toString(), body: {} },
    );
    expect(unapprovedPreview.status).toBe(503);
    expect(unapprovedPreview.body.code).toBe('VALIDATION_AI_PROVIDER_UNAPPROVED');
    expect(capturedProviderCalls).toHaveLength(0);

    // 3. Organization policy RULE_BASED_ONLY -> 403 & 0 outbound provider calls
    configOverrides = {};
    await api('/organization/ai-policy', 'PATCH', {
      token: ownerToken,
      org: orgId.toString(),
      body: {
        aiProcessingPolicy: 'RULE_BASED_ONLY',
        aiValidationEnabled: false,
        aiSuggestedFixEnabled: false,
      },
    });
    const orgDenied = await api(
      `/projects/${projectId}/conversions/${bmsJobId}/validation-runs`,
      'POST',
      { token: ownerToken, org: orgId.toString() },
    );
    expect(orgDenied.status).toBe(403);
    expect(capturedProviderCalls).toHaveLength(0);

    // Re-enable org policy
    await api('/organization/ai-policy', 'PATCH', {
      token: ownerToken,
      org: orgId.toString(),
      body: {
        aiProcessingPolicy: 'EXTERNAL_AI_ALLOWED',
        aiValidationEnabled: true,
        aiSuggestedFixEnabled: true,
      },
    });

    // 4. Unassigned CONVERSION_STAFF -> 403 CONVERSION_PROJECT_ASSIGNMENT_REQUIRED
    const unassignedRes = await api(
      `/projects/${managedProjectId}/validation-runs/${managedBms.runId}/findings/${managedBms.findingId}/ai-suggestions`,
      'POST',
      { token: unassignedToken, org: orgId.toString(), body: {} },
    );
    expect(unassignedRes.status).toBe(403);
    expect(unassignedRes.body.code).toBe('CONVERSION_PROJECT_ASSIGNMENT_REQUIRED');
    expect(capturedProviderCalls).toHaveLength(0);

    // 5. Cross-tenant caller attempting header spoofing -> 403
    const crossTenant = await api(
      `/projects/${projectId}/validation-runs/${selfBms.runId}/findings/${selfBms.findingId}/ai-suggestions`,
      'POST',
      { token: outsiderToken, org: orgId.toString(), body: {} },
    );
    expect(crossTenant.status).toBe(403);
    expect(capturedProviderCalls).toHaveLength(0);

    // 6. Legacy Quick-Fix endpoint is permanently 410 Gone
    const legacyFix = await api(
      `/projects/${managedProjectId}/validation-runs/${managedBms.runId}/findings/${managedBms.findingId}/ai-fix`,
      'POST',
      { token: assignedToken, org: orgId.toString() },
    );
    expect(legacyFix.status).toBe(410);
    expect(legacyFix.body.code).toBe('AI_QUICK_FIX_CONTAINED');
    expect(capturedProviderCalls).toHaveLength(0);
  });

  it('prevents outbound provider execution when org policy is revoked after queuing', async () => {
    const queuedRunId = new Types.ObjectId();
    await seedBmsArtifacts(projectId, bmsJobId);
    await connection.collection('validation_runs').insertOne({
      _id: queuedRunId,
      organizationId: orgId,
      projectId,
      conversionJobId: bmsJobId,
      screenId: 'ORDM01',
      status: 'PROCESSING',
      aiValidationEnabled: true,
      ruleValidationEnabled: false,
      findingCount: 0,
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      promptVersion: 'semantic-bms-react-v1',
      requestedBy: ownerUser.toString(),
    });

    // Customer revokes policy after run was queued
    await connection.collection('organizations').updateOne(
      { _id: orgId },
      { $set: { aiPrivacyPolicy: 'RULE_BASED_ONLY', 'aiConsent.policy': 'RULE_BASED_ONLY', 'limits.aiValidationEnabled': false } },
    );

    await expect(
      executeValidation.execute({
        validationRunId: queuedRunId.toString(),
        organizationId: orgId.toString(),
        projectId: projectId.toString(),
        conversionJobId: bmsJobId.toString(),
      }),
    ).rejects.toMatchObject({ code: 'AI_PLATFORM_ENTITLEMENT_REQUIRED' });
    expect(capturedProviderCalls).toHaveLength(0);
  });

  it('blocks high-confidence secrets, masks PII, excludes VSAM files, and logs metadata only', async () => {
    const srcSecretRef = await storage.writeFiles('synthetic-cobol-secret', [
      {
        relativePath: 'cobol/PAYROLL.cbl',
        content: Buffer.from(
          [
            '       IDENTIFICATION DIVISION.',
            '       PROGRAM-ID. PAYROLL.',
            '       DATA DIVISION.',
            '       WORKING-STORAGE SECTION.',
            "       01 WS-API-TOKEN PIC X(32) VALUE 'tok_secret_value_123456789'.",
            '       PROCEDURE DIVISION.',
            '           EXEC SQL CONNECT scott IDENTIFIED BY tiger_db_pass END-EXEC.',
            '           STOP RUN.',
          ].join('\n'),
          'utf8',
        ),
      },
    ]);
    const resCobolRef = await storage.writeFiles('synthetic-java-res', [
      {
        relativePath: 'src/main/java/PayrollService.java',
        content: Buffer.from('public class PayrollService { void run() {} }', 'utf8'),
      },
    ]);

    const cobolProjectId = new Types.ObjectId();
    await connection.collection('projects').insertOne({
      _id: cobolProjectId,
      organizationId: orgId,
      name: 'COBOL Secret Test',
      conversionType: ConversionType.COBOL_TO_JAVA,
      status: 'ACTIVE',
      createdBy: ownerUser,
      assignedMemberIds: [ownerUser],
    });
    await connection.collection('conversion_jobs').insertOne({
      _id: cobolJobId,
      organizationId: orgId,
      projectId: cobolProjectId,
      screenId: 'PAYROLL',
      conversionType: ConversionType.COBOL_TO_JAVA,
      status: 'COMPLETED',
      priority: 'NORMAL',
      attemptCount: 0,
      maxAttempts: 3,
      inputReference: srcSecretRef,
      resultReference: resCobolRef,
      createdBy: ownerUser,
    });
    const secretRunId = new Types.ObjectId();
    await connection.collection('validation_runs').insertOne({
      _id: secretRunId,
      organizationId: orgId,
      projectId: cobolProjectId,
      conversionJobId: cobolJobId,
      screenId: 'PAYROLL',
      status: 'PROCESSING',
      aiValidationEnabled: true,
      ruleValidationEnabled: false,
      findingCount: 0,
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      promptVersion: 'semantic-cobol-java-v1',
      requestedBy: ownerUser.toString(),
    });

    await expect(
      executeValidation.execute({
        validationRunId: secretRunId.toString(),
        organizationId: orgId.toString(),
        projectId: cobolProjectId.toString(),
        conversionJobId: cobolJobId.toString(),
      }),
    ).rejects.toBeDefined();
    expect(capturedProviderCalls).toHaveLength(0);

    const secretAudit = await connection
      .collection('audit_logs')
      .findOne({ action: 'AI_SECRET_BLOCKED' });
    expect(secretAudit).toBeTruthy();

    // Now test sanitized BMS preview: verify PII masking + VSAM exclusion + prompt size minimization
    const ownerToken = signFor(ownerUser, ownerSession);
    const { runId, findingId } = await seedBmsArtifacts(projectId, bmsJobId);
    nextGeminiResponder = () =>
      buildGeminiEnvelope({
        proposedSnippet: [
          "import React from 'react';",
          "export function Ordm01Screen() {",
          "  return <input name='ORDDATE' type='date' />;",
          "}",
        ].join('\n'),
        explanation: 'Use native date input for ORDDATE.',
        patchSummary: 'Change input type from text to date',
      });

    const previewRes = await api(
      `/projects/${projectId}/validation-runs/${runId}/findings/${findingId}/ai-suggestions`,
      'POST',
      {
        token: ownerToken,
        org: orgId.toString(),
        body: { instruction: 'Email alice.private@example.com; fix ORDDATE control' },
      },
    );
    expect(previewRes.status).toBe(201);
    expect(capturedProviderCalls).toHaveLength(1);

    const outboundJson = JSON.stringify(capturedProviderCalls[0].body);
    expect(outboundJson).not.toContain('synth.admin@example.com');
    expect(outboundJson).not.toContain('alice.private@example.com');
    expect(outboundJson).not.toContain('123-45-6789');
    expect(outboundJson).not.toContain('415-555-0199');
    expect(outboundJson).not.toContain('RAW VSAM BINARY PAYLOAD');
    expect(outboundJson).not.toContain('customers.csv');
    expect(outboundJson).toContain('***EMAIL_MASKED***');
    expect(outboundJson).toContain('***PHONE_MASKED***');
    expect(outboundJson).toContain('***TAX_ID_MASKED***');
    expect(outboundJson).toContain('<UNTRUSTED_CODE>');
  });

  it('completes gated AI Suggested Fix flow end-to-end with managed staff and rollback', async () => {
    const staffToken = signFor(assignedStaffUser, assignedStaffSession);
    const ownerToken = signFor(ownerUser, ownerSession);
    const { resRef, runId, findingId } = await seedBmsArtifacts(managedProjectId, managedJobId);

    // 1. Unsafe AI output (<script> / eval) is blocked before saving suggestion
    nextGeminiResponder = () =>
      buildGeminiEnvelope({
        proposedSnippet: "export function Evil() { eval('alert(1)'); return <script />; }",
        explanation: 'Injected payload',
        patchSummary: 'Malicious',
      });
    const blockedMalicious = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/findings/${findingId}/ai-suggestions`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: {} },
    );
    expect(blockedMalicious.status).toBe(422);
    expect(blockedMalicious.body.code).toBe('AI_PATCH_UNSAFE_CONTENT');

    // 2. Generate syntactically broken preview -> isolated verification fails & blocks apply
    nextGeminiResponder = () =>
      buildGeminiEnvelope({
        proposedSnippet: "export function Ordm01Screen( { return <input type='date' / }",
        explanation: 'Broken TSX snippet',
        patchSummary: 'Broken syntax test',
      });
    const brokenPreview = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/findings/${findingId}/ai-suggestions`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: {} },
    );
    expect(brokenPreview.status).toBe(201);
    const brokenId = String(brokenPreview.body.id);

    const failedValidate = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${brokenId}/validate`,
      'POST',
      { token: staffToken, org: orgId.toString() },
    );
    expect(failedValidate.status).toBe(201);
    expect(failedValidate.body.status).toBe('VALIDATION_FAILED');
    expect((failedValidate.body.buildReport as { passed: boolean }).passed).toBe(false);

    const blockedApply = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${brokenId}/apply`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: { confirmApply: true } },
    );
    expect(blockedApply.status).toBe(400);

    // Verify original conversion deliverable was NOT mutated yet
    const jobBefore = await connection.collection('conversion_jobs').findOne({ _id: managedJobId });
    expect(jobBefore?.resultReference).toBe(resRef);

    // 3. Reject broken suggestion cleanly
    const rejectRes = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${brokenId}/reject`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: { reviewNote: 'Syntax invalid' } },
    );
    expect(rejectRes.status).toBe(201);
    expect(rejectRes.body.status).toBe('REJECTED');

    // 4. Generate valid suggestion -> validate PASS -> apply requires confirmApply -> apply succeeds -> rollback restores prior version
    nextGeminiResponder = () =>
      buildGeminiEnvelope({
        proposedSnippet: [
          "import React from 'react';",
          'export function Ordm01Screen() {',
          '  return (',
          '    <form>',
          "      <input id='CUSTEML' name='CUSTEML' type='text' maxLength={30} />",
          "      <input id='ORDDATE' name='ORDDATE' type='date' maxLength={8} />",
          '    </form>',
          '  );',
          '}',
        ].join('\n'),
        explanation: 'Switch ORDDATE input to type=date.',
        patchSummary: 'Replace text input with date input',
      });
    const validPreview = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/findings/${findingId}/ai-suggestions`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: {} },
    );
    expect(validPreview.status).toBe(201);
    expect(validPreview.body.status).toBe('PENDING_REVIEW');
    const validId = String(validPreview.body.id);

    // Check TTL expiresAt persisted on suggestion
    const savedDoc = await connection
      .collection('ai_fix_suggestions')
      .findOne({ _id: new Types.ObjectId(validId) });
    expect(savedDoc?.expiresAt).toBeInstanceOf(Date);

    // Validate -> VALIDATED
    const passedValidate = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${validId}/validate`,
      'POST',
      { token: staffToken, org: orgId.toString() },
    );
    expect(passedValidate.status).toBe(201);
    expect(passedValidate.body.status).toBe('VALIDATED');
    expect((passedValidate.body.buildReport as { passed: boolean }).passed).toBe(true);

    // Unconfirmed apply -> 400
    const unconfirmedApply = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${validId}/apply`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: { confirmApply: false } },
    );
    expect(unconfirmedApply.status).toBe(400);

    // Confirmed apply -> APPROVED_APPLIED & new resultReference
    const confirmedApply = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${validId}/apply`,
      'POST',
      { token: staffToken, org: orgId.toString(), body: { confirmApply: true } },
    );
    expect(confirmedApply.status).toBe(201);
    expect(confirmedApply.body.status).toBe('APPROVED_APPLIED');
    expect(confirmedApply.body.previousResultReference).toBe(resRef);
    expect(confirmedApply.body.appliedResultReference).not.toBe(resRef);

    const jobAfterApply = await connection.collection('conversion_jobs').findOne({ _id: managedJobId });
    expect(jobAfterApply?.resultReference).toBe(confirmedApply.body.appliedResultReference);

    // Submit quality review ACCEPTED on updated result
    const qrRes = await api(
      `/projects/${managedProjectId}/conversions/${managedJobId}/quality-review`,
      'PATCH',
      {
        token: ownerToken,
        org: orgId.toString(),
        body: { status: 'ACCEPTED', reviewNote: 'Verified post-AI fix' },
      },
    );
    expect(qrRes.status).toBe(200);

    // Rollback -> restores exact previousResultReference
    const rollbackRes = await api(
      `/projects/${managedProjectId}/validation-runs/${runId}/ai-suggestions/${validId}/rollback`,
      'POST',
      { token: staffToken, org: orgId.toString() },
    );
    expect(rollbackRes.status).toBe(201);
    expect(rollbackRes.body.status).toBe('STALE');

    const jobAfterRollback = await connection.collection('conversion_jobs').findOne({ _id: managedJobId });
    expect(jobAfterRollback?.resultReference).toBe(resRef);

    // Inspect audit_logs -> metadata-only, zero code snippets
    const allAudits = await connection.collection('audit_logs').find({}).toArray();
    const auditSerialized = JSON.stringify(allAudits);
    expect(auditSerialized).not.toContain('Ordm01Screen');
    expect(auditSerialized).not.toContain('ORDDATE');
  });

  it('rejects stale suggestions after artifact edit and enforces per-organization rate limit (429)', async () => {
    const ownerToken = signFor(ownerUser, ownerSession);
    const { runId, findingId } = await seedBmsArtifacts(projectId, bmsJobId);

    nextGeminiResponder = () =>
      buildGeminiEnvelope({
        proposedSnippet: [
          "import React from 'react';",
          'export function Ordm01Screen() {',
          '  return (',
          '    <form>',
          "      <input id='CUSTEML' name='CUSTEML' type='text' maxLength={30} />",
          "      <input id='ORDDATE' name='ORDDATE' type='date' maxLength={8} />",
          '    </form>',
          '  );',
          '}',
        ].join('\n'),
        explanation: 'Switch input to date',
        patchSummary: 'Date field fix',
      });

    const preview = await api(
      `/projects/${projectId}/validation-runs/${runId}/findings/${findingId}/ai-suggestions`,
      'POST',
      { token: ownerToken, org: orgId.toString(), body: {} },
    );
    expect(preview.status).toBe(201);
    const sid = String(preview.body.id);

    await api(
      `/projects/${projectId}/validation-runs/${runId}/ai-suggestions/${sid}/validate`,
      'POST',
      { token: ownerToken, org: orgId.toString() },
    );

    // Mutate live deliverable out-of-band before apply
    const modifiedRef = await storage.writeFiles('synthetic-bms-edited', [
      {
        relativePath: 'src/screens/Ordm01Screen.tsx',
        content: Buffer.from("export function Ordm01Screen() { return <input name='CHANGED' />; }", 'utf8'),
      },
    ]);
    await connection
      .collection('conversion_jobs')
      .updateOne({ _id: bmsJobId }, { $set: { resultReference: modifiedRef } });

    const staleApply = await api(
      `/projects/${projectId}/validation-runs/${runId}/ai-suggestions/${sid}/apply`,
      'POST',
      { token: ownerToken, org: orgId.toString(), body: { confirmApply: true } },
    );
    expect(staleApply.status).toBe(409);
    expect(staleApply.body.code).toBe('AI_SUGGESTION_STALE');

    // Enforce AI_RATE_LIMIT_MAX_PER_MIN=3 across gateway calls
    configOverrides = { AI_RATE_LIMIT_MAX_PER_MIN: 3 };
    let hit429 = false;
    for (let i = 0; i < 6; i += 1) {
      const r = await api(
        `/projects/${projectId}/validation-runs/${runId}/findings/${findingId}/ai-suggestions`,
        'POST',
        { token: ownerToken, org: orgId.toString(), body: {} },
      );
      if (r.status === 429) {
        hit429 = true;
        expect(r.body.code).toBe('AI_RATE_LIMIT_EXCEEDED');
        break;
      }
    }
    expect(hit429).toBe(true);
    const rateAudit = await connection
      .collection('audit_logs')
      .findOne({ action: 'AI_RATE_LIMIT_BLOCKED' });
    expect(rateAudit).toBeTruthy();
  });
});
