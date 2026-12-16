import { createHash } from 'crypto';
import type { ExportFileItem } from '../domain/export.types';
import type { ArtifactType } from '../infrastructure/build-artifact.schema';

export const READY_TO_RUN_TEMPLATE_VERSION = 'rtr-v1';
// v2: only files that end up in the artifact feed the fingerprint (see isBuildInput).
const FINGERPRINT_SCHEME = 'build-inputs-v2';

export interface FingerprintInput {
  organizationId: string;
  projectId: string;
  artifactType: ArtifactType;
  frameworkTarget: string;
  outputOption: string;
  stylingOption: string;
  includeTypeScriptStrict: boolean;
  includeUnitTests: boolean;
  conversionResultRefs: string[];
  fileTree: ExportFileItem[];
  toolchainVersion: string;
  templateVersion?: string;
  publicBuildConfig: Record<string, string>;
}

export interface FingerprintResult {
  fingerprint: string;
  sourceSnapshotHash: string;
}

export function flattenExportFiles(
  items: ExportFileItem[],
  prefix = '',
): Array<{ path: string; content: Buffer }> {
  const out: Array<{ path: string; content: Buffer }> = [];
  const rootItems = prefix === '' && items[0]?.type === 'dir' && items[0].path === 'project-root'
    ? items[0].children ?? []
    : items;

  for (const item of rootItems) {
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.type === 'dir') {
      if (item.children) {
        out.push(...flattenExportFiles(item.children, rel));
      }
    } else if (item.binaryContent !== undefined) {
      out.push({ path: rel, content: item.binaryContent });
    } else if (item.content !== undefined) {
      out.push({ path: rel, content: Buffer.from(item.content, 'utf8') });
    }
  }
  return out;
}

/**
 * Files outside the compiled artifact: docs, Docker/Compose files, env templates, migrated data
 * and import scripts. They change with options such as Option A/B or documentation, and those
 * changes must not force a rebuild of an identical JAR or dist bundle.
 */
const NON_BUILD_DIRS = ['artifacts/', 'dist/', 'data/', 'scripts/', 'docs/'];
const NON_BUILD_FILE = /^(?:[^/]+\.md|Dockerfile(?:\.[^/]+)?|compose\.ya?ml|docker-compose\.ya?ml|\.env\.example|\.gitignore|\.dockerignore|nginx\.conf)$/i;

/** Java: the JAR is built only from the POM, the Maven wrapper config, src/ and Config.properties. */
function isJavaBuildInput(path: string): boolean {
  return path === 'pom.xml' || path === 'Config.properties' || path.startsWith('.mvn/') || path.startsWith('src/');
}

export function isBuildInput(path: string, artifactType: ArtifactType): boolean {
  if (artifactType === 'JAVA_JAR') return isJavaBuildInput(path);
  if (NON_BUILD_DIRS.some((dir) => path.startsWith(dir))) return false;
  return !NON_BUILD_FILE.test(path);
}

export function computeBuildFingerprint(input: FingerprintInput): FingerprintResult {
  const allFiles = flattenExportFiles(input.fileTree);
  const buildInputs = allFiles.filter((f) => isBuildInput(f.path, input.artifactType));
  // An unexpected tree layout (no recognised build input) must never yield a fingerprint
  // that ignores the source, so fall back to hashing every file.
  const flatFiles = (buildInputs.length > 0 ? buildInputs : allFiles)
    .filter((f) => !f.path.startsWith('artifacts/') && !f.path.startsWith('dist/'))
    .sort((a, b) => a.path.localeCompare(b.path));

  const sourceHasher = createHash('sha256');
  for (const file of flatFiles) {
    const fileDigest = createHash('sha256').update(file.content).digest('hex');
    sourceHasher.update(`${file.path}:${fileDigest}\n`);
  }
  const sourceSnapshotHash = sourceHasher.digest('hex');

  const sortedRefs = [...input.conversionResultRefs].sort();
  const sortedPublicConfig = Object.keys(input.publicBuildConfig)
    .sort()
    .reduce<Record<string, string>>((acc, key) => {
      acc[key] = input.publicBuildConfig[key];
      return acc;
    }, {});

  const payload = JSON.stringify({
    scheme: FINGERPRINT_SCHEME,
    organizationId: input.organizationId,
    projectId: input.projectId,
    artifactType: input.artifactType,
    frameworkTarget: input.frameworkTarget,
    outputOption: input.outputOption,
    stylingOption: input.stylingOption,
    includeTypeScriptStrict: input.includeTypeScriptStrict,
    includeUnitTests: input.includeUnitTests,
    conversionResultRefs: sortedRefs,
    sourceSnapshotHash,
    toolchainVersion: input.toolchainVersion,
    templateVersion: input.templateVersion ?? READY_TO_RUN_TEMPLATE_VERSION,
    publicBuildConfig: sortedPublicConfig,
  });

  const fingerprint = createHash('sha256').update(payload).digest('hex');
  return { fingerprint, sourceSnapshotHash };
}

const SECRET_PATTERNS: RegExp[] = [
  /mongodb(?:\+srv)?:\/\/[^\s'"]+/gi,
  /postgres(?:ql)?:\/\/[^\s'"]+/gi,
  /redis:\/\/[^\s'"]+/gi,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /(?:PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)\s*[:=]\s*[^\s\r\n'"]+/gi,
];

export function sanitizeBuildLogs(raw: string, maxChars = 32_768): string {
  let clean = raw ?? '';
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  if (clean.length > maxChars) {
    return `${clean.slice(0, maxChars)}\n... [logs truncated]`;
  }
  return clean;
}
