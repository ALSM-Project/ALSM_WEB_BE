import {
  computeBuildFingerprint,
  isBuildInput,
  type FingerprintInput,
} from '../src/modules/conversions/application/build-fingerprint.util';
import { ReadyToRunPrebuildService } from '../src/modules/conversions/application/ready-to-run-prebuild.service';
import { ConversionJobStatus } from '../src/modules/conversions/domain/conversion-job.types';
import type { ExportFileItem } from '../src/modules/conversions/domain/export.types';
import { ScreenStatus } from '../src/modules/screens/domain/screen.types';

function file(path: string, content: string): ExportFileItem {
  return { path, name: path.split('/').pop() ?? path, size: '1 KB', type: 'file', content };
}

function dir(name: string, children: ExportFileItem[]): ExportFileItem {
  return { path: name, name, size: 'Dir', type: 'dir', children };
}

function javaTree(extra: ExportFileItem[] = [], javaBody = 'class A {}'): ExportFileItem[] {
  return [
    {
      path: 'project-root',
      name: 'carddemo',
      size: 'Root',
      type: 'dir',
      children: [
        file('pom.xml', '<project/>'),
        file('Config.properties', 'encoding=MS932'),
        dir('src', [dir('main', [dir('java', [file('A.java', javaBody)])])]),
        file('README.md', '# readme'),
        file('Dockerfile', 'FROM x'),
        file('compose.yml', 'services: {}'),
        ...extra,
      ],
    },
  ];
}

function fingerprintOf(fileTree: ExportFileItem[], overrides: Partial<FingerprintInput> = {}): string {
  return computeBuildFingerprint({
    organizationId: 'org-1',
    projectId: 'proj-1',
    artifactType: 'JAVA_JAR',
    frameworkTarget: 'java-17',
    outputOption: 'scaffold',
    stylingOption: 'tailwind',
    includeTypeScriptStrict: true,
    includeUnitTests: false,
    conversionResultRefs: ['s1:j1:r1'],
    fileTree,
    toolchainVersion: 'maven-3.9/java-17',
    publicBuildConfig: {},
    ...overrides,
  }).fingerprint;
}

describe('Build fingerprint covers only artifact inputs', () => {
  it('keeps the JAR fingerprint when only data, scripts, docs or Docker files change', () => {
    const optionA = fingerprintOf(javaTree());
    const optionB = fingerprintOf(
      javaTree([
        dir('data', [dir('datasets', [file('accounts.csv', 'id,name\n1,a')])]),
        dir('scripts', [file('import-data.sh', 'echo import')]),
        file('MIGRATION_REPORT.md', '# report'),
      ]).map((root) => ({
        ...root,
        children: root.children!.map((c) => (c.name === 'compose.yml' ? file('compose.yml', 'services: {seed: {}}') : c)),
      })),
    );
    expect(optionB).toBe(optionA);
  });

  it('changes the JAR fingerprint when Java source, POM or Java version change', () => {
    const base = fingerprintOf(javaTree());
    expect(fingerprintOf(javaTree([], 'class A { int x; }'))).not.toBe(base);
    expect(fingerprintOf(javaTree(), { frameworkTarget: 'java-21' })).not.toBe(base);
    expect(fingerprintOf(javaTree(), { includeUnitTests: true })).not.toBe(base);
  });

  it('classifies React build inputs with a denylist and keeps real .env files', () => {
    expect(isBuildInput('src/App.tsx', 'REACT_DIST')).toBe(true);
    expect(isBuildInput('package.json', 'REACT_DIST')).toBe(true);
    expect(isBuildInput('.env', 'REACT_DIST')).toBe(true);
    expect(isBuildInput('README.md', 'REACT_DIST')).toBe(false);
    expect(isBuildInput('.env.example', 'REACT_DIST')).toBe(false);
    expect(isBuildInput('Dockerfile', 'REACT_DIST')).toBe(false);
    expect(isBuildInput('nginx.conf', 'REACT_DIST')).toBe(false);
    expect(isBuildInput('README.md', 'JAVA_JAR')).toBe(false);
    expect(isBuildInput('.mvn/wrapper/maven-wrapper.properties', 'JAVA_JAR')).toBe(true);
  });
});

describe('ReadyToRunPrebuildService', () => {
  function setup(jobStatuses: ConversionJobStatus[]) {
    const config = { get: jest.fn(() => undefined) };
    const buildArtifacts = {
      isReadyToRunEnabled: jest.fn(() => true),
      getBuildStatus: jest.fn(async () => ({ supported: true, uiStatus: 'BUILD_NOT_EXECUTED' })),
      triggerBuild: jest.fn(async () => ({ cacheHit: false, deduplicated: false })),
    };
    const projects = { getForOrganization: jest.fn(async () => ({ name: 'carddemo' })) };
    const jobs = {
      listByProject: jest.fn(async () =>
        jobStatuses.map((status) => ({ status, toolVersion: 'tool2java' })),
      ),
    };
    const screens = {
      listByProject: jest.fn(async () => [
        { id: 's1', status: ScreenStatus.COMPLETED },
        { id: 's2', status: ScreenStatus.FAILED },
        { id: 's3', status: ScreenStatus.COMPLETED },
      ]),
    };
    const service = new ReadyToRunPrebuildService(
      config as never,
      buildArtifacts as never,
      projects as never,
      jobs as never,
      screens as never,
    );
    return { service, buildArtifacts };
  }

  afterEach(() => jest.useRealTimers());

  it('builds the Export page default configuration once every conversion has finished', async () => {
    const { service, buildArtifacts } = setup([ConversionJobStatus.COMPLETED, ConversionJobStatus.FAILED]);
    await expect(service.run({ projectId: 'p1', organizationId: 'org-1', createdBy: 'u1' })).resolves.toBe('started');
    expect(buildArtifacts.triggerBuild).toHaveBeenCalledWith('u1', 'org-1', 'p1', {
      projectId: 'p1',
      projectName: 'carddemo',
      outputOption: 'scaffold',
      frameworkTarget: 'java-17',
      stylingOption: 'tailwind',
      includeTypeScriptStrict: true,
      includeUnitTests: false,
      includeStorybook: false,
      includeDocumentation: true,
      selectedScreenIds: ['s1', 's3'],
    });
  });

  it('waits while other conversions of the project are still queued or running', async () => {
    jest.useFakeTimers();
    const { service, buildArtifacts } = setup([ConversionJobStatus.COMPLETED, ConversionJobStatus.PROCESSING]);
    await expect(service.run({ projectId: 'p1', organizationId: 'org-1', createdBy: 'u1' })).resolves.toBe('rescheduled');
    expect(buildArtifacts.triggerBuild).not.toHaveBeenCalled();
    service.onModuleDestroy();
  });

  it('does not rebuild when an up-to-date artifact or an in-flight build already exists', async () => {
    const { service, buildArtifacts } = setup([ConversionJobStatus.COMPLETED]);
    buildArtifacts.getBuildStatus.mockResolvedValueOnce({ supported: true, uiStatus: 'ARTIFACT_READY' });
    await expect(service.run({ projectId: 'p1', organizationId: 'org-1', createdBy: 'u1' })).resolves.toBe('reused');
    expect(buildArtifacts.triggerBuild).not.toHaveBeenCalled();
  });

  it('debounces completions so a batch of conversions triggers a single run', async () => {
    jest.useFakeTimers();
    const { service } = setup([ConversionJobStatus.COMPLETED]);
    const run = jest.spyOn(service, 'run').mockResolvedValue('started');
    for (let i = 0; i < 5; i++) service.schedule({ projectId: 'p1', organizationId: 'org-1', createdBy: 'u1' });
    jest.advanceTimersByTime(20_000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('Build fingerprint fallback', () => {
  it('hashes every file when no recognised build input exists', () => {
    const tree = (body: string): ExportFileItem[] => [
      { path: 'export-bundle', name: 'x', size: 'Root', type: 'dir', children: [file('A.java', body)] },
    ];
    expect(fingerprintOf(tree('class A {}'))).not.toBe(fingerprintOf(tree('class B {}')));
  });
});
