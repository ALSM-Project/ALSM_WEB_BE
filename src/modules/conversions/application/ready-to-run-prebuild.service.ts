import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRepository,
  ConversionJobStatus,
} from '../domain/conversion-job.types';
import type { ExportConfiguration } from '../domain/export.types';
import { SCREEN_REPOSITORY, ScreenRepository, ScreenStatus } from '../../screens/domain/screen.types';
import { ProjectService } from '../../projects/application/project.service';
import { BuildArtifactService } from './build-artifact.service';

export interface PrebuildTrigger {
  projectId: string;
  organizationId: string;
  createdBy?: string;
}

/**
 * Starts a Ready-to-Run build in the background once a project's conversions settle, so the
 * Export page usually finds the JAR (or dist bundle) already built.
 *
 * The build uses the Export page's default options (Scaffold, Java 17 / React 19, no unit
 * tests, every completed screen). Its fingerprint then matches what the page asks for, and
 * because the fingerprint ignores docs and migrated data (Option A/B), it stays a cache hit
 * when the user only changes those. Other choices (e.g. Java 21) simply build on demand.
 *
 * Conversions finish one screen at a time, so each completion only (re)arms a per-project
 * timer; the build starts when the timer fires and no job of the project is still queued or
 * running. Builds go through BuildArtifactService.triggerBuild, which reuses a cached or
 * in-flight build and enforces quota and contract checks; the build worker runs them with
 * BUILD_WORKER_CONCURRENCY (default 1), which bounds server load.
 */
@Injectable()
export class ReadyToRunPrebuildService implements OnModuleDestroy {
  private readonly logger = new Logger(ReadyToRunPrebuildService.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly enabled: boolean;
  private readonly delayMs: number;

  constructor(
    private readonly config: ConfigService,
    private readonly buildArtifacts: BuildArtifactService,
    private readonly projects: ProjectService,
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly jobs: ConversionJobRepository,
    @Inject(SCREEN_REPOSITORY) private readonly screens: ScreenRepository,
  ) {
    const raw = this.config.get<boolean | string>('READY_TO_RUN_AUTO_PREBUILD');
    this.enabled = !(raw === false || raw === 'false');
    this.delayMs = Number(this.config.get<number>('READY_TO_RUN_PREBUILD_DELAY_MS') ?? 20_000);
  }

  /** Called after a conversion job completes. Never throws: a prebuild is only an optimization. */
  schedule(trigger: PrebuildTrigger): void {
    if (!this.enabled || !trigger.createdBy) return;
    const key = `${trigger.organizationId}:${trigger.projectId}`;
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.run(trigger).catch((err: unknown) => {
        this.logger.warn(`Ready-to-Run prebuild skipped for project ${trigger.projectId}: ${String(err)}`);
      });
    }, this.delayMs);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  onModuleDestroy(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Exposed for tests; normal callers use schedule(). */
  async run(trigger: PrebuildTrigger): Promise<'started' | 'reused' | 'rescheduled' | 'skipped'> {
    if (!trigger.createdBy || !this.buildArtifacts.isReadyToRunEnabled()) return 'skipped';

    const jobs = await this.jobs.listByProject(trigger.projectId, trigger.organizationId);
    const stillRunning = jobs.some(
      (job) => job.status === ConversionJobStatus.QUEUED || job.status === ConversionJobStatus.PROCESSING,
    );
    if (stillRunning) {
      this.schedule(trigger);
      return 'rescheduled';
    }

    const screens = await this.screens.listByProject(trigger.projectId, trigger.organizationId);
    const completedIds = screens.filter((s) => s.status === ScreenStatus.COMPLETED).map((s) => s.id);
    if (completedIds.length === 0) return 'skipped';

    const project = await this.projects.getForOrganization(trigger.projectId, trigger.organizationId);
    const isJava = jobs.some(
      (job) => job.status === ConversionJobStatus.COMPLETED && job.toolVersion === 'tool2java',
    );

    // Must stay in step with the Export page defaults (ExportCodePage.tsx exportConfig).
    const config: ExportConfiguration = {
      projectId: trigger.projectId,
      projectName: project.name || 'Acme Modernization',
      outputOption: 'scaffold',
      frameworkTarget: isJava ? 'java-17' : 'react-19',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: true,
      includeUnitTests: false,
      includeStorybook: false,
      includeDocumentation: true,
      selectedScreenIds: completedIds,
    };

    const status = await this.buildArtifacts.getBuildStatus(
      trigger.createdBy,
      trigger.organizationId,
      trigger.projectId,
      config,
    );
    if (!status.supported) return 'skipped';
    if (status.uiStatus === 'ARTIFACT_READY' || status.uiStatus === 'QUEUED' || status.uiStatus === 'BUILDING') {
      return 'reused';
    }

    const result = await this.buildArtifacts.triggerBuild(
      trigger.createdBy,
      trigger.organizationId,
      trigger.projectId,
      config,
    );
    this.logger.log(
      `Ready-to-Run prebuild for project ${trigger.projectId}: ${result.cacheHit ? 'cache hit' : result.deduplicated ? 'joined in-flight build' : 'queued'}`,
    );
    return result.cacheHit || result.deduplicated ? 'reused' : 'started';
  }
}
