import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UnrecoverableError } from 'bullmq';
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import * as os from 'os';
import * as path from 'path';
import { mapFilesConcurrently } from '../../../shared/utils/map-files-concurrently';
import { CobolSourceSnapshot } from './cobol-source-snapshot';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { ConversionEngineInput, ConversionEngineOutput } from '../domain/conversion-job.types';
import {
  ERROR_LOG_REPOSITORY,
  ErrorLogRepository,
  ErrorLogSeverity,
  ErrorLogStatus,
} from '../domain/error-log.types';
import { CopybookDependencyBlockedError } from '../domain/copybook-dependency-blocked.error';
import { findCopybookBlockers, normalizeCopyName } from '../domain/copybook-dependency-resolver';
import { SCREEN_REPOSITORY, ScreenRepository } from '../../screens/domain/screen.types';
import { runConversionTool } from './conversion-tool-runner.util';
import { CobolWarmJvmPool } from './cobol-warm-jvm-pool';
import { normalizeBundle } from './cics-source-normalizer';
import { sanitizeJavaSource } from '../application/spring-boot-scaffold';

interface ParsedToolError {
  fileName: string;
  message: string;
  lineNumber: number;
}

/** Package of the converted jobs: <base>.jobs.<program>, the one the export scans. */
const BATCH_BASE_PACKAGE = 'jp.co.alsm.batch';

/** The parts of the tool's conversion_report.json read here. */
interface ConversionReport {
  converted?: number;
  failed?: number;
  succeeded?: { programId: string; file: string; outputDirectory: string; javaFiles: number }[];
  failures?: { programId: string; file?: string; line?: number; reason?: string }[];
}

/**
 * Shells out to tool2java's built jar (com.res.cobol.Main) in project mode. No COBOL parser logic is
 * reimplemented here. The tool exits 0 when it ran, even if some programs failed: success and
 * failure per program come from its conversion_report.json, and the job fails only when nothing
 * was converted.
 */
@Injectable()
export class CobolJavaConversionAdapter implements OnModuleDestroy {
  private readonly logger = new Logger(CobolJavaConversionAdapter.name);
  private warmPool?: CobolWarmJvmPool;
  private jarDigestCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

  private async getJarDigest(jarPath: string): Promise<string> {
    const stat = await fs.promises.stat(jarPath);
    const cached = this.jarDigestCache.get(jarPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.sha256;
    }
    const sha256 = createHash('sha256').update(await fs.promises.readFile(jarPath)).digest('hex');
    this.jarDigestCache.set(jarPath, { mtimeMs: stat.mtimeMs, size: stat.size, sha256 });
    return sha256;
  }

  constructor(
    private readonly config: ConfigService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(ERROR_LOG_REPOSITORY) private readonly errorLogs: ErrorLogRepository,
    @Inject(SCREEN_REPOSITORY) private readonly screens: ScreenRepository,
    @Optional() private readonly sourceSnapshot?: CobolSourceSnapshot,
  ) {}

  onModuleDestroy(): void {
    this.warmPool?.shutdown();
  }

  private getWarmPool(jarPath: string): CobolWarmJvmPool | null {
    const enabled = String(this.config.get('ALSM_TOOL_WARM_JVM') ?? 'true').toLowerCase() !== 'false';
    if (!enabled) return null;
    if (!this.warmPool) {
      const javaExecutable = this.config.get<string>('JAVA_EXECUTABLE') || 'java';
      const configuredPool = Number(this.config.get('ALSM_TOOL_WARM_POOL_SIZE'));
      const workerConcurrency = Number(this.config.get('CONVERSION_WORKER_CONCURRENCY')) || 2;
      const poolSize =
        Number.isFinite(configuredPool) && configuredPool > 0
          ? configuredPool
          : Math.min(4, Math.max(1, Math.trunc(workerConcurrency)));
      this.warmPool = new CobolWarmJvmPool(javaExecutable, jarPath, poolSize);
    }
    return this.warmPool;
  }

  async runWarmVerify(
    jarPath: string,
    projectDir: string,
    outDir: string,
    only: string[],
    timeoutMs = 45_000,
  ): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean } | null> {
    const warmPool = this.getWarmPool(jarPath);
    if (!warmPool) return null;
    return warmPool.runBatch({
      projectDir,
      outDir,
      basePackage: 'jp.co.alsm.batch',
      only,
      verify: false,
      timeoutMs,
    });
  }

  async execute(input: ConversionEngineInput): Promise<ConversionEngineOutput> {
    if (input.sourceSnapshotReference) {
      const result = (await this.executeBatch([input])).get(input.conversionJobId);
      if (result instanceof Error) throw result;
      if (!result) throw new Error('COBOL engine did not return the retried program');
      return result;
    }
    if (!input.inputReference) {
      throw new UnrecoverableError(
        'COBOL conversion requires an uploaded source (inputReference is missing)',
      );
    }

    let ownProgram: string | undefined;
    if (input.screenId) {
      const screen = await this.screens.findById(input.screenId, input.organizationId);
      ownProgram = screen?.name;
      // Re-derive blockers from the stored tree rather than trusting the stored flag alone:
      // screens analyzed before system copybooks (DFH*/CMQ*) were recognized still carry
      // BLOCKED purely because of those, and should convert without a re-upload.
      let blockers =
        screen?.dependencyStatus === 'BLOCKED'
          ? findCopybookBlockers(screen.dependencies ?? [])
          : [];
      if (blockers.length > 0) {
        const projectSourcesDir = this.storage.resolvePath(`sources/${input.projectId}`);
        if (fs.existsSync(projectSourcesDir)) {
          const allNames = new Set<string>();
          const scanNames = (dir: string) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
              if (ent.isDirectory()) scanNames(path.join(dir, ent.name));
              else if (ent.isFile()) allNames.add(normalizeCopyName(ent.name));
            }
          };
          scanNames(projectSourcesDir);
          const remaining = blockers.filter((b) => {
            const match = b.match(/'([^']+)'/);
            const name = match ? normalizeCopyName(match[1]) : '';
            return !allNames.has(name);
          });
          if (remaining.length === 0) {
            blockers = [];
          } else {
            blockers = remaining;
          }
        }
      }
      if (blockers.length > 0) {
        throw new CopybookDependencyBlockedError(
          `Blocked by unresolved copybook dependencies: ${blockers.join(' | ')}`,
        );
      }
    }

    const jarPath = this.resolveJar();

    const projectSourcesDir = this.storage.resolvePath(`sources/${input.projectId}`);
    const sourceDir = fs.existsSync(projectSourcesDir)
      ? projectSourcesDir
      : this.storage.resolvePath(input.inputReference);
    // Each job gets its own working directory: the tool writes a hard-coded temp file
    // ($temporary.file) into its CWD, so concurrent jobs must never share one.
    const jobWorkDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-conversion-'));
    const outDir = path.join(jobWorkDir, 'out');
    await fs.promises.mkdir(outDir, { recursive: true });
    const timeoutMs = this.config.get<number>('CONVERSION_TOOL_TIMEOUT_MS') ?? 120000;
    const javaExecutable = this.config.get<string>('JAVA_EXECUTABLE') || 'java';

    try {
      const toolSourceDir = await this.prepareSources(sourceDir, path.join(jobWorkDir, 'src'));
      await this.copyToolConfig(jarPath, jobWorkDir);
      // Project mode: the whole bundle is indexed first (every copybook found wherever it sits),
      // then each program is converted into <outDir>/src/main/java/jp/co/alsm/batch/jobs/<program>/;
      // a program that cannot be converted gets a stub, and conversion_report.json says why.
      const args = [
        '-XX:+TieredCompilation',
        '-XX:TieredStopAtLevel=1',
        '-Xms128m',
        '-Xmx512m',
        '-jar',
        jarPath,
        '-project',
        toolSourceDir,
        '-odir',
        outDir,
        '-basePackage',
        BATCH_BASE_PACKAGE,
        '-scaffold',
      ];
      // The whole bundle is still indexed (copybooks, called programs), but only this screen's
      // program is translated: converting all of them in every job took over a minute each and
      // ran past the tool timeout once several jobs ran side by side.
      if (ownProgram) args.push('-only', ownProgram);
      const encoding = this.config.get<string>('CONVERSION_SOURCE_ENCODING');
      if (encoding) args.push('-encoding', encoding);
      // The build check (mvn compile of the result, stubbing what does not compile) needs Maven
      // on this machine and takes minutes on a large bundle, so it is opt-in.
      const verify = String(this.config.get('CONVERSION_VERIFY_BUILD') ?? '').toLowerCase() === 'true';
      if (!verify) {
        args.push('-noverify');
      }
      const warmPool = ownProgram && fs.existsSync(jarPath) ? this.getWarmPool(jarPath) : null;
      const warmResult =
        warmPool && ownProgram
          ? await warmPool.runBatch({
              projectDir: toolSourceDir,
              outDir,
              basePackage: BATCH_BASE_PACKAGE,
              only: [ownProgram],
              verify,
              encoding: encoding || '',
              timeoutMs,
            })
          : null;
      const result =
        warmResult ?? (await runConversionTool(javaExecutable, args, { cwd: jobWorkDir, timeoutMs }));
      if (result.timedOut) {
        throw new Error(`tool2java timed out after ${timeoutMs}ms`);
      }

      const toolOutput = () =>
        [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n').slice(0, 2000);
      const report = await this.readReport(outDir);
      if (report && report.converted === 0 && (report.failures?.length ?? 0) > 0) {
        await this.recordFailures(input, report.failures ?? []);
        throw new UnrecoverableError(
          `No program could be converted: ${(report.failures ?? [])
            .map((f) => `${f.programId}: ${f.reason}`)
            .join('; ')
            .slice(0, 2000)}`,
        );
      }

      // Only the converted programs are kept: the export adds the runtime, the launcher and the
      // Maven files itself, so the copies the tool writes next to them are left out.
      const javaRoot = path.join(outDir, 'src', 'main', 'java');
      const jobsDir = path.join(javaRoot, ...BATCH_BASE_PACKAGE.split('.'), 'jobs');
      const generatedFiles = await this.listJavaFiles(jobsDir);
      if (generatedFiles.length === 0) {
        throw new UnrecoverableError(`No Java files were generated. Tool output: ${toolOutput()}`);
      }

      if (report) await this.recordFailures(input, report.failures ?? []);
      else await this.recordParseErrors(input, result.stdout);

      const files = await Promise.all(
        generatedFiles.map(async (absolutePath) => {
          const raw = await fs.promises.readFile(absolutePath, 'utf8');
          const sanitized = absolutePath.endsWith('.java') ? sanitizeJavaSource(raw) : raw;
          return {
            relativePath: path.relative(javaRoot, absolutePath).split(path.sep).join('/'),
            content: Buffer.from(sanitized, 'utf8'),
          };
        }),
      );
      for (const reportFile of ['conversion_report.json', 'conversion_report.md']) {
        try {
          files.push({
            relativePath: reportFile,
            content: await fs.promises.readFile(path.join(outDir, reportFile)),
          });
        } catch {
          // an older tool writes no report
        }
      }
      const resultReference = await this.storage.writeFiles(
        `results/${input.projectId}/${input.conversionJobId}`,
        files,
      );
      return { resultReference, toolVersion: 'tool2java' };
    } finally {
      if (path.dirname(path.resolve(jobWorkDir)) === path.resolve(os.tmpdir())) {
        await fs.promises
          .rm(jobWorkDir, { recursive: true, force: true })
          .catch((error: unknown) => {
            this.logger.warn(`Failed to clean up workspace ${jobWorkDir}: ${String(error)}`);
          });
      } else {
        this.logger.error('Refused to clean up an unsafe conversion workspace');
      }
    }
  }

  async executeBatch(
    inputs: ConversionEngineInput[],
  ): Promise<Map<string, ConversionEngineOutput | Error>> {
    const output = new Map<string, ConversionEngineOutput | Error>();
    if (!inputs.length) return output;
    const { organizationId, projectId, sourceSnapshotReference } = inputs[0];
    if (
      !this.sourceSnapshot ||
      !sourceSnapshotReference ||
      inputs.some(
        (input) =>
          input.organizationId !== organizationId ||
          input.projectId !== projectId ||
          input.sourceSnapshotReference !== sourceSnapshotReference ||
          input.conversionType !== inputs[0].conversionType,
      )
    ) {
      throw new Error('Incompatible source snapshots in COBOL conversion batch');
    }
    const jarPath = this.resolveJar();
    const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-conversion-'));
    const outDir = path.join(workDir, 'out');
    const sourceDir = path.join(workDir, 'src');
    try {
      const encoding = this.config.get<string>('CONVERSION_SOURCE_ENCODING') || '';
      const verify =
        String(this.config.get('CONVERSION_VERIFY_BUILD') ?? '').toLowerCase() === 'true';
      await this.copyToolConfig(jarPath, workDir);
      const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
      const [jarVersion, toolConfig] = await Promise.all([
        this.getJarDigest(jarPath),
        fs.promises.readFile(path.join(workDir, 'Config.properties')).catch(() => Buffer.alloc(0)),
      ]);
      const sources = await this.sourceSnapshot.prepare(
        organizationId,
        projectId,
        sourceSnapshotReference,
        [jarVersion, digest(toolConfig), encoding, String(verify), BATCH_BASE_PACKAGE],
        sourceDir,
      );
      const availableNames = new Set(
        [...sources].map((file) => normalizeCopyName(path.posix.basename(file))),
      );
      const selected = new Map<string, ConversionEngineInput[]>();
      const prefix = 'sources/' + projectId + '/';
      const resolvedScreens = await Promise.all(
        inputs.map((input) =>
          input.screenId ? this.screens.findById(input.screenId, organizationId) : Promise.resolve(null),
        ),
      );
      for (let i = 0; i < inputs.length; i++) {
        const input = inputs[i];
        const screen = resolvedScreens[i];
        const reference = input.inputReference;
        if (
          !screen ||
          screen.projectId !== projectId ||
          !reference?.startsWith(prefix) ||
          !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(reference.slice(prefix.length)) ||
          !screen.name ||
          /[\\/:,]/.test(screen.name)
        ) {
          output.set(
            input.conversionJobId,
            new Error('COBOL job source does not belong to the queued project'),
          );
          continue;
        }
        const sourceFile = reference.slice(prefix.length) + '/' + screen.name;
        if (!sources.has(sourceFile)) {
          output.set(
            input.conversionJobId,
            new Error('COBOL program is missing from the queued source snapshot'),
          );
          continue;
        }
        const blockers =
          screen.dependencyStatus === 'BLOCKED'
            ? findCopybookBlockers(screen.dependencies ?? []).filter((blocker) => {
                const match = blocker.match(/'([^']+)'/);
                return !match || !availableNames.has(normalizeCopyName(match[1]));
              })
            : [];
        if (blockers.length) {
          output.set(
            input.conversionJobId,
            new CopybookDependencyBlockedError(
              'Blocked by unresolved copybook dependencies: ' + blockers.join(' | '),
            ),
          );
          continue;
        }
        const jobs = selected.get(sourceFile) ?? [];
        jobs.push(input);
        selected.set(sourceFile, jobs);
      }
      if (!selected.size) return output;

      const args = [
        '-XX:+TieredCompilation',
        '-XX:TieredStopAtLevel=1',
        '-Xms128m',
        '-Xmx512m',
        '-jar',
        jarPath,
        '-project',
        sourceDir,
        '-odir',
        outDir,
        '-basePackage',
        BATCH_BASE_PACKAGE,
        '-only',
        [...selected.keys()].join(','),
        verify ? '-scaffold' : '-noverify',
      ];
      if (encoding) args.push('-encoding', encoding);
      const timeoutMs =
        (this.config.get<number>('CONVERSION_TOOL_TIMEOUT_MS') ?? 120_000) +
        (selected.size - 1) * (this.config.get<number>('COBOL_BATCH_PROGRAM_TIMEOUT_MS') ?? 5_000);
      const warmPool = this.getWarmPool(jarPath);
      const warmResult = warmPool
        ? await warmPool.runBatch({
            projectDir: sourceDir,
            outDir,
            basePackage: BATCH_BASE_PACKAGE,
            only: [...selected.keys()],
            verify,
            encoding,
            timeoutMs,
          })
        : null;
      const result =
        warmResult ??
        (await runConversionTool(
          this.config.get<string>('JAVA_EXECUTABLE') || 'java',
          args,
          {
            cwd: workDir,
            timeoutMs,
          },
        ));
      if (result.timedOut || result.code !== 0) {
        const problem = new Error(
          result.timedOut
            ? 'COBOL batch process timed out after ' + timeoutMs + 'ms'
            : 'COBOL batch process did not complete (exit ' + result.code + ')',
        );
        for (const jobs of selected.values()) {
          for (const input of jobs) output.set(input.conversionJobId, problem);
        }
        return output;
      }
      const report = await this.readReport(outDir);
      if (!report || !Array.isArray(report.succeeded) || !Array.isArray(report.failures)) {
        throw new Error('COBOL batch engine did not produce a supported conversion report');
      }
      const publishTasks: Promise<void>[] = [];
      for (const [sourceFile, jobs] of selected) {
        const failures = report.failures.filter((item) => item.file === sourceFile);
        const succeeded = report.succeeded.filter((item) => item.file === sourceFile);
        for (const input of jobs) {
          publishTasks.push(
            (async () => {
              try {
                if (failures.length) {
                  await this.recordFailures(input, failures);
                  throw new UnrecoverableError(
                    'COBOL translation failed: ' +
                      failures
                        .map(({ programId, reason }) => programId + ': ' + reason)
                        .join(' | ')
                        .slice(0, 1800),
                  );
                }
                if (succeeded.length !== 1)
                  throw new UnrecoverableError(
                    'COBOL program did not resolve uniquely in the project index',
                  );
                output.set(
                  input.conversionJobId,
                  await this.publishProgram(outDir, input, succeeded[0]),
                );
              } catch (error) {
                output.set(
                  input.conversionJobId,
                  error instanceof Error ? error : new Error('COBOL result publication failed'),
                );
              }
            })(),
          );
        }
      }
      await Promise.all(publishTasks);
      return output;
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch((error: unknown) => {
        this.logger.warn('Failed to clean up COBOL batch workspace: ' + String(error));
      });
    }
  }

  private async publishProgram(
    outDir: string,
    input: ConversionEngineInput,
    result: NonNullable<ConversionReport['succeeded']>[number],
  ): Promise<ConversionEngineOutput> {
    const jobsPath = 'src/main/java/' + BATCH_BASE_PACKAGE.replace(/\./g, '/') + '/jobs/';
    const directory = result.outputDirectory;
    const folder =
      typeof directory === 'string' && directory.startsWith(jobsPath)
        ? directory.slice(jobsPath.length)
        : '';
    if (
      !/^[a-z0-9_]+$/.test(folder) ||
      folder !== result.programId.toLowerCase().replace(/[^a-z0-9_]/g, '')
    ) {
      throw new Error('COBOL engine reported an invalid program output folder');
    }
    const artifacts = await this.listJavaFiles(path.join(outDir, directory));
    if (!artifacts.length || artifacts.length !== result.javaFiles) {
      throw new Error('COBOL program output does not match the conversion report');
    }
    const javaRoot = path.join(outDir, 'src', 'main', 'java');
    const files = await mapFilesConcurrently(artifacts, async (file) => ({
      relativePath: path.relative(javaRoot, file).split(path.sep).join('/'),
      content: Buffer.from(sanitizeJavaSource(await fs.promises.readFile(file, 'utf8'))),
    }));
    for (const report of ['conversion_report.json', 'conversion_report.md']) {
      files.push({
        relativePath: report,
        content: await fs.promises.readFile(path.join(outDir, 'program-reports', folder, report)),
      });
    }
    const resultReference = await this.storage.writeFiles(
      'results/' + input.projectId + '/' + input.conversionJobId,
      files,
    );
    return { resultReference, toolVersion: 'tool2java' };
  }

  private resolveJar(): string {
    let jarPath = this.config.get<string>('TOOL2JAVA_JAR_PATH');
    if (jarPath) {
      jarPath = path.isAbsolute(jarPath) ? jarPath : path.resolve(process.cwd(), jarPath);
    } else {
      const candidatePaths = [
        path.resolve(process.cwd(), '../ALSM_TOOL_BE/target/akaBatch-1.0.jar'),
        path.resolve(process.cwd(), '../ALSM_TOOL/tool2java/target/akaBatch-1.0.jar'),
      ];
      for (const candidate of candidatePaths) {
        if (fs.existsSync(candidate)) {
          jarPath = candidate;
          break;
        }
      }
      if (!jarPath) {
        throw new Error(
          'TOOL2JAVA_JAR_PATH is not configured and neither ../ALSM_TOOL_BE/target/akaBatch-1.0.jar nor ../ALSM_TOOL/tool2java/target/akaBatch-1.0.jar was found',
        );
      }
    }

    return jarPath;
  }

  /**
   * Copies the uploaded bundle into the job workspace and rewrites EXEC CICS blocks (plus a
   * few other constructs) into the dialect tool2java can parse, adding stand-ins for the
   * IBM system copybooks (DFHAID, DFHBMSCA, EIB) next to every program. The stored upload
   * is never modified. If normalization itself fails, the original sources are used so the
   * job behaves exactly as before.
   */
  /**
   * Passes the original COBOL sources directly to tool2java (akaBatch-1.0.jar), whose
   * unified CicsNormalizer handles CICS command preservation, copybook stubs, and source
   * normalization in a single pass without double-normalization.
   */
  private async prepareSources(sourceDir: string, _targetDir: string): Promise<string> {
    return sourceDir;
  }

  private async listFilesRecursive(root: string, prefix = ''): Promise<string[]> {
    const entries = await fs.promises.readdir(path.join(root, prefix), { withFileTypes: true });
    const result: string[] = [];
    for (const entry of entries) {
      const relative = path.join(prefix, entry.name);
      if (entry.isDirectory()) result.push(...(await this.listFilesRecursive(root, relative)));
      else if (entry.isFile()) result.push(relative);
    }
    return result;
  }

  /**
   * The tool reads Config.properties (package names, data model format) from its working
   * directory, and every job runs in its own temp directory. Copy the tool's own file next to
   * the jar (or one level up, where a source checkout keeps it) into the job directory.
   */
  private async copyToolConfig(jarPath: string, jobWorkDir: string): Promise<void> {
    const jarDir = path.dirname(jarPath);
    for (const candidate of [
      path.join(jarDir, 'Config.properties'),
      path.join(jarDir, '..', 'Config.properties'),
    ]) {
      try {
        await fs.promises.copyFile(candidate, path.join(jobWorkDir, 'Config.properties'));
        return;
      } catch {
        // not there - try the next location
      }
    }
    this.logger.warn(
      `No Config.properties found next to ${jarPath}; the tool will use its defaults`,
    );
  }

  private async listJavaFiles(dir: string): Promise<string[]> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await this.listJavaFiles(fullPath)));
      } else if (entry.name.toLowerCase().endsWith('.java')) {
        files.push(fullPath);
      }
    }
    return files;
  }

  private async readReport(outDir: string): Promise<ConversionReport | undefined> {
    try {
      return JSON.parse(
        await fs.promises.readFile(path.join(outDir, 'conversion_report.json'), 'utf8'),
      ) as ConversionReport;
    } catch {
      return undefined;
    }
  }

  /** One ErrorLogRecord per program the tool could not convert (it wrote a stub for it). */
  private async recordFailures(
    input: ConversionEngineInput,
    failures: NonNullable<ConversionReport['failures']>,
  ): Promise<void> {
    await this.recordErrors(
      input,
      failures.map((failure) => ({
        fileName: path.basename(failure.file ?? failure.programId),
        message: `${failure.programId}: ${failure.reason ?? 'not converted'}`,
        lineNumber: failure.line && failure.line > 0 ? failure.line : 0,
      })),
    );
  }

  /** Best-effort: the bundle is converted as a whole in one run, so a single
   * job's stdout can contain parse errors for programs that have nothing to do with the
   * screen actually being converted. Logging one of those must never fail the whole job —
   * a schema/DB issue while writing one ErrorLogRecord previously crashed conversions for
   * completely unrelated, otherwise-successful screens. */
  private async recordParseErrors(input: ConversionEngineInput, stdout: string): Promise<void> {
    await this.recordErrors(input, this.parseToolErrors(stdout));
  }

  private async recordErrors(
    input: ConversionEngineInput,
    errors: ParsedToolError[],
  ): Promise<void> {
    for (const error of errors) {
      try {
        await this.errorLogs.create({
          projectId: input.projectId,
          organizationId: input.organizationId,
          screenName: input.screenId ?? error.fileName,
          errorCode: 'COBOL_TRANSLATION_FAILED',
          severity: ErrorLogSeverity.ERROR,
          status: ErrorLogStatus.UNRESOLVED,
          lineNumber: error.lineNumber,
          offendingCode: error.fileName,
          suggestedPatch: {
            // tool2java's own compiler errors have no "suggested fix" the way an AI-assisted
            // patch would — these fields exist for that other use case and are required by
            // the shared ErrorLog schema, so they get a clear placeholder here instead of ''
            // (Mongoose's required validator rejects an empty string too).
            offendingLine: 'N/A',
            suggestedLine: 'N/A',
            reason:
              error.message.slice(0, 500) ||
              'tool2java could not translate this file — manual review required.',
          },
        });
      } catch (logError) {
        this.logger.warn(`Failed to record parse error for ${error.fileName}: ${String(logError)}`);
      }
    }
  }

  /** Best-effort parse of tool2java's human-oriented console log — this tool has no structured error output. */
  private parseToolErrors(stdout: string): ParsedToolError[] {
    const blocks = stdout.split(/(?=Parsing Cobol started for: )/g);
    const errors: ParsedToolError[] = [];
    for (const block of blocks) {
      const fileMatch = block.match(/Parsing Cobol started for:\s*(.+)/);
      if (!fileMatch) continue;
      const hasError = /ParseException|Errors encountered|Exception/i.test(block);
      if (!hasError) continue;
      const lineMatch = block.match(/at line (\d+)/i);
      errors.push({
        fileName: path.basename(fileMatch[1].trim()),
        message: block.trim(),
        lineNumber: lineMatch ? Number(lineMatch[1]) : 0,
      });
    }
    return errors;
  }
}
