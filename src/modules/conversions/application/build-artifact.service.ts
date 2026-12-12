import { ContractBillingService } from '../../crm/application/contract-billing.service';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { createHash, randomUUID } from 'crypto';
import { Model } from 'mongoose';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import type { ExportConfiguration } from '../domain/export.types';
import {
  BuildArtifact,
  BuildArtifactDocument,
  BuildArtifactStatus,
} from '../infrastructure/build-artifact.schema';
import { ArtifactBuilderService } from './artifact-builder.service';
import {
  computeBuildFingerprint,
  READY_TO_RUN_TEMPLATE_VERSION,
  sanitizeBuildLogs,
} from './build-fingerprint.util';
import { ExportCodeService } from './export-code.service';

export const BUILD_ARTIFACT_DISPATCHER = Symbol('BUILD_ARTIFACT_DISPATCHER');

export interface BuildArtifactDispatcher {
  enqueue(artifactId: string, organizationId: string, projectId: string): Promise<void>;
}

export type UiBuildStatus =
  | 'BUILD_NOT_EXECUTED'
  | 'QUEUED'
  | 'BUILDING'
  | 'ARTIFACT_READY'
  | 'ARTIFACT_OUTDATED'
  | 'BUILD_FAILED'
  | 'CANCELLED';

export interface BuildStatusResponse {
  readyToRunEnabled: boolean;
  supported: boolean;
  unsupportedReason?: string;
  uiStatus: UiBuildStatus;
  currentFingerprint: string;
  sourceSnapshotHash: string;
  artifact?: {
    artifactId: string;
    artifactType: string;
    status: BuildArtifactStatus;
    fingerprint: string;
    checksumSha256?: string;
    sizeBytes?: number;
    durationMs?: number;
    exitCode?: number;
    failureReason?: string;
    buildLogs?: string;
    frameworkTarget: string;
    toolchainVersion: string;
    createdAt: Date;
    completedAt?: Date;
  };
}

@Injectable()
export class BuildArtifactService {
  private readonly logger = new Logger(BuildArtifactService.name);
  private readonly retentionDays: number;
  private readonly maxArtifactsPerOrg: number;
  private readonly inFlightSnapshots = new Map<
    string,
    {
      config: ExportConfiguration;
      userId: string;
      organizationHeader?: string;
      projectId: string;
    }
  >();

  constructor(
    @InjectModel(BuildArtifact.name) private readonly artifactModel: Model<BuildArtifactDocument>,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly exportCodeService: ExportCodeService,
    private readonly artifactBuilder: ArtifactBuilderService,
    private readonly config: ConfigService,
    @Optional()
    @Inject(BUILD_ARTIFACT_DISPATCHER)
    private readonly dispatcher?: BuildArtifactDispatcher,
    @Optional() private readonly contractBilling?: ContractBillingService,
  ) {
    this.retentionDays = Number(this.config.get<number>('ARTIFACT_RETENTION_DAYS') ?? 30);
    this.maxArtifactsPerOrg = Number(this.config.get<number>('MAX_ARTIFACTS_PER_ORG') ?? 50);
  }

  isReadyToRunEnabled(): boolean {
    const raw = this.config.get<boolean | string>('READY_TO_RUN_ENABLED');
    if (raw === false || raw === 'false') return false;
    return true;
  }

  assertNotPartnerRole(userRoles?: string[]): void {
    if (!userRoles || userRoles.length === 0) return;
    const normalized = userRoles.map((r) => String(r).toUpperCase());
    if (normalized.includes('PARTNER') || normalized.includes('PARTNER_USER')) {
      throw new ForbiddenException({
        code: 'PARTNER_BUILD_FORBIDDEN',
        message: 'Partner accounts cannot trigger Ready-to-Run builds or ad-hoc exports.',
      });
    }
  }

  private toArtifactView(doc: BuildArtifactDocument) {
    return {
      artifactId: doc.artifactId,
      artifactType: doc.artifactType,
      status: doc.status,
      fingerprint: doc.fingerprint,
      checksumSha256: doc.checksumSha256,
      sizeBytes: doc.sizeBytes,
      durationMs: doc.durationMs,
      exitCode: doc.exitCode,
      failureReason: doc.failureReason,
      buildLogs: doc.buildLogs,
      frameworkTarget: doc.frameworkTarget,
      toolchainVersion: doc.toolchainVersion,
      createdAt: doc.createdAt,
      completedAt: doc.completedAt,
    };
  }

  private async computeSnapshotFingerprint(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
  ) {
    const snapshot = await this.exportCodeService.prepareExportSnapshot(
      userId,
      organizationHeader,
      projectId,
      config,
    );
    const toolchainVersion = this.artifactBuilder.getToolchainVersion(
      snapshot.artifactType,
      config.frameworkTarget,
    );
    const publicBuildConfig: Record<string, string> = {};
    if (snapshot.artifactType === 'REACT_DIST' && config.publicApiBaseUrl) {
      publicBuildConfig.VITE_API_BASE_URL = config.publicApiBaseUrl.trim();
    }

    const { fingerprint, sourceSnapshotHash } = computeBuildFingerprint({
      organizationId: snapshot.organizationId,
      projectId,
      artifactType: snapshot.artifactType,
      frameworkTarget: config.frameworkTarget,
      outputOption: config.outputOption,
      stylingOption: config.stylingOption,
      includeTypeScriptStrict: config.includeTypeScriptStrict,
      includeUnitTests: config.includeUnitTests,
      includeMigratedData: Boolean(config.includeMigratedData),
      conversionResultRefs: snapshot.conversionResultRefs,
      fileTree: snapshot.fileTree,
      toolchainVersion,
      templateVersion: READY_TO_RUN_TEMPLATE_VERSION,
      publicBuildConfig,
    });

    const convertedCount = snapshot.screens.filter((s) => s.files.length > 0).length;
    const hasMixed =
      snapshot.screens.some((s) => s.language === 'java' && s.files.length > 0) &&
      snapshot.screens.some((s) => s.language !== 'java' && s.files.length > 0);
    const unsupportedReason =
      convertedCount === 0
        ? 'No completed conversion results are available to build.'
        : hasMixed
          ? 'Mixed Java and React screens in a single bundle do not support Ready-to-Run build.'
          : snapshot.artifactType === 'JAVA_JAR' && config.outputOption !== 'scaffold'
            ? 'Java Ready-to-Run requires the Spring Boot scaffold output option.'
            : undefined;

    return {
      snapshot,
      toolchainVersion,
      publicBuildConfig,
      fingerprint,
      sourceSnapshotHash,
      supported: !unsupportedReason,
      unsupportedReason,
    };
  }

  async getBuildStatus(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
  ): Promise<BuildStatusResponse> {
    const computed = await this.computeSnapshotFingerprint(
      userId,
      organizationHeader,
      projectId,
      config,
    );
    const readyToRunEnabled = this.isReadyToRunEnabled();

    const exactMatch = await this.artifactModel
      .findOne({
        organizationId: computed.snapshot.organizationId,
        projectId,
        fingerprint: computed.fingerprint,
      })
      .sort({ createdAt: -1 })
      .exec();

    if (exactMatch) {
      let uiStatus: UiBuildStatus = 'BUILD_NOT_EXECUTED';
      if (exactMatch.status === 'QUEUED') uiStatus = 'QUEUED';
      else if (exactMatch.status === 'BUILDING') uiStatus = 'BUILDING';
      else if (exactMatch.status === 'COMPLETED') uiStatus = 'ARTIFACT_READY';
      else if (exactMatch.status === 'FAILED') uiStatus = 'BUILD_FAILED';
      else if (exactMatch.status === 'CANCELLED') uiStatus = 'CANCELLED';

      return {
        readyToRunEnabled,
        supported: computed.supported,
        unsupportedReason: computed.unsupportedReason,
        uiStatus,
        currentFingerprint: computed.fingerprint,
        sourceSnapshotHash: computed.sourceSnapshotHash,
        artifact: this.toArtifactView(exactMatch),
      };
    }

    const latestCompleted = await this.artifactModel
      .findOne({
        organizationId: computed.snapshot.organizationId,
        projectId,
        status: 'COMPLETED',
      })
      .sort({ completedAt: -1, createdAt: -1 })
      .exec();

    if (latestCompleted) {
      return {
        readyToRunEnabled,
        supported: computed.supported,
        unsupportedReason: computed.unsupportedReason,
        uiStatus: 'ARTIFACT_OUTDATED',
        currentFingerprint: computed.fingerprint,
        sourceSnapshotHash: computed.sourceSnapshotHash,
        artifact: this.toArtifactView(latestCompleted),
      };
    }

    return {
      readyToRunEnabled,
      supported: computed.supported,
      unsupportedReason: computed.unsupportedReason,
      uiStatus: 'BUILD_NOT_EXECUTED',
      currentFingerprint: computed.fingerprint,
      sourceSnapshotHash: computed.sourceSnapshotHash,
    };
  }

  async triggerBuild(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
    userRoles?: string[],
  ): Promise<BuildStatusResponse & { cacheHit: boolean; deduplicated: boolean }> {
    this.assertNotPartnerRole(userRoles);
    if (!this.isReadyToRunEnabled()) {
      throw new ServiceUnavailableException({
        code: 'READY_TO_RUN_DISABLED',
        message: 'Ready-to-Run build is currently disabled by platform configuration. Use Source Code Export.',
      });
    }

    const computed = await this.computeSnapshotFingerprint(
      userId,
      organizationHeader,
      projectId,
      config,
    );
    if (!computed.supported) {
      throw new ConflictException({
        code: 'READY_TO_RUN_UNSUPPORTED',
        message: computed.unsupportedReason || 'This project configuration does not support Ready-to-Run build.',
      });
    }

    const orgId = computed.snapshot.organizationId;

    await this.contractBilling?.assertProjectAction(projectId, orgId, 'BUILD_REQUEST');

    // 1. Cache Hit: reuse valid COMPLETED artifact with identical fingerprint
    const existingReady = await this.artifactModel
      .findOne({
        organizationId: orgId,
        projectId,
        fingerprint: computed.fingerprint,
        status: 'COMPLETED',
      })
      .sort({ completedAt: -1 })
      .exec();

    if (existingReady && (await this.verifyArtifactIntegrity(existingReady))) {
      existingReady.lastAccessedAt = new Date();
      await existingReady.save().catch(() => undefined);
      return {
        readyToRunEnabled: true,
        supported: true,
        uiStatus: 'ARTIFACT_READY',
        currentFingerprint: computed.fingerprint,
        sourceSnapshotHash: computed.sourceSnapshotHash,
        artifact: this.toArtifactView(existingReady),
        cacheHit: true,
        deduplicated: false,
      };
    }

    // 2. Duplicate Build Protection: join in-flight QUEUED/BUILDING job for same fingerprint
    const inFlight = await this.artifactModel
      .findOne({
        organizationId: orgId,
        projectId,
        fingerprint: computed.fingerprint,
        status: { $in: ['QUEUED', 'BUILDING'] },
      })
      .sort({ createdAt: -1 })
      .exec();

    if (inFlight) {
      return {
        readyToRunEnabled: true,
        supported: true,
        uiStatus: inFlight.status === 'BUILDING' ? 'BUILDING' : 'QUEUED',
        currentFingerprint: computed.fingerprint,
        sourceSnapshotHash: computed.sourceSnapshotHash,
        artifact: this.toArtifactView(inFlight),
        cacheHit: false,
        deduplicated: true,
      };
    }

    // 3. Organization quota check
    const activeCount = await this.artifactModel.countDocuments({
      organizationId: orgId,
      status: { $in: ['QUEUED', 'BUILDING', 'COMPLETED'] },
    });
    if (activeCount >= this.maxArtifactsPerOrg) {
      throw new ConflictException({
        code: 'ARTIFACT_QUOTA_EXCEEDED',
        message: `Organization artifact quota (${this.maxArtifactsPerOrg}) reached. Clean up unused artifacts before building.`,
      });
    }

    // 4. Create new QUEUED build job
    const artifactId = randomUUID();
    const expiresAt = new Date(Date.now() + this.retentionDays * 24 * 60 * 60 * 1000);
    const created = await this.artifactModel.create({
      artifactId,
      organizationId: orgId,
      projectId,
      requestedBy: userId,
      artifactType: computed.snapshot.artifactType,
      fingerprint: computed.fingerprint,
      status: 'QUEUED',
      sourceSnapshotHash: computed.sourceSnapshotHash,
      conversionResultRefs: computed.snapshot.conversionResultRefs,
      frameworkTarget: config.frameworkTarget,
      buildProfile: `${config.outputOption}:${config.stylingOption}`,
      toolchainVersion: computed.toolchainVersion,
      templateVersion: READY_TO_RUN_TEMPLATE_VERSION,
      publicBuildConfig: computed.publicBuildConfig,
      referencedByBundleIds: [],
      expiresAt,
    });

    this.inFlightSnapshots.set(artifactId, {
      config,
      userId,
      organizationHeader,
      projectId,
    });

    if (this.dispatcher) {
      try {
        await this.dispatcher.enqueue(artifactId, orgId, projectId);
      } catch (err) {
        this.logger.warn(
          `Build queue unavailable for artifact ${artifactId}, running bounded inline build: ${(err as Error).message}`,
        );
        void this.executeBuild(artifactId);
      }
    } else {
      void this.executeBuild(artifactId);
    }

    return {
      readyToRunEnabled: true,
      supported: true,
      uiStatus: 'QUEUED',
      currentFingerprint: computed.fingerprint,
      sourceSnapshotHash: computed.sourceSnapshotHash,
      artifact: this.toArtifactView(created),
      cacheHit: false,
      deduplicated: false,
    };
  }

  async executeBuild(artifactId: string): Promise<void> {
    const doc = await this.artifactModel.findOne({ artifactId }).exec();
    if (!doc) return;
    if (doc.status === 'CANCELLED' || doc.status === 'COMPLETED') return;

    doc.status = 'BUILDING';
    await doc.save();

    const snapshotMeta = this.inFlightSnapshots.get(artifactId);
    const buildConfig: ExportConfiguration = snapshotMeta?.config ?? {
      projectId: doc.projectId,
      outputOption: (doc.buildProfile.split(':')[0] as ExportConfiguration['outputOption']) || 'scaffold',
      frameworkTarget: doc.frameworkTarget as ExportConfiguration['frameworkTarget'],
      stylingOption: (doc.buildProfile.split(':')[1] as ExportConfiguration['stylingOption']) || 'tailwind',
      includeTypeScriptStrict: true,
      includeUnitTests: false,
      includeStorybook: false,
      includeDocumentation: true,
      selectedScreenIds: doc.conversionResultRefs.map((r) => r.split(':')[0]).filter(Boolean),
      publicApiBaseUrl: doc.publicBuildConfig?.VITE_API_BASE_URL,
    };

    try {
      const snapshot = await this.exportCodeService.prepareExportSnapshot(
        snapshotMeta?.userId ?? doc.requestedBy,
        snapshotMeta?.organizationHeader ?? doc.organizationId,
        doc.projectId,
        buildConfig,
      );

      const result = await this.artifactBuilder.buildArtifact({
        artifactId: doc.artifactId,
        organizationId: doc.organizationId,
        projectId: doc.projectId,
        artifactType: doc.artifactType,
        fileTree: snapshot.fileTree,
        includeUnitTests: buildConfig.includeUnitTests,
        publicBuildConfig: doc.publicBuildConfig ?? {},
        isCancelled: async () => {
          const latest = await this.artifactModel.findOne({ artifactId }).select('status').exec();
          return latest?.status === 'CANCELLED';
        },
      });

      doc.storageKey = result.storageKey;
      doc.checksumSha256 = result.checksumSha256;
      doc.sizeBytes = result.sizeBytes;
      doc.durationMs = result.durationMs;
      doc.exitCode = result.exitCode;
      doc.buildLogs = result.logs;
      doc.status = 'COMPLETED';
      doc.completedAt = new Date();
      doc.lastAccessedAt = new Date();
      doc.failureReason = undefined;
      await doc.save();
    } catch (err: any) {
      const latest = await this.artifactModel.findOne({ artifactId }).exec();
      if (latest && latest.status === 'CANCELLED') {
        return;
      }
      doc.status = err?.cancelled ? 'CANCELLED' : 'FAILED';
      doc.exitCode = typeof err?.exitCode === 'number' ? err.exitCode : 1;
      doc.failureReason = sanitizeBuildLogs(err?.message || 'Build failed', 1000);
      if (err?.buildLogs) {
        doc.buildLogs = err.buildLogs;
      }
      doc.completedAt = new Date();
      await doc.save();
    } finally {
      this.inFlightSnapshots.delete(artifactId);
    }
  }

  async cancelBuild(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    artifactId: string,
    userRoles?: string[],
  ) {
    this.assertNotPartnerRole(userRoles);
    const doc = await this.artifactModel.findOne({ artifactId, projectId }).exec();
    if (!doc) {
      throw new NotFoundException(`Build artifact ${artifactId} not found`);
    }
    if (organizationHeader && doc.organizationId !== organizationHeader) {
      throw new NotFoundException(`Build artifact ${artifactId} not found`);
    }
    if (doc.status === 'QUEUED' || doc.status === 'BUILDING') {
      doc.status = 'CANCELLED';
      doc.failureReason = 'Cancelled by user';
      doc.completedAt = new Date();
      await doc.save();
    }
    return this.toArtifactView(doc);
  }

  async listProjectBuilds(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
  ) {
    const query: Record<string, unknown> = { projectId };
    if (organizationHeader) {
      query.organizationId = organizationHeader;
    }
    const docs = await this.artifactModel
      .find(query)
      .sort({ createdAt: -1 })
      .limit(20)
      .exec();
    return docs.map((d) => this.toArtifactView(d));
  }

  async generateReadyToRunZip(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
    userRoles?: string[],
  ): Promise<{ buffer: Buffer; filename: string; artifactId: string; checksumSha256: string }> {
    this.assertNotPartnerRole(userRoles);
    if (!this.isReadyToRunEnabled()) {
      throw new ServiceUnavailableException({
        code: 'READY_TO_RUN_DISABLED',
        message: 'Ready-to-Run export is disabled; please use Source Code export.',
      });
    }

    const computed = await this.computeSnapshotFingerprint(
      userId,
      organizationHeader,
      projectId,
      config,
    );

    const artifact = await this.artifactModel
      .findOne({
        organizationId: computed.snapshot.organizationId,
        projectId,
        fingerprint: computed.fingerprint,
        status: 'COMPLETED',
      })
      .sort({ completedAt: -1 })
      .exec();

    if (!artifact || !artifact.storageKey) {
      throw new ConflictException({
        code: 'ARTIFACT_NOT_READY',
        message: 'No up-to-date Ready-to-Run artifact exists for the current source. Trigger Build Application first.',
      });
    }

    const files = await this.storage.readFiles(artifact.storageKey);
    const storedFile = files[0];
    if (!storedFile) {
      throw new ConflictException({
        code: 'ARTIFACT_STORAGE_MISSING',
        message: 'Stored build artifact is missing. Please rebuild the application.',
      });
    }

    const actualHash = createHash('sha256').update(storedFile.content).digest('hex');
    if (artifact.checksumSha256 && actualHash !== artifact.checksumSha256) {
      throw new ConflictException({
        code: 'ARTIFACT_CHECKSUM_MISMATCH',
        message: 'Stored artifact failed checksum verification. Please rebuild the application.',
      });
    }

    artifact.lastAccessedAt = new Date();
    await artifact.save().catch(() => undefined);

    const readyTree = await this.exportCodeService.applyReadyToRunOverlay(
      computed.snapshot.fileTree,
      artifact.artifactType,
      storedFile.content,
      config,
    );
    const buffer = await this.exportCodeService.zipFileTree(readyTree);
    const safeName = computed.snapshot.projectName.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const filename = config.includeMigratedData
      ? `${safeName}-ready-to-run-and-data.zip`
      : `${safeName}-ready-to-run.zip`;

    return {
      buffer,
      filename,
      artifactId: artifact.artifactId,
      checksumSha256: actualHash,
    };
  }

  private async verifyArtifactIntegrity(artifact: BuildArtifactDocument): Promise<boolean> {
    if (!artifact.storageKey) return false;
    try {
      const files = await this.storage.readFiles(artifact.storageKey);
      const first = files[0];
      if (!first) return false;
      if (artifact.checksumSha256) {
        const digest = createHash('sha256').update(first.content).digest('hex');
        return digest === artifact.checksumSha256;
      }
      return true;
    } catch {
      return false;
    }
  }

  async failStaleBuilds(maxAgeMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const res = await this.artifactModel.updateMany(
      { status: 'BUILDING', updatedAt: { $lt: cutoff } },
      {
        $set: {
          status: 'FAILED',
          failureReason: 'Build worker restarted or timed out before completion.',
          completedAt: new Date(),
        },
      },
    );
    return res.modifiedCount ?? 0;
  }

  async cleanupExpiredArtifacts(options: { dryRun?: boolean } = {}): Promise<{
    candidates: number;
    deleted: number;
  }> {
    const now = new Date();
    const expired = await this.artifactModel
      .find({
        expiresAt: { $lt: now },
        status: { $in: ['COMPLETED', 'FAILED', 'CANCELLED'] },
        referencedByBundleIds: { $size: 0 },
      })
      .limit(100)
      .exec();

    if (options.dryRun) {
      return { candidates: expired.length, deleted: 0 };
    }

    let deleted = 0;
    for (const item of expired) {
      await this.artifactModel.deleteOne({ _id: item._id }).exec();
      deleted++;
    }
    return { candidates: expired.length, deleted };
  }
}
