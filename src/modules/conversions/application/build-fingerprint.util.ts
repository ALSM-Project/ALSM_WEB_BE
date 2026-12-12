import { createHash } from 'crypto';
import type { ExportFileItem } from '../domain/export.types';
import type { ArtifactType } from '../infrastructure/build-artifact.schema';

export const READY_TO_RUN_TEMPLATE_VERSION = 'rtr-v1';

export interface FingerprintInput {
  organizationId: string;
  projectId: string;
  artifactType: ArtifactType;
  frameworkTarget: string;
  outputOption: string;
  stylingOption: string;
  includeTypeScriptStrict: boolean;
  includeUnitTests: boolean;
  includeMigratedData: boolean;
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

export function computeBuildFingerprint(input: FingerprintInput): FingerprintResult {
  const flatFiles = flattenExportFiles(input.fileTree)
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
    organizationId: input.organizationId,
    projectId: input.projectId,
    artifactType: input.artifactType,
    frameworkTarget: input.frameworkTarget,
    outputOption: input.outputOption,
    stylingOption: input.stylingOption,
    includeTypeScriptStrict: input.includeTypeScriptStrict,
    includeUnitTests: input.includeUnitTests,
    includeMigratedData: input.includeMigratedData,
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
