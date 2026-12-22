import { Inject, Injectable, Optional, UnprocessableEntityException } from '@nestjs/common';
import type JSZipType from 'jszip';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const JSZip = require('jszip') as typeof JSZipType;
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { OrganizationContextService } from '../../organizations/application/organization-context.service';
import { ProjectService } from '../../projects/application/project.service';
import {
  CONVERSION_JOB_REPOSITORY,
  ConversionJobRepository,
  ConversionJobStatus,
} from '../domain/conversion-job.types';
import type { ExportConfiguration, ExportFileItem, BundleMetrics } from '../domain/export.types';
import { DataMigrationService } from '../../data-migration/application/data-migration.service';
import { buildSpringBootProjectTree, type MigratedDataBundleInput } from './spring-boot-scaffold';
import { reactExportDependencies } from './react-export-dependencies';
import { adaptLegacyDspfExport, LEGACY_DSPF_SUPPORT_PATH, LEGACY_DSPF_SUPPORT_SOURCE } from './legacy-dspf-export';
import type { ArtifactType } from '../infrastructure/build-artifact.schema';
import {
  javaReadyToRunReadmeSection,
  javaRuntimeDockerfileContent,
  reactComposeYmlContent,
  reactNginxConfContent,
  reactReadyToRunReadmeSection,
  reactRuntimeDockerfileContent,
  reactSourceDockerfileContent,
} from './ready-to-run-templates';

export interface ScreenExport {
  screenId: string;
  componentName: string;
  files: { relativePath: string; content: string }[];
  language: 'typescript' | 'java';
}

interface ReactExportScreen {
  route: string;
  file: string;
  content: string;
  defaultExport: boolean;
  namedExport: string;
}

@Injectable()
export class ExportCodeService {
  constructor(
    @Inject(CONVERSION_JOB_REPOSITORY) private readonly jobs: ConversionJobRepository,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    private readonly organizationContext: OrganizationContextService,
    private readonly projects: ProjectService,
    @Optional() private readonly dataMigration?: DataMigrationService,
  ) {}

  private async resolveMigratedDataBundle(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    includeMigratedData?: boolean,
  ): Promise<MigratedDataBundleInput | undefined> {
    if (!includeMigratedData) return undefined;
    if (!this.dataMigration) {
      throw new UnprocessableEntityException({
        code: 'DATA_MIGRATION_NOT_READY',
        message: 'Data migration service is unavailable for this export.',
      });
    }
    const overview = await this.dataMigration.getOverview(userId, organizationHeader, projectId);
    if (overview.isTrial) {
      throw new UnprocessableEntityException({
        code: 'TRIAL_DATA_MIGRATION_RESTRICTED',
        message: 'Trial plans cannot export transformed VSAM data packages. Upgrade your plan or export Source Code & Schema only.',
      });
    }
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    const artifacts = await this.dataMigration.getPreparedExportBundleArtifacts(projectId, organization.id);
    if (!artifacts.ready) {
      throw new UnprocessableEntityException({
        code: 'DATA_MIGRATION_NOT_READY',
        message:
          artifacts.incompleteReason ||
          'VSAM data migration is incomplete. Transform datasets first or export Source Code & Schema only.',
      });
    }
    return {
      files: artifacts.files,
      manifest: artifacts.manifest,
    };
  }

  /**
   * Generates file tree structure preview and bundle metrics for backend REST API,
   * sourced from real completed conversion job output (not sample/placeholder code).
   */
  async generateExportPreview(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
  ): Promise<{ fileTree: ExportFileItem[]; metrics: BundleMetrics }> {
    const [{ screens }, migratedData] = await Promise.all([
      this.loadScreenExports(userId, organizationHeader, projectId, config),
      this.resolveMigratedDataBundle(userId, organizationHeader, projectId, config.includeMigratedData),
    ]);
    const projectName = config.projectName || 'Modernized System';
    const fileTree = this.buildFileTree(config, projectName, screens, migratedData);
    const metrics = this.calculateMetrics(screens, fileTree);
    const previewTree =
      config.includeFileContent === false ? this.stripFileContents(fileTree) : fileTree;
    return { fileTree: previewTree, metrics };
  }

  private stripFileContents(items: ExportFileItem[]): ExportFileItem[] {
    return items.map((item) => {
      if (item.type === 'dir') {
        return {
          ...item,
          children: item.children ? this.stripFileContents(item.children) : undefined,
        };
      }
      const { content: _content, binaryContent: _binaryContent, ...rest } = item;
      return rest;
    });
  }

  /**
   * Generates a compressed zip file buffer containing the real generated code artifacts
   * for every selected screen that has a completed conversion job.
   */
  async generateZipBuffer(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const [{ screens }, migratedData] = await Promise.all([
      this.loadScreenExports(userId, organizationHeader, projectId, config),
      this.resolveMigratedDataBundle(userId, organizationHeader, projectId, config.includeMigratedData),
    ]);
    const projectName = config.projectName || 'Modernized System';
    const tree = this.buildFileTree(config, projectName, screens, migratedData);
    const buffer = await this.zipFileTree(tree);

    const safeName = projectName.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const prefix = config.exportMode === 'ready-to-run' ? `${safeName}-ready-to-run` : `${safeName}-export-code`;
    const filename = config.includeMigratedData
      ? `${prefix}-and-data.zip`
      : `${prefix}.zip`;

    return { buffer, filename };
  }

  async prepareExportSnapshot(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
  ): Promise<{
    organizationId: string;
    projectName: string;
    screens: ScreenExport[];
    fileTree: ExportFileItem[];
    artifactType: ArtifactType;
    conversionResultRefs: string[];
  }> {
    const [{ screens, organizationId, conversionResultRefs }, migratedData] = await Promise.all([
      this.loadScreenExports(userId, organizationHeader, projectId, config),
      this.resolveMigratedDataBundle(userId, organizationHeader, projectId, config.includeMigratedData),
    ]);
    const projectName = config.projectName || 'Modernized System';
    const fileTree = this.buildFileTree(config, projectName, screens, migratedData);
    const convertedScreens = screens.filter((s) => s.files.length > 0);
    const hasJava = convertedScreens.some((s) => s.language === 'java');
    const hasReact = convertedScreens.some((s) => s.language !== 'java');
    const artifactType: ArtifactType = hasJava && !hasReact ? 'JAVA_JAR' : 'REACT_DIST';

    return {
      organizationId,
      projectName,
      screens,
      fileTree,
      artifactType,
      conversionResultRefs,
    };
  }

  private cloneFileTree(items: ExportFileItem[]): ExportFileItem[] {
    return items.map((item) =>
      item.type === 'dir'
        ? { ...item, children: item.children ? this.cloneFileTree(item.children) : undefined }
        : { ...item },
    );
  }

  async applyReadyToRunOverlay(
    tree: ExportFileItem[],
    artifactType: ArtifactType,
    artifactBuffer: Buffer,
    config: ExportConfiguration,
  ): Promise<ExportFileItem[]> {
    const cloned: ExportFileItem[] = this.cloneFileTree(tree);
    const rootChildren = cloned[0]?.type === 'dir' && cloned[0].children ? cloned[0].children : cloned;
    const projectName = config.projectName || 'Modernized System';

    if (artifactType === 'JAVA_JAR') {
      const targetJavaVersion = config.frameworkTarget === 'java-21' ? '21' : '17';
      const existingDockerfileIdx = rootChildren.findIndex((c) => c.name === 'Dockerfile');
      if (existingDockerfileIdx >= 0) {
        const sourceDockerfile = rootChildren[existingDockerfileIdx];
        rootChildren.push({
          ...sourceDockerfile,
          path: 'Dockerfile.source',
          name: 'Dockerfile.source',
        });
        rootChildren[existingDockerfileIdx] = {
          path: 'Dockerfile',
          name: 'Dockerfile',
          size: '0.6 KB',
          type: 'file',
          content: javaRuntimeDockerfileContent(targetJavaVersion),
        };
      } else {
        rootChildren.push({
          path: 'Dockerfile',
          name: 'Dockerfile',
          size: '0.6 KB',
          type: 'file',
          content: javaRuntimeDockerfileContent(targetJavaVersion),
        });
      }

      rootChildren.push({
        path: 'artifacts',
        name: 'artifacts',
        size: 'Prebuilt JAR',
        type: 'dir',
        children: [
          {
            path: 'artifacts/application.jar',
            name: 'application.jar',
            size: `${(artifactBuffer.length / (1024 * 1024)).toFixed(2)} MB`,
            type: 'file',
            binaryContent: artifactBuffer,
          },
        ],
      });

      const readme = rootChildren.find((c) => c.name === 'README.md');
      if (readme && readme.content !== undefined) {
        readme.content += javaReadyToRunReadmeSection();
      }
      return cloned;
    }

    // REACT_DIST
    const distZip = await JSZip.loadAsync(artifactBuffer);
    const distChildren: ExportFileItem[] = [];
    for (const [entryPath, zipEntry] of Object.entries(distZip.files)) {
      if (zipEntry.dir) continue;
      const contentBuf = await zipEntry.async('nodebuffer');
      this.insertBinaryFile(distChildren, `dist/${entryPath}`, entryPath, contentBuf);
    }

    rootChildren.push({
      path: 'dist',
      name: 'dist',
      size: 'Prebuilt dist',
      type: 'dir',
      children: distChildren,
    });
    rootChildren.push({
      path: 'nginx.conf',
      name: 'nginx.conf',
      size: '0.6 KB',
      type: 'file',
      content: reactNginxConfContent(),
    });
    rootChildren.push({
      path: 'Dockerfile',
      name: 'Dockerfile',
      size: '0.4 KB',
      type: 'file',
      content: reactRuntimeDockerfileContent(),
    });
    rootChildren.push({
      path: 'Dockerfile.source',
      name: 'Dockerfile.source',
      size: '0.4 KB',
      type: 'file',
      content: reactSourceDockerfileContent(),
    });
    rootChildren.push({
      path: 'docker-compose.yml',
      name: 'docker-compose.yml',
      size: '0.3 KB',
      type: 'file',
      content: reactComposeYmlContent(projectName),
    });

    const readme = rootChildren.find((c) => c.name === 'README.md');
    if (readme && readme.content !== undefined) {
      readme.content += reactReadyToRunReadmeSection(config.publicApiBaseUrl);
    }

    return cloned;
  }

  private insertBinaryFile(
    children: ExportFileItem[],
    fullPath: string,
    relativePath: string,
    content: Buffer,
  ): void {
    const parts = relativePath.split('/').filter(Boolean);
    if (parts.length === 0) return;
    if (parts.length === 1) {
      children.push({
        path: fullPath,
        name: parts[0],
        size: `${(content.length / 1024).toFixed(1)} KB`,
        type: 'file',
        binaryContent: content,
      });
      return;
    }
    const [dirName, ...rest] = parts;
    let dir = children.find((c) => c.type === 'dir' && c.name === dirName);
    if (!dir) {
      dir = {
        path: fullPath.slice(0, fullPath.length - rest.join('/').length - 1),
        name: dirName,
        size: 'Dir',
        type: 'dir',
        children: [],
      };
      children.push(dir);
    }
    dir.children ??= [];
    this.insertBinaryFile(dir.children, fullPath, rest.join('/'), content);
  }

  /** The runnable React/Vite project tree for already-loaded screens (reused by UC-48). */
  buildReactProjectTree(
    config: ExportConfiguration,
    projectName: string,
    screens: ScreenExport[],
  ): ExportFileItem[] {
    return this.buildFileTree(config, projectName, screens);
  }

  /** Compresses a file tree with DEFLATE level 9; the single root folder is flattened away. */
  async zipFileTree(tree: ExportFileItem[]): Promise<Buffer> {
    const zip = new JSZip();
    const addItemsToZip = (items: ExportFileItem[], currentFolder: JSZipType) => {
      for (const item of items) {
        if (item.type === 'dir') {
          const subFolder = currentFolder.folder(item.name);
          if (subFolder && item.children) {
            addItemsToZip(item.children, subFolder);
          }
        } else if (item.binaryContent !== undefined) {
          const unixPermissions = item.name === 'mvnw' || item.name === 'import-data.sh' ? 0o755 : 0o644;
          const isPrecompressed = /\.(jar|zip|gz|png|jpg)$/i.test(item.name);
          currentFolder.file(item.name, item.binaryContent, {
            unixPermissions,
            ...(isPrecompressed ? { compression: 'STORE' } : {}),
          });
        } else if (item.content !== undefined) {
          const unixPermissions = item.name === 'mvnw' || item.name === 'import-data.sh' ? 0o755 : 0o644;
          currentFolder.file(item.name, item.content, { unixPermissions });
        }
      }
    };

    if (tree[0] && tree[0].children) {
      addItemsToZip(tree[0].children, zip);
    } else {
      addItemsToZip(tree, zip);
    }

    return zip.generateAsync({
      type: 'nodebuffer',
      platform: 'UNIX',
      compression: 'DEFLATE',
      compressionOptions: { level: 1 },
    });
  }

  /** Resolves each selected screen to the real files from its latest COMPLETED conversion job. Screens with no completed job yet are kept (with an empty files list) rather than failing the whole export — the caller surfaces this as a warning, never as fake generated code. */
  private async loadScreenExports(
    userId: string,
    organizationHeader: string | undefined,
    projectId: string,
    config: ExportConfiguration,
  ): Promise<{ screens: ScreenExport[]; organizationId: string; conversionResultRefs: string[] }> {
    const organization = await this.organizationContext.resolve(userId, organizationHeader, projectId);
    await this.projects.getForOrganization(projectId, organization.id);

    const resolvedScreens = await Promise.all(
      config.selectedScreenIds.map(async (screenId) => {
        const jobsForScreen = await this.jobs.listByScreen(projectId, screenId, organization.id);
        const latestCompleted = jobsForScreen
          .filter((job) => job.status === ConversionJobStatus.COMPLETED && job.resultReference)
          .sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0))[0];

        if (!latestCompleted?.resultReference) {
          return {
            ref: null as string | null,
            screen: {
              screenId,
              componentName: this.getComponentName(screenId),
              files: [],
              language: 'typescript' as const,
            },
          };
        }

        const isJavaJob = latestCompleted.toolVersion === 'tool2java';
        const stored = await this.storage.readFiles(latestCompleted.resultReference);
        const files = isJavaJob
          ? stored
              .filter((f) => f.relativePath.toLowerCase().endsWith('.java'))
              .map((f) => ({ relativePath: f.relativePath, content: f.content.toString('utf8') }))
          : stored
              .filter(
                (f) =>
                  f.relativePath.toLowerCase().endsWith('.tsx') &&
                  !f.relativePath.toLowerCase().endsWith('routes.tsx'),
              )
              .map((f) => ({ relativePath: f.relativePath, content: f.content.toString('utf8') }));

        return {
          ref: `${screenId}:${latestCompleted.id}:${latestCompleted.resultReference}`,
          screen: {
            screenId,
            componentName: this.getComponentName(files[0]?.relativePath ?? screenId),
            files,
            language: (isJavaJob ? 'java' : 'typescript') as 'java' | 'typescript',
          },
        };
      }),
    );

    const screens: ScreenExport[] = [];
    const conversionResultRefs: string[] = [];
    for (const item of resolvedScreens) {
      if (item.ref) conversionResultRefs.push(item.ref);
      screens.push(item.screen);
    }
    return { screens, organizationId: organization.id, conversionResultRefs };
  }

  private buildFileTree(
    config: ExportConfiguration,
    projectName: string,
    screens: ScreenExport[],
    migratedData?: MigratedDataBundleInput,
  ): ExportFileItem[] {
    const safeProjectName = projectName.toLowerCase().replace(/\s+/g, '-');
    const convertedScreens = screens.filter((s) => s.files.length > 0);
    const missingScreens = screens.filter((s) => s.files.length === 0);
    const reactScreens = convertedScreens.filter((s) => s.language !== 'java');
    const javaScreens = convertedScreens.filter((s) => s.language === 'java');

    // A COBOL to Java export with the Scaffold format becomes a runnable Maven project
    // (pom.xml, application.yml, the Spring Boot application class) around the real Java.
    // A mix with React screens keeps the plain layout below, since one bundle cannot be both.
    if (config.outputOption === 'scaffold' && javaScreens.length > 0 && reactScreens.length === 0) {
      const targetJavaVersion = config.frameworkTarget === 'java-21' ? '21' : '17';
      return buildSpringBootProjectTree({
        projectName,
        programs: javaScreens.map((s) => ({ name: s.screenId, files: s.files })),
        excludedItems: missingScreens.map((s) => ({
          name: s.screenId,
          reason: 'No completed conversion to export yet',
        })),
        includeUnitTests: config.includeUnitTests,
        includeDocumentation: config.includeDocumentation,
        targetJavaVersion,
        migratedData,
      });
    }

    const exportedScreens: ReactExportScreen[] = [];
    const paths = new Set<string>();
    const routes = new Set<string>();
    let needsLegacyDspfSupport = false;
    for (const screen of reactScreens) {
      for (const file of screen.files) {
        const path = file.relativePath.replace(/\\/g, '/');
        if (paths.has(path)) continue;
        paths.add(path);
        const namedExport = this.getComponentName(path.split('/').pop() ?? path) || 'Screen';
        const baseRoute = file === screen.files[0] ? screen.componentName || namedExport : namedExport;
        let route = baseRoute;
        for (let suffix = 2; routes.has(route.toLowerCase()); suffix++) route = `${baseRoute}${suffix}`;
        routes.add(route.toLowerCase());
        const content = adaptLegacyDspfExport(file.content, path);
        needsLegacyDspfSupport ||= content !== file.content;
        exportedScreens.push({
          route,
          file: path,
          content,
          defaultExport: /^\s*export\s+default\b/m.test(content),
          namedExport,
        });
      }
    }
    const componentFiles: ExportFileItem[] = [];
    for (const screen of exportedScreens) {
      componentFiles.push({
        path: `components/${screen.file}`,
        name: screen.file,
        size: `${(Buffer.byteLength(screen.content, 'utf8') / 1024).toFixed(1)} KB`,
        type: 'file',
        language: 'typescript',
        content: screen.content,
      });
      if (config.includeUnitTests) {
        componentFiles.push({
          path: `components/${screen.route}.test.tsx`,
          name: `${screen.route}.test.tsx`,
          size: '1.9 KB',
          type: 'file',
          language: 'typescript',
          content: this.getUnitTestContent(screen),
        });
      }
    }
    componentFiles.push({
      path: 'components/index.ts',
      name: 'index.ts',
      size: '0.4 KB',
      type: 'file',
      language: 'typescript',
      content: exportedScreens.map((s) => {
        const module = JSON.stringify(`./${s.file.replace(/\.tsx$/i, '')}`);
        return s.defaultExport ? `export { default as ${s.route} } from ${module};` : `export * from ${module};`;
      }).join('\n'),
    });

    const legacyDspfSupport: ExportFileItem[] = needsLegacyDspfSupport ? [{
      path: LEGACY_DSPF_SUPPORT_PATH,
      name: LEGACY_DSPF_SUPPORT_PATH,
      size: `${Buffer.byteLength(LEGACY_DSPF_SUPPORT_SOURCE, 'utf8')} bytes`,
      type: 'file',
      language: 'typescript',
      content: LEGACY_DSPF_SUPPORT_SOURCE,
    }] : [];

    // Real generated Java source, preserving the package folder structure tool2java
    // already produced (e.g. cobolprogramclasses/cbact01c/Cbact01cTasklet.java). No
    // fabricated build scaffold (pom.xml, JUnit tests) is added - only real output.
    const javaFiles: ExportFileItem[] = [];
    for (const screen of javaScreens) {
      for (const file of screen.files) {
        javaFiles.push({
          path: `java/${file.relativePath}`,
          name: file.relativePath,
          size: `${(Buffer.byteLength(file.content, 'utf8') / 1024).toFixed(1)} KB`,
          type: 'file',
          language: 'java',
          content: file.content,
        });
      }
    }

    // The React scaffold (components/, package.json, the Vite src/ layout below) only
    // makes sense when there is real React output. A project made up entirely of
    // COBOL->Java screens gets a plain source tree instead of an empty React app shell.
    const includeReactScaffold = reactScreens.length > 0 || javaScreens.length === 0;

    const rootChildren: ExportFileItem[] = [];
    if (includeReactScaffold) {
      rootChildren.push({
        path: 'components',
        name: 'components',
        size: `${componentFiles.length} files`,
        type: 'dir',
        children: componentFiles,
      });
    }
    if (javaScreens.length > 0) {
      rootChildren.push({
        path: 'java',
        name: 'java',
        size: `${javaFiles.length} files`,
        type: 'dir',
        children: javaFiles,
      });
    }

    if (config.includeDocumentation) {
      rootChildren.push({
        path: 'README.md',
        name: 'README.md',
        size: '1.2 KB',
        type: 'file',
        language: 'markdown',
        content: this.getReadmeContent(config, projectName, convertedScreens, missingScreens),
      });
    }

    // The Vite/React project scaffold below is meaningless without any React output -
    // fall back to the flat source tree used by 'standalone' in that case too.
    if (config.outputOption === 'standalone' || !includeReactScaffold) {
      return [
        {
          path: 'export-bundle',
          name: `${safeProjectName}-components`,
          size: 'Root',
          type: 'dir',
          children: [...rootChildren, ...legacyDspfSupport],
        },
      ];
    }

    // `stylingOption: 'css-modules'` is accepted by the config but has no effect today:
    // bms2react.py (the actual BMS/DSPF->React generator) hardcodes Tailwind utility
    // classNames directly into every generated component's JSX. Omitting the Tailwind
    // setup here when 'css-modules' is selected would leave every real converted screen
    // completely unstyled, which is strictly worse than including a config the project
    // happens not to need - so Tailwind is always wired up for a React scaffold until
    // the generator itself supports an alternative styling output.
    const dependencies = reactExportDependencies(config, safeProjectName);
    rootChildren.push(
      {
        path: 'index.html',
        name: 'index.html',
        size: '0.4 KB',
        type: 'file',
        language: 'html',
        content: this.getIndexHtmlContent(projectName),
      },
      {
        path: 'package.json',
        name: 'package.json',
        size: '1.2 KB',
        type: 'file',
        language: 'json',
        content: dependencies.manifest,
      },
      {
        path: 'package-lock.json',
        name: 'package-lock.json',
        size: `${(Buffer.byteLength(dependencies.lockfile, 'utf8') / 1024).toFixed(1)} KB`,
        type: 'file',
        language: 'json',
        content: dependencies.lockfile,
      },
      {
        path: 'tsconfig.json',
        name: 'tsconfig.json',
        size: '0.6 KB',
        type: 'file',
        language: 'json',
        content: this.getTsConfigContent(config.includeTypeScriptStrict),
      },
      {
        path: 'tsconfig.node.json',
        name: 'tsconfig.node.json',
        size: '0.3 KB',
        type: 'file',
        language: 'json',
        content: this.getTsConfigNodeContent(),
      },
      {
        path: 'vite.config.ts',
        name: 'vite.config.ts',
        size: '0.2 KB',
        type: 'file',
        language: 'typescript',
        // `test.environment: 'jsdom'` is required or `npm run test` fails every
        // generated screen with "document is not defined" (vitest defaults to the
        // 'node' environment, which has no DOM) - confirmed by actually running the
        // generated test suite, not assumed.
        content: config.includeUnitTests
          ? `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({\n  plugins: [react()],\n  server: {\n    port: 3000,\n  },\n  test: {\n    environment: 'jsdom',\n  },\n});\n`
          : `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({\n  plugins: [react()],\n  server: {\n    port: 3000,\n  },\n});\n`,
      },
      {
        path: 'tailwind.config.js',
        name: 'tailwind.config.js',
        size: '0.3 KB',
        type: 'file',
        language: 'javascript',
        content: `/** @type {import('tailwindcss').Config} */\nexport default {\n  content: ['./index.html', './src/**/*.{ts,tsx}'],\n  theme: {\n    extend: {},\n  },\n  plugins: [],\n};\n`,
      },
      {
        path: 'postcss.config.js',
        name: 'postcss.config.js',
        size: '0.1 KB',
        type: 'file',
        language: 'javascript',
        content: `export default {\n  plugins: {\n    tailwindcss: {},\n    autoprefixer: {},\n  },\n};\n`,
      },
      {
        path: '.env.example',
        name: '.env.example',
        size: '0.1 KB',
        type: 'file',
        content: `# Base URL of the ALSM backend this converted app talks to.\nVITE_API_BASE_URL=http://localhost:3000/api/v1\n`,
      },
      {
        path: '.gitignore',
        name: '.gitignore',
        size: '0.2 KB',
        type: 'file',
        content: `node_modules\ndist\ndist-ssr\n*.local\n\n.env\n.env.*\n!.env.example\n\n.vscode/*\n!.vscode/extensions.json\n.idea\n.DS_Store\n`,
      },
    );

    return [
      {
        path: 'project-root',
        name: `${safeProjectName}-app`,
        size: 'Root',
        type: 'dir',
        children: [
          {
            path: 'src',
            name: 'src',
            size: 'Source directory',
            type: 'dir',
            children: [
              {
                path: 'src/components',
                name: 'components',
                size: `${componentFiles.length} files`,
                type: 'dir',
                children: componentFiles,
              },
              {
                path: 'src/services',
                name: 'services',
                size: '1 file',
                type: 'dir',
                children: [
                  {
                    path: 'src/services/api.ts',
                    name: 'api.ts',
                    size: '0.4 KB',
                    type: 'file',
                    language: 'typescript',
                    content: this.getApiServiceContent(),
                  },
                ],
              },
              {
                path: 'src/App.tsx',
                name: 'App.tsx',
                size: '1.5 KB',
                type: 'file',
                language: 'typescript',
                content: this.getAppTsxContent(exportedScreens),
              },
              {
                path: 'src/main.tsx',
                name: 'main.tsx',
                size: '0.3 KB',
                type: 'file',
                language: 'typescript',
                content: `import { StrictMode } from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App';\nimport './index.css';\n\ncreateRoot(document.getElementById('root')!).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n);\n`,
              },
              {
                path: 'src/index.css',
                name: 'index.css',
                size: '0.2 KB',
                type: 'file',
                language: 'css',
                content: `@tailwind base;\n@tailwind components;\n@tailwind utilities;\n\nbody {\n  margin: 0;\n  font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;\n}\n`,
              },
              ...legacyDspfSupport.map((file) => ({ ...file, path: `src/${file.path}` })),
            ],
          },
          ...rootChildren.filter((c) => c.path !== 'components'),
        ],
      },
    ];
  }

  private getIndexHtmlContent(projectName: string): string {
    return `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${projectName}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n`;
  }

  private getTsConfigContent(strict: boolean): string {
    return JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          useDefineForClassFields: true,
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          // Without this, tsc has no declarations for `import.meta.env` (used by every
          // generated screen and src/services/api.ts) or for importing a .css file -
          // both fail to compile otherwise.
          types: ['vite/client'],
          module: 'ESNext',
          skipLibCheck: true,
          moduleResolution: 'bundler',
          resolveJsonModule: true,
          isolatedModules: true,
          noEmit: true,
          jsx: 'react-jsx',
          strict,
          noUnusedLocals: true,
          noUnusedParameters: true,
          noFallthroughCasesInSwitch: true,
        },
        include: ['src'],
      },
      null,
      2,
    );
  }

  private getTsConfigNodeContent(): string {
    return JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022'],
          module: 'ESNext',
          skipLibCheck: true,
          moduleResolution: 'bundler',
          noEmit: true,
        },
        include: ['vite.config.ts'],
      },
      null,
      2,
    );
  }

  private getApiServiceContent(): string {
    return `import axios from 'axios';\n\n// Converted screens currently call the backend directly with this same base URL\n// (see each component's VITE_API_BASE_URL usage). This client is provided as a\n// shared starting point for any new code added to this app; it is not yet wired\n// into the generated screen components themselves.\nexport const apiClient = axios.create({\n  baseURL: import.meta.env.VITE_API_BASE_URL || '',\n});\n\napiClient.interceptors.response.use(\n  (response) => response,\n  (error) => {\n    const message = error?.response?.data?.message || error?.message || 'Request failed';\n    return Promise.reject(new Error(message));\n  },\n);\n`;
  }

  /**
   * App.tsx for the 'scaffold'/'storybook' React project: a persistent vertical
   * sidebar (every real converted screen, searchable) + a top info bar showing the
   * current screen + a work area rendering it - not a separate "pick a screen"
   * index page you have to leave before reaching one. The screen list comes
   * entirely from reactScreens (the real completed conversions for this export),
   * never a hardcoded sample list, and the default route (`/`) opens the first
   * real screen directly instead of a blank landing page.
   */
  private getReactScreenImport(screen: ReactExportScreen, alias: string, directory: string): string {
    const binding = screen.defaultExport ? alias : `{ ${screen.namedExport} as ${alias} }`;
    const module = JSON.stringify(`${directory}/${screen.file.replace(/\.tsx$/i, '')}`);
    return `import ${binding} from ${module};`;
  }

  private getAppTsxContent(reactScreens: ReactExportScreen[]): string {
    const imports = reactScreens
      .map((s, index) => this.getReactScreenImport(s, `Screen${index}`, './components'))
      .join('\n');
    const screenEntries = reactScreens.map((s, index) => `  { id: ${JSON.stringify(s.route)}, Component: Screen${index} },`).join('\n');
    const routes = reactScreens
      .map(
        (s, index) =>
          `        <Route path="/${s.route}" element={<ScreenRoute id="${s.route}" Component={Screen${index}} />} />`,
      )
      .join('\n');
    const hasScreens = reactScreens.length > 0;
    const defaultRoute = hasScreens
      ? `<Navigate to="/${reactScreens[0].route}" replace />`
      : '<EmptyState />';
    // Only declared when actually reachable - with real screens present, '/' always
    // redirects to the first one, so an unconditionally-declared EmptyState would be
    // a real `tsc -b` "declared but never read" error on every non-empty export.
    const emptyStateFn = hasScreens
      ? ''
      : `
function EmptyState() {
  return (
    <div style={{ padding: 24, fontFamily: 'system-ui, sans-serif', color: '#475569' }}>
      <h2>No converted screens in this export</h2>
      <p>This package was exported with no completed screens selected.</p>
    </div>
  );
}
`;

    return `import { useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from 'react-router-dom';
${imports}

const SCREENS: { id: string; Component: React.ComponentType }[] = [
${screenEntries}
];

function Sidebar({ currentId }: { currentId: string }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const filtered = SCREENS.filter((s) => s.id.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <aside
      style={{
        width: 240,
        flexShrink: 0,
        height: '100vh',
        display: 'flex',
        flexDirection: 'column',
        background: '#0b1120',
        color: '#e2e8f0',
        borderRight: '1px solid #1e293b',
        fontFamily: 'system-ui, sans-serif',
      }}
    >
      <div style={{ padding: '16px', fontWeight: 700, fontSize: 16, borderBottom: '1px solid #1e293b' }}>ALSM</div>
      <div style={{ padding: '12px 16px' }}>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search screens"
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '6px 10px',
            fontSize: 13,
            background: '#111827',
            border: '1px solid #334155',
            borderRadius: 6,
            color: '#e2e8f0',
          }}
        />
      </div>
      <nav style={{ flex: 1, overflowY: 'auto', padding: '0 8px 16px' }}>
        {filtered.map((s) => (
          <div
            key={s.id}
            role="button"
            onClick={() => navigate(\`/\${s.id}\`)}
            style={{
              padding: '8px 12px',
              marginBottom: 2,
              borderRadius: 6,
              fontSize: 13,
              fontFamily: 'monospace',
              cursor: 'pointer',
              background: s.id === currentId ? '#1d4ed8' : 'transparent',
              color: s.id === currentId ? '#ffffff' : '#cbd5e1',
            }}
          >
            {s.id}
          </div>
        ))}
        {filtered.length === 0 && (
          <div style={{ padding: '8px 12px', fontSize: 12, color: '#64748b' }}>No matching screens found.</div>
        )}
      </nav>
    </aside>
  );
}

function Shell({ currentId, children }: { currentId: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', height: '100vh', width: '100%', background: '#f1f5f9' }}>
      <Sidebar currentId={currentId} />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <header
          style={{
            padding: '12px 20px',
            background: '#ffffff',
            borderBottom: '1px solid #e2e8f0',
            fontFamily: 'system-ui, sans-serif',
            fontSize: 14,
            fontWeight: 600,
            color: '#0f172a',
          }}
        >
          {currentId}
        </header>
        <main style={{ flex: 1, overflow: 'auto' }}>{children}</main>
      </div>
    </div>
  );
}

function ScreenRoute({ id, Component }: { id: string; Component: React.ComponentType }) {
  return (
    <Shell currentId={id}>
      <Component />
    </Shell>
  );
}

${emptyStateFn}
function NotFound() {
  return (
    <Shell currentId="404">
      <div style={{ padding: 24, fontFamily: 'system-ui, sans-serif' }}>
        <h2>Page not found</h2>
        <p>This screen does not exist in the converted application.</p>
      </div>
    </Shell>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={${defaultRoute}} />
${routes}
        <Route path="*" element={<NotFound />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;
`;
  }

  private calculateMetrics(screens: ScreenExport[], fileTree: ExportFileItem[]): BundleMetrics {
    const convertedScreens = screens.filter((s) => s.files.length > 0);
    const allFiles = convertedScreens.flatMap((s) => s.files);
    // Counted from the actual generated tree rather than a fixed "+2" (index.ts and
    // README.md aren't always both present - e.g. a Java-only export has no index.ts,
    // and README.md is itself conditional on config.includeDocumentation).
    const totalFiles = this.countFiles(fileTree);
    const totalLoc = allFiles.reduce((sum, f) => sum + f.content.split('\n').length, 0);
    const estimatedSizeKb = Math.round(
      allFiles.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0) / 1024,
    );

    return {
      totalFiles,
      totalLoc,
      estimatedSizeKb,
      selectedScreensCount: convertedScreens.length,
    };
  }

  private countFiles(items: ExportFileItem[]): number {
    let count = 0;
    for (const item of items) {
      if (item.type === 'file') {
        count += 1;
      } else if (item.children) {
        count += this.countFiles(item.children);
      }
    }
    return count;
  }

  private getComponentName(rawName: string): string {
    return rawName
      .replace(/\.(bms|dspf|tsx|java)$/i, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .replace(/^[0-9]/, 'Comp');
  }

  private getUnitTestContent(screen: ReactExportScreen): string {
    return `import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
${this.getReactScreenImport(screen, 'Screen', '.')}

describe(${JSON.stringify(screen.route)}, () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('renders without crashing', () => {
    act(() => root.render(<MemoryRouter><Screen /></MemoryRouter>));
    expect(container.firstChild).toBeTruthy();
  });
});
`;
  }

  private getReadmeContent(
    config: ExportConfiguration,
    projectName: string,
    convertedScreens: ScreenExport[],
    missingScreens: ScreenExport[],
  ): string {
    const missingNote = missingScreens.length
      ? `\n## Not Included\nThe following screens have no completed conversion job yet and were skipped (no placeholder code was generated): ${missingScreens
          .map((s) => s.screenId)
          .join(', ')}.\n`
      : '';

    const reactScreens = convertedScreens.filter((s) => s.language !== 'java');
    const javaScreens = convertedScreens.filter((s) => s.language === 'java');
    const isReactScaffold = config.outputOption !== 'standalone' && reactScreens.length > 0;

    if (!isReactScaffold) {
      // Java-only or standalone exports: a flat source tree, no app to run.
      return `# ${projectName} - Modernized Export Package\n\nGenerated automatically by **ALSM Platform Backend Engine** from real conversion job output.\n\n## Configuration\n- Target Framework: ${config.frameworkTarget}\n- Output Option: ${config.outputOption}\n- Styling: ${config.stylingOption}\n- Converted Screens: ${convertedScreens.map((s) => s.screenId).join(', ') || 'none'}\n${missingNote}\n${
        javaScreens.length > 0
          ? `\n## Java Output\nThis package contains real COBOL -> Java source generated by tool2java (${javaScreens.length} program(s)) under \`java/\`. No build scaffold (pom.xml, JUnit) is included - this is source-only output; wire it into your own Java build as needed.\n`
          : `\n## Components Only\nThis is a flat component bundle (\`outputOption: standalone\`), not a runnable app. Copy \`components/\` and \`_alsm/\` if present into an existing React + TypeScript + Vite project (the components use Tailwind utility classNames and call \`axios\` directly against \`VITE_API_BASE_URL\`).\n`
      }`;
    }

    const screenList = reactScreens.map((s) => `\`/${s.componentName}\``).join(', ');

    return `# ${projectName}

Modernized React/TypeScript app generated automatically by **ALSM (Automating Legacy System Modernization Platform)** from real BMS/DSPF conversion job output. Nothing in \`src/components/\` is a placeholder - each \`.tsx\` file is the real converted screen for the legacy program of the same name.

**Converted screens:** ${screenList || 'none'}
${missingNote}
## Requirements

- Node.js 20.19+, 22.13+, or 24+ (an even-numbered LTS release)
- npm 10 or newer

## Install

\`\`\`bash
npm ci
\`\`\`

## Run in development

\`\`\`bash
npm run dev
\`\`\`

Open the local address Vite prints in the terminal (typically http://localhost:3000).

## Build for production

\`\`\`bash
npm run build
\`\`\`

## Preview the production build

\`\`\`bash
npm run preview
\`\`\`

Open the address Vite prints and verify the first screen, then open a screen URL
directly and exercise a field or submit against your development backend.
For a static web server, serve \`dist/\` and configure history fallback to
\`/index.html\` for client routes (for example, Nginx
\`try_files $uri $uri/ /index.html;\`). Route APIs to the backend separately.
${
  config.includeUnitTests
    ? `\n## Run tests\n\n\`\`\`bash\nnpm run test\n\`\`\`\n\nEach screen ships with a smoke test that renders it inside a router and asserts it mounts without crashing. These tests do not assert field-level behavior - verify that by hand against the original legacy screen before trusting a screen in production.\n`
    : ''
}
## Project structure

\`\`\`text
index.html          Vite entry HTML
src/main.tsx         React root bootstrap
src/App.tsx          Routes to every converted screen (one route per screen name)
src/index.css        Tailwind entry stylesheet
src/services/api.ts   Shared axios client reading VITE_API_BASE_URL (not yet wired into the
                     generated screens below - each one builds its own axios call already
                     scoped to VITE_API_BASE_URL)
src/components/      One .tsx (+ .test.tsx) per converted screen, plus index.ts re-exporting all of them
\`\`\`

## Backend / API configuration

Copy \`.env.example\` to \`.env\` and set the public API URL before building. Inspect each component's generated request path and response type. BMS screens use \`/api/<SCREEN_NAME>\` relative to the configured base, and DSPF screens use their screen path (for example, \`/File1\`) and read the output field map directly from the response.

\`\`\`bash
VITE_API_BASE_URL=http://localhost:3000/api/v1
\`\`\`

Set backend CORS or configure a same-origin reverse proxy. This URL is public and
embedded in the browser bundle. Keep secrets out of \`VITE_*\` variables. To deploy
after a source or API URL edit, run \`npm run build\` again and replace the static
files. After an intentional dependency change, run \`npm install\` to update both
dependency files, then verify with \`npm ci\` and \`npm run build\`.

## Troubleshooting

- **"Cannot find module" / blank page on \`npm run dev\`**: run \`npm ci\` in the directory that contains \`package-lock.json\`.
- **TypeScript errors on \`npm run build\`**: run \`npx tsc -b\` directly to see the full list; this package was generated with \`strict: ${config.includeTypeScriptStrict}\`.
- **"Port 3000 is already in use"**: another process is using it - stop it, or pass \`--port <n>\` to \`npm run dev\`.
- **A submit button does nothing / shows a request error**: the backend endpoint for that screen isn't reachable yet - confirm \`VITE_API_BASE_URL\` in \`.env\` and that the backend is running.
- **Build succeeds but a screen looks unstyled**: Tailwind's \`content\` glob in \`tailwind.config.js\` only scans \`src/**/*.{ts,tsx}\` - if you move components outside \`src/\`, update that glob.
${
  javaScreens.length > 0
    ? `\n## Java Output\nThis export also includes real COBOL -> Java source under \`java/\` (${javaScreens.length} program(s)), generated by tool2java and kept separate from the React app above - it is source-only, with no build scaffold.\n`
    : ''
}`;
  }
}
