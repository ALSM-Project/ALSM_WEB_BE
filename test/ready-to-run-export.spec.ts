import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import * as JSZip from 'jszip';
import { BuildArtifactService } from '../src/modules/conversions/application/build-artifact.service';
import {
  computeBuildFingerprint,
  sanitizeBuildLogs,
} from '../src/modules/conversions/application/build-fingerprint.util';
import { ExportCodeService } from '../src/modules/conversions/application/export-code.service';
import type { ExportConfiguration, ExportFileItem } from '../src/modules/conversions/domain/export.types';

function makeConfig(overrides: Partial<ExportConfiguration> = {}): ExportConfiguration {
  return {
    projectId: 'proj-1',
    projectName: 'Demo App',
    outputOption: 'scaffold',
    frameworkTarget: 'java-17',
    stylingOption: 'tailwind',
    includeTypeScriptStrict: true,
    includeUnitTests: true,
    includeStorybook: false,
    includeDocumentation: true,
    selectedScreenIds: ['scr-1'],
    ...overrides,
  };
}

function makeInMemoryArtifactModel() {
  const docs = new Map<string, any>();
  return {
    docs,
    findOne: jest.fn((query: Record<string, any>) => ({
      sort: jest.fn(() => ({
        select: jest.fn(() => ({
          exec: async () => {
            for (const d of docs.values()) {
              if (query.artifactId && d.artifactId !== query.artifactId) continue;
              return d;
            }
            return null;
          },
        })),
        exec: async () => {
          const matches = [...docs.values()].filter((d) => {
            if (query.organizationId && d.organizationId !== query.organizationId) return false;
            if (query.projectId && d.projectId !== query.projectId) return false;
            if (query.fingerprint && d.fingerprint !== query.fingerprint) return false;
            if (query.artifactId && d.artifactId !== query.artifactId) return false;
            if (query.status) {
              if (typeof query.status === 'string' && d.status !== query.status) return false;
              if (query.status.$in && !query.status.$in.includes(d.status)) return false;
            }
            return true;
          });
          return matches[matches.length - 1] ?? null;
        },
      })),
      exec: async () => {
        for (const d of docs.values()) {
          if (query.artifactId && d.artifactId !== query.artifactId) continue;
          if (query.projectId && d.projectId !== query.projectId) continue;
          return d;
        }
        return null;
      },
      select: jest.fn(() => ({
        exec: async () => docs.get(query.artifactId) ?? null,
      })),
    })),
    find: jest.fn((query: Record<string, any>) => ({
      sort: jest.fn(() => ({
        limit: jest.fn(() => ({
          exec: async () =>
            [...docs.values()].filter((d) => (!query.projectId || d.projectId === query.projectId)),
        })),
      })),
      limit: jest.fn(() => ({
        exec: async () =>
          [...docs.values()].filter((d) => {
            if (query.expiresAt?.$lt && !(d.expiresAt < query.expiresAt.$lt)) return false;
            if (query.status?.$in && !query.status.$in.includes(d.status)) return false;
            if (query.referencedByBundleIds?.$size === 0 && d.referencedByBundleIds.length !== 0) return false;
            return true;
          }),
      })),
    })),
    countDocuments: jest.fn(async (query: Record<string, any>) => {
      return [...docs.values()].filter(
        (d) =>
          d.organizationId === query.organizationId &&
          (!query.status?.$in || query.status.$in.includes(d.status)),
      ).length;
    }),
    create: jest.fn(async (doc: any) => {
      const saved: any = {
        ...doc,
        createdAt: new Date(),
        updatedAt: new Date(),
        save: jest.fn(async () => saved),
      };
      docs.set(doc.artifactId, saved);
      return saved;
    }),
    updateMany: jest.fn(async () => ({ modifiedCount: 0 })),
    deleteOne: jest.fn((query: Record<string, any>) => ({
      exec: async () => {
        for (const [k, v] of docs.entries()) {
          if (v._id === query._id) docs.delete(k);
        }
        return { deletedCount: 1 };
      },
    })),
  };
}

describe('Ready-to-Run Export & Artifact Reuse', () => {
  it('computes deterministic SHA-256 fingerprint and invalidates on source or VITE_API_BASE_URL change', () => {
    const baseTree: ExportFileItem[] = [
      {
        path: 'project-root',
        name: 'demo-app',
        size: 'Root',
        type: 'dir',
        children: [
          { path: 'src/App.tsx', name: 'App.tsx', size: '1 KB', type: 'file', content: 'export default function App() { return null; }' },
          { path: 'package.json', name: 'package.json', size: '1 KB', type: 'file', content: '{"name":"demo"}' },
        ],
      },
    ];

    const fp1 = computeBuildFingerprint({
      organizationId: 'org-1',
      projectId: 'proj-1',
      artifactType: 'REACT_DIST',
      frameworkTarget: 'react-19',
      outputOption: 'scaffold',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: true,
      includeUnitTests: true,
      includeMigratedData: false,
      conversionResultRefs: ['scr-1:job-1:ref-1'],
      fileTree: baseTree,
      toolchainVersion: 'node-v22/react-19',
      publicBuildConfig: { VITE_API_BASE_URL: 'https://api.a.example' },
    });

    const fpSame = computeBuildFingerprint({
      organizationId: 'org-1',
      projectId: 'proj-1',
      artifactType: 'REACT_DIST',
      frameworkTarget: 'react-19',
      outputOption: 'scaffold',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: true,
      includeUnitTests: true,
      includeMigratedData: false,
      conversionResultRefs: ['scr-1:job-1:ref-1'],
      fileTree: baseTree,
      toolchainVersion: 'node-v22/react-19',
      publicBuildConfig: { VITE_API_BASE_URL: 'https://api.a.example' },
    });
    expect(fp1.fingerprint).toBe(fpSame.fingerprint);

    const fpChangedApi = computeBuildFingerprint({
      organizationId: 'org-1',
      projectId: 'proj-1',
      artifactType: 'REACT_DIST',
      frameworkTarget: 'react-19',
      outputOption: 'scaffold',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: true,
      includeUnitTests: true,
      includeMigratedData: false,
      conversionResultRefs: ['scr-1:job-1:ref-1'],
      fileTree: baseTree,
      toolchainVersion: 'node-v22/react-19',
      publicBuildConfig: { VITE_API_BASE_URL: 'https://api.b.example' },
    });
    expect(fpChangedApi.fingerprint).not.toBe(fp1.fingerprint);
  });

  it('reuses valid COMPLETED artifact (cache hit) and prevents duplicate in-flight builds', async () => {
    const model = makeInMemoryArtifactModel();
    const storedFiles = new Map<string, Buffer>();
    const storage = {
      writeFiles: jest.fn(async (_scope: string, files: any[]) => {
        const key = `artifacts/${files[0].relativePath}`;
        storedFiles.set(key, files[0].content);
        return key;
      }),
      readFiles: jest.fn(async (key: string) => {
        const buf = storedFiles.get(key);
        return buf ? [{ relativePath: 'application.jar', content: buf }] : [];
      }),
      resolvePath: jest.fn((ref: string) => ref),
    };

    const exportCodeService = {
      prepareExportSnapshot: jest.fn(async () => ({
        organizationId: 'org-1',
        projectName: 'Demo',
        screens: [{ screenId: 'scr-1', componentName: 'Demo', files: [{ relativePath: 'Demo.java', content: 'class Demo {}' }], language: 'java' }],
        fileTree: [{ path: 'pom.xml', name: 'pom.xml', size: '1 KB', type: 'file', content: '<project/>' }],
        artifactType: 'JAVA_JAR',
        conversionResultRefs: ['scr-1:job-1:ref-1'],
      })),
      applyReadyToRunOverlay: jest.fn(async (tree) => tree),
      zipFileTree: jest.fn(async () => Buffer.from('zip')),
    };

    const jarBuf = Buffer.from('fake-executable-jar-bytes');
    const artifactBuilder = {
      getToolchainVersion: jest.fn(() => 'maven-3.9/java-17'),
      buildArtifact: jest.fn(async () => {
        const storageKey = await storage.writeFiles('org/org-1/project/proj-1/artifacts', [
          { relativePath: 'application.jar', content: jarBuf },
        ]);
        const { createHash } = await import('crypto');
        return {
          storageKey,
          checksumSha256: createHash('sha256').update(jarBuf).digest('hex'),
          sizeBytes: jarBuf.length,
          durationMs: 1200,
          exitCode: 0,
          logs: 'BUILD SUCCESS',
        };
      }),
    };

    const dispatcher = { enqueue: jest.fn(async () => undefined) };
    const configService = { get: jest.fn((k: string) => (k === 'READY_TO_RUN_ENABLED' ? true : undefined)) };

    const service = new BuildArtifactService(
      model as any,
      storage as any,
      exportCodeService as any,
      artifactBuilder as any,
      configService as any,
      dispatcher as any,
    );

    const cfg = makeConfig();
    const first = await service.triggerBuild('user-1', 'org-1', 'proj-1', cfg, ['USER']);
    expect(first.uiStatus).toBe('QUEUED');
    expect(first.cacheHit).toBe(false);
    expect(dispatcher.enqueue).toHaveBeenCalledTimes(1);

    // Duplicate build request while QUEUED returns same artifact without enqueueing again
    const dup = await service.triggerBuild('user-2', 'org-1', 'proj-1', cfg, ['USER']);
    expect(dup.deduplicated).toBe(true);
    expect(dup.artifact?.artifactId).toBe(first.artifact?.artifactId);
    expect(dispatcher.enqueue).toHaveBeenCalledTimes(1);

    // Execute build -> COMPLETED
    await service.executeBuild(first.artifact!.artifactId);
    const hit = await service.triggerBuild('user-1', 'org-1', 'proj-1', cfg, ['USER']);
    expect(hit.cacheHit).toBe(true);
    expect(hit.uiStatus).toBe('ARTIFACT_READY');
    expect(artifactBuilder.buildArtifact).toHaveBeenCalledTimes(1);
  });

  it('denies Partner roles from triggering builds and honors READY_TO_RUN_ENABLED=false', async () => {
    const model = makeInMemoryArtifactModel();
    const configDisabled = { get: jest.fn((k: string) => (k === 'READY_TO_RUN_ENABLED' ? false : undefined)) };
    const service = new BuildArtifactService(
      model as any,
      {} as any,
      {} as any,
      {} as any,
      configDisabled as any,
    );

    await expect(
      service.triggerBuild('partner-1', 'org-1', 'proj-1', makeConfig(), ['PARTNER']),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      service.triggerBuild('user-1', 'org-1', 'proj-1', makeConfig(), ['USER']),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('produces valid Java and React Ready-to-Run overlays without build steps in runtime Dockerfile', async () => {
    const exportService = new ExportCodeService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    // Java overlay
    const javaTree: ExportFileItem[] = [
      {
        path: 'project-root',
        name: 'cobol-app',
        size: 'Root',
        type: 'dir',
        children: [
          { path: 'Dockerfile', name: 'Dockerfile', size: '1 KB', type: 'file', content: 'RUN ./mvnw clean package' },
          { path: 'README.md', name: 'README.md', size: '1 KB', type: 'file', content: '# COBOL App\n' },
        ],
      },
    ];
    const javaReady = await exportService.applyReadyToRunOverlay(
      javaTree,
      'JAVA_JAR',
      Buffer.from('JAR_BYTES'),
      makeConfig({ frameworkTarget: 'java-21' }),
    );
    const javaZipBuf = await exportService.zipFileTree(javaReady);
    const javaZip = await JSZip.loadAsync(javaZipBuf);
    expect(javaZip.file('artifacts/application.jar')).toBeTruthy();
    expect(javaZip.file('Dockerfile.source')).toBeTruthy();
    const javaRuntimeDocker = await javaZip.file('Dockerfile')!.async('string');
    expect(javaRuntimeDocker).toContain('COPY --chown=app:app artifacts/application.jar /app/app.jar');
    expect(javaRuntimeDocker).not.toContain('mvnw');

    // React overlay
    const distZip = new JSZip();
    distZip.file('index.html', '<html><body>OK</body></html>');
    distZip.file('assets/index.js', 'console.log("ok")');
    const distBuf = await distZip.generateAsync({ type: 'nodebuffer' });

    const reactTree: ExportFileItem[] = [
      {
        path: 'project-root',
        name: 'react-app',
        size: 'Root',
        type: 'dir',
        children: [
          { path: 'package.json', name: 'package.json', size: '1 KB', type: 'file', content: '{}' },
          { path: 'README.md', name: 'README.md', size: '1 KB', type: 'file', content: '# React App\n' },
        ],
      },
    ];
    const reactReady = await exportService.applyReadyToRunOverlay(
      reactTree,
      'REACT_DIST',
      distBuf,
      makeConfig({ frameworkTarget: 'react-19', publicApiBaseUrl: 'http://localhost:3000/api/v1' }),
    );
    const reactZipBuf = await exportService.zipFileTree(reactReady);
    const reactZip = await JSZip.loadAsync(reactZipBuf);
    expect(reactZip.file('dist/index.html')).toBeTruthy();
    expect(reactZip.file('dist/assets/index.js')).toBeTruthy();
    expect(reactZip.file('nginx.conf')).toBeTruthy();
    expect(reactZip.file('docker-compose.yml')).toBeTruthy();
    expect(reactZip.file('Dockerfile.source')).toBeTruthy();
    const reactRuntimeDocker = await reactZip.file('Dockerfile')!.async('string');
    expect(reactRuntimeDocker).toContain('FROM nginx:1.27-alpine');
    expect(reactRuntimeDocker).not.toMatch(/^\s*RUN\s+.*npm\s+(ci|install|run\s+build)/m);
  });

  it('protects artifacts referenced by published bundles during cleanup and redacts secrets in logs', async () => {
    const model = makeInMemoryArtifactModel();
    const past = new Date(Date.now() - 86_400_000);
    model.docs.set('art-protected', {
      _id: '1',
      artifactId: 'art-protected',
      status: 'COMPLETED',
      referencedByBundleIds: ['bundle-1'],
      expiresAt: past,
    });
    model.docs.set('art-orphan', {
      _id: '2',
      artifactId: 'art-orphan',
      status: 'COMPLETED',
      referencedByBundleIds: [],
      expiresAt: past,
    });

    const service = new BuildArtifactService(
      model as any,
      {} as any,
      {} as any,
      {} as any,
      { get: () => undefined } as any,
    );

    const dry = await service.cleanupExpiredArtifacts({ dryRun: true });
    expect(dry.candidates).toBe(1);
    expect(dry.deleted).toBe(0);

    const actual = await service.cleanupExpiredArtifacts({ dryRun: false });
    expect(actual.deleted).toBe(1);
    expect(model.docs.has('art-protected')).toBe(true);
    expect(model.docs.has('art-orphan')).toBe(false);

    const redacted = sanitizeBuildLogs('Connecting to mongodb+srv://user:pass@cluster.net/db Bearer secret.jwt.token');
    expect(redacted).not.toContain('user:pass');
    expect(redacted).not.toContain('secret.jwt.token');
  });

  it('throws ConflictException when Ready-to-Run ZIP is requested before building', async () => {
    const model = makeInMemoryArtifactModel();
    const service = new BuildArtifactService(
      model as any,
      {} as any,
      {
        prepareExportSnapshot: jest.fn(async () => ({
          organizationId: 'org-1',
          projectName: 'Demo',
          screens: [{ screenId: 'scr-1', componentName: 'Demo', files: [{ relativePath: 'Demo.java', content: 'class Demo {}' }], language: 'java' }],
          fileTree: [{ path: 'pom.xml', name: 'pom.xml', size: '1 KB', type: 'file', content: '<project/>' }],
          artifactType: 'JAVA_JAR',
          conversionResultRefs: ['scr-1:job-1:ref-1'],
        })),
      } as any,
      { getToolchainVersion: jest.fn(() => 'maven-3.9/java-17') } as any,
      { get: (k: string) => (k === 'READY_TO_RUN_ENABLED' ? true : undefined) } as any,
    );

    await expect(
      service.generateReadyToRunZip('user-1', 'org-1', 'proj-1', makeConfig(), ['USER']),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
