import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as JSZip from 'jszip';
import * as os from 'os';
import * as path from 'path';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import type { ExportFileItem } from '../domain/export.types';
import type { ArtifactType } from '../infrastructure/build-artifact.schema';
import { flattenExportFiles, sanitizeBuildLogs } from './build-fingerprint.util';

export interface ArtifactBuildRequest {
  artifactId: string;
  organizationId: string;
  projectId: string;
  artifactType: ArtifactType;
  fileTree: ExportFileItem[];
  includeUnitTests: boolean;
  publicBuildConfig: Record<string, string>;
  timeoutMs?: number;
  isCancelled?: () => Promise<boolean>;
}

export interface ArtifactBuildResult {
  storageKey: string;
  checksumSha256: string;
  sizeBytes: number;
  durationMs: number;
  exitCode: number;
  logs: string;
}

@Injectable()
export class ArtifactBuilderService {
  private readonly logger = new Logger(ArtifactBuilderService.name);
  private readonly defaultTimeoutMs: number;

  constructor(
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly config: ConfigService,
  ) {
    this.defaultTimeoutMs = Number(this.config.get<number>('BUILD_JOB_TIMEOUT_MS') ?? 300_000);
  }

  getToolchainVersion(artifactType: ArtifactType, frameworkTarget: string): string {
    if (artifactType === 'JAVA_JAR') {
      return `maven-3.9/${frameworkTarget}`;
    }
    return `node-${process.version}/${frameworkTarget}`;
  }

  async buildArtifact(req: ArtifactBuildRequest): Promise<ArtifactBuildResult> {
    const startedAt = Date.now();
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const workspaceDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-rtr-'));
    const logs: string[] = [];

    try {
      await this.materializeWorkspace(workspaceDir, req.fileTree);

      if (req.artifactType === 'JAVA_JAR') {
        const result = await this.buildJavaArtifact(workspaceDir, req, timeoutMs, logs);
        return { ...result, durationMs: Date.now() - startedAt };
      }

      const result = await this.buildReactArtifact(workspaceDir, req, timeoutMs, logs);
      return { ...result, durationMs: Date.now() - startedAt };
    } finally {
      await fs.promises.rm(workspaceDir, { recursive: true, force: true }).catch((err) => {
        this.logger.warn(`Failed to clean build workspace ${workspaceDir}: ${err?.message ?? err}`);
      });
    }
  }

  private async materializeWorkspace(workspaceDir: string, fileTree: ExportFileItem[]): Promise<void> {
    const files = flattenExportFiles(fileTree);
    const base = path.resolve(workspaceDir);

    for (const file of files) {
      const normalized = file.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!normalized || normalized.split('/').some((seg) => seg === '..' || seg === '.')) {
        throw new Error(`Unsafe relative path in export scaffold: ${file.path}`);
      }
      const targetPath = path.resolve(base, normalized);
      if (targetPath !== base && !targetPath.startsWith(base + path.sep)) {
        throw new Error(`Path traversal detected in build workspace: ${file.path}`);
      }
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.promises.writeFile(targetPath, file.content);
      if (normalized === 'mvnw' && process.platform !== 'win32') {
        await fs.promises.chmod(targetPath, 0o755).catch(() => undefined);
      }
    }
  }

  private async buildJavaArtifact(
    workspaceDir: string,
    req: ArtifactBuildRequest,
    timeoutMs: number,
    logs: string[],
  ): Promise<Omit<ArtifactBuildResult, 'durationMs'>> {
    const pomPath = path.join(workspaceDir, 'pom.xml');
    if (!fs.existsSync(pomPath)) {
      throw new Error('Java project scaffold is missing pom.xml; Ready-to-Run JAR build is not supported.');
    }

    const args = ['-B', '-ntp', 'clean', 'package'];
    if (!req.includeUnitTests) {
      args.push('-DskipTests');
    }

    const mvnCmd = process.platform === 'win32' ? 'mvn.cmd' : 'mvn';
    const env = this.buildSanitizedEnv();
    const { exitCode, output } = await this.runCommand(mvnCmd, args, workspaceDir, env, timeoutMs, req.isCancelled);
    logs.push(output);

    if (exitCode !== 0) {
      const err: any = new Error(`Maven package failed with exit code ${exitCode}`);
      err.exitCode = exitCode;
      err.buildLogs = sanitizeBuildLogs(logs.join('\n'));
      throw err;
    }

    const targetDir = path.join(workspaceDir, 'target');
    const targetEntries = fs.existsSync(targetDir) ? await fs.promises.readdir(targetDir) : [];
    const jarName = targetEntries.find((name) => name.endsWith('.jar') && !name.endsWith('.jar.original'));
    if (!jarName) {
      const err: any = new Error('Maven package completed without producing a runnable JAR in target/.');
      err.exitCode = 1;
      err.buildLogs = sanitizeBuildLogs(logs.join('\n'));
      throw err;
    }

    const jarBuffer = await fs.promises.readFile(path.join(targetDir, jarName));
    await this.verifyExecutableJar(jarBuffer);

    const checksumSha256 = createHash('sha256').update(jarBuffer).digest('hex');
    const storageKey = await this.storage.writeFiles(
      `org/${req.organizationId}/project/${req.projectId}/artifacts`,
      [{ relativePath: 'application.jar', content: jarBuffer }],
    );

    return {
      storageKey,
      checksumSha256,
      sizeBytes: jarBuffer.length,
      exitCode: 0,
      logs: sanitizeBuildLogs(logs.join('\n')),
    };
  }

  private async verifyExecutableJar(jarBuffer: Buffer): Promise<void> {
    const archive = await JSZip.loadAsync(jarBuffer);
    const manifestEntry = archive.file('META-INF/MANIFEST.MF');
    const hasBootInf = Object.keys(archive.files).some((k) => k.startsWith('BOOT-INF/'));
    const manifestText = manifestEntry ? await manifestEntry.async('string') : '';
    const hasMainClass = /^Main-Class:\s*\S+/m.test(manifestText);
    if (!hasBootInf && !hasMainClass) {
      throw new Error('Generated JAR is not an executable Spring Boot archive (missing BOOT-INF and Main-Class).');
    }
  }

  private async buildReactArtifact(
    workspaceDir: string,
    req: ArtifactBuildRequest,
    timeoutMs: number,
    logs: string[],
  ): Promise<Omit<ArtifactBuildResult, 'durationMs'>> {
    const pkgPath = path.join(workspaceDir, 'package.json');
    const lockPath = path.join(workspaceDir, 'package-lock.json');
    if (!fs.existsSync(pkgPath) || !fs.existsSync(lockPath)) {
      throw new Error('React scaffold is missing package.json or package-lock.json; Ready-to-Run build is not supported.');
    }

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const env = this.buildSanitizedEnv(req.publicBuildConfig);

    const steps: Array<{ label: string; args: string[] }> = [
      { label: 'npm ci', args: ['ci', '--no-audit', '--no-fund'] },
      { label: 'tsc -b', args: ['exec', '--no', '--', 'tsc', '-b'] },
    ];
    if (req.includeUnitTests) {
      steps.push({ label: 'npm test', args: ['test', '--', '--run'] });
    }
    steps.push({ label: 'npm run build', args: ['run', 'build'] });

    for (const step of steps) {
      const { exitCode, output } = await this.runCommand(
        npmCmd,
        step.args,
        workspaceDir,
        env,
        timeoutMs,
        req.isCancelled,
      );
      logs.push(`=== ${step.label} ===\n${output}`);
      if (exitCode !== 0) {
        const err: any = new Error(`${step.label} failed with exit code ${exitCode}`);
        err.exitCode = exitCode;
        err.buildLogs = sanitizeBuildLogs(logs.join('\n'));
        throw err;
      }
    }

    const distDir = path.join(workspaceDir, 'dist');
    const indexHtml = path.join(distDir, 'index.html');
    if (!fs.existsSync(indexHtml)) {
      const err: any = new Error('React build completed without producing dist/index.html.');
      err.exitCode = 1;
      err.buildLogs = sanitizeBuildLogs(logs.join('\n'));
      throw err;
    }

    const distZip = new JSZip();
    await this.addDirectoryToZip(distDir, distDir, distZip);
    const distBuffer = await distZip.generateAsync({
      type: 'nodebuffer',
      platform: 'UNIX',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });

    const checksumSha256 = createHash('sha256').update(distBuffer).digest('hex');
    const storageKey = await this.storage.writeFiles(
      `org/${req.organizationId}/project/${req.projectId}/artifacts`,
      [{ relativePath: 'dist.zip', content: distBuffer }],
    );

    return {
      storageKey,
      checksumSha256,
      sizeBytes: distBuffer.length,
      exitCode: 0,
      logs: sanitizeBuildLogs(logs.join('\n')),
    };
  }

  private async addDirectoryToZip(rootDir: string, currentDir: string, zip: JSZip): Promise<void> {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlink detected inside build output: ${entry.name}`);
      }
      if (entry.isDirectory()) {
        await this.addDirectoryToZip(rootDir, fullPath, zip);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
        const data = await fs.promises.readFile(fullPath);
        zip.file(rel, data);
      }
    }
  }

  private buildSanitizedEnv(publicBuildConfig: Record<string, string> = {}): NodeJS.ProcessEnv {
    const allowKeys = [
      'PATH',
      'Path',
      'PATHEXT',
      'JAVA_HOME',
      'MAVEN_HOME',
      'M2_HOME',
      'HOME',
      'USERPROFILE',
      'TEMP',
      'TMP',
      'SystemRoot',
      'ComSpec',
      'APPDATA',
      'LOCALAPPDATA',
    ];
    const env: NodeJS.ProcessEnv = { CI: 'true' };
    for (const key of allowKeys) {
      if (process.env[key]) {
        env[key] = process.env[key];
      }
    }
    for (const [k, v] of Object.entries(publicBuildConfig)) {
      if (k.startsWith('VITE_') && typeof v === 'string') {
        env[k] = v;
      }
    }
    return env;
  }

  private runCommand(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    isCancelled?: () => Promise<boolean>,
  ): Promise<{ exitCode: number; output: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        env,
        shell: process.platform === 'win32',
        windowsHide: true,
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const maxOutputBytes = 256 * 1024;
      const appendChunk = (data: Buffer) => {
        if (totalBytes < maxOutputBytes) {
          chunks.push(data);
          totalBytes += data.length;
        }
      };

      child.stdout?.on('data', appendChunk);
      child.stderr?.on('data', appendChunk);

      let settled = false;
      const killTree = () => {
        if (child.pid && process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killTree();
          const err: any = new Error(`Build command timed out after ${timeoutMs}ms`);
          err.exitCode = 124;
          err.buildLogs = sanitizeBuildLogs(Buffer.concat(chunks).toString('utf8'));
          reject(err);
        }
      }, timeoutMs);

      const cancelPoll = isCancelled
        ? setInterval(() => {
            isCancelled()
              .then((cancelled) => {
                if (cancelled && !settled) {
                  settled = true;
                  clearTimeout(timer);
                  if (cancelPoll) clearInterval(cancelPoll);
                  killTree();
                  const err: any = new Error('Build cancelled by user');
                  err.cancelled = true;
                  err.exitCode = 130;
                  err.buildLogs = sanitizeBuildLogs(Buffer.concat(chunks).toString('utf8'));
                  reject(err);
                }
              })
              .catch(() => undefined);
          }, 1500)
        : null;

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (cancelPoll) clearInterval(cancelPoll);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (cancelPoll) clearInterval(cancelPoll);
          resolve({
            exitCode: code ?? 1,
            output: Buffer.concat(chunks).toString('utf8'),
          });
        }
      });
    });
  }
}
