import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { mapFilesConcurrently } from '../../../shared/utils/map-files-concurrently';
import { STORAGE_PORT, StoragePort } from '../../../shared/storage/storage.port';
import { CobolBatchSourcePort } from '../domain/conversion-job.types';
import { normalizeBundle } from './cics-source-normalizer';

type SourceEntry = [relativePath: string, sha256: string];
type PreparedFile = { relativePath: string; content: Buffer };
type CacheEntry = {
  files: PreparedFile[];
  bytes: number;
  expiresAt: number;
  timer?: NodeJS.Timeout;
};
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 16;
const MAX_SOURCE_BYTES = 200 * 1024 * 1024;
const MAX_SOURCE_FILES = 10_000;
const MAX_BATCH_SIZE = 10;
const NORMALIZER_VERSION = 'ts-cics-latin1-v1';
const SOURCE_EXTENSION = /\.(cbl|cob|cobol|pco|sqb|cpy|cpb|inc|copy)$/i;
const COPYBOOK_EXTENSION = /\.(cpy|cpb|inc|copy)$/i;
const IGNORE_FOLDERS = new Set(['.git', 'target', 'node_modules']);
const hexId = /^[a-f\d]{24}$/i;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

@Injectable()
export class CobolSourceSnapshot implements CobolBatchSourcePort, OnModuleDestroy {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CacheEntry>>();
  private bytes = 0;

  constructor(
    private readonly config: ConfigService,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}

  batchSize(): number | undefined {
    if (
      !this.config.get<boolean>('COBOL_BATCH_EXECUTION_ENABLED') ||
      this.config.get<boolean>('CONVERSION_VERIFY_BUILD')
    )
      return undefined;
    return Math.min(MAX_BATCH_SIZE, this.config.get<number>('COBOL_CONVERSION_BATCH_SIZE') ?? 5);
  }

  private scope(organizationId: string, projectId: string): string {
    if (!hexId.test(organizationId) || !hexId.test(projectId)) {
      throw new Error('Invalid COBOL snapshot scope');
    }
    return 'conversion-snapshots/' + organizationId + '/' + projectId;
  }

  async capture(organizationId: string, projectId: string): Promise<string | undefined> {
    const scope = this.scope(organizationId, projectId);
    const root = this.storage.resolvePath('sources/' + projectId);
    const files: string[] = [];
    let totalBytes = 0;
    const visit = async (relative = ''): Promise<boolean> => {
      const entries = await fs
        .readdir(path.join(root, relative), { withFileTypes: true })
        .catch((error: NodeJS.ErrnoException) => {
          if (!relative && error.code === 'ENOENT') return [];
          throw error;
        });
      for (const entry of entries) {
        const name = relative ? relative + '/' + entry.name : entry.name;
        if (entry.isDirectory() && !IGNORE_FOLDERS.has(entry.name)) {
          if (!(await visit(name))) return false;
        } else if (entry.isFile()) {
          if (!SOURCE_EXTENSION.test(name) && entry.name.includes('.')) continue;
          const size = (await fs.stat(path.join(root, name))).size;
          if (!SOURCE_EXTENSION.test(name) && size >= 1024 * 1024) continue;
          totalBytes += size;
          if (totalBytes > MAX_SOURCE_BYTES || files.length >= MAX_SOURCE_FILES) return false;
          files.push(name);
        }
      }
      return true;
    };
    if (!(await visit()) || !files.length) return;
    const examined = await mapFilesConcurrently(files.sort(), async (relativePath) => {
      const bytes = await this.readSource(projectId, relativePath);
      if (!SOURCE_EXTENSION.test(relativePath) && bytes.includes(0)) return undefined;
      return [relativePath, sha256(bytes)] satisfies SourceEntry;
    });
    const entries = examined.filter((entry): entry is SourceEntry => entry !== undefined);
    if (!entries.length) return;
    // Equal-depth copybooks with conflicting contents depend on legacy discovery order.
    // Keep those projects on the existing path until the resolver has an explicit precedence rule.
    const copybooks = new Map<string, { depth: number; sha256: string; ambiguous: boolean }>();
    for (const [file, digest] of entries) {
      const name = path.posix.basename(file);
      if (!COPYBOOK_EXTENSION.test(name) && name.includes('.')) continue;
      const key = path.posix.parse(name).name.toLowerCase();
      const depth = file.split('/').length;
      const previous = copybooks.get(key);
      if (!previous || depth < previous.depth) {
        copybooks.set(key, { depth, sha256: digest, ambiguous: false });
      } else if (depth === previous.depth && previous.sha256 !== digest) {
        previous.ambiguous = true;
      }
    }
    if ([...copybooks.values()].some(({ ambiguous }) => ambiguous)) return;
    const fingerprint = sha256(JSON.stringify([organizationId, projectId, entries]));
    return this.storage.writeFiles(scope, [
      {
        relativePath: 'manifest.json',
        content: Buffer.from(JSON.stringify({ organizationId, projectId, entries, fingerprint })),
      },
    ]);
  }

  async prepare(
    organizationId: string,
    projectId: string,
    reference: string,
    settings: readonly string[],
    target: string,
  ): Promise<ReadonlySet<string>> {
    const scope = this.scope(organizationId, projectId);
    if (!reference.startsWith(scope + '/') || !uuid.test(reference.slice(scope.length + 1))) {
      throw new Error('COBOL snapshot does not belong to the conversion project');
    }
    const raw = await fs.readFile(
      path.join(this.storage.resolvePath(reference), 'manifest.json'),
      'utf8',
    );
    const manifest = JSON.parse(raw) as {
      organizationId: string;
      projectId: string;
      entries: SourceEntry[];
      fingerprint: string;
    };
    const { entries, fingerprint } = manifest;
    if (
      manifest.organizationId !== organizationId ||
      manifest.projectId !== projectId ||
      !Array.isArray(entries) ||
      !entries.length ||
      fingerprint !== sha256(JSON.stringify([organizationId, projectId, entries]))
    ) {
      throw new Error('Invalid COBOL source snapshot manifest');
    }
    const key = sha256(JSON.stringify([fingerprint, NORMALIZER_VERSION, settings]));
    const prepared = await this.getPrepared(key, projectId, entries);
    const dirs = [
      ...new Set(prepared.files.map((file) => path.dirname(path.join(target, file.relativePath)))),
    ];
    await mapFilesConcurrently(dirs, (dir) => fs.mkdir(dir, { recursive: true }));
    await mapFilesConcurrently(prepared.files, ({ relativePath, content }) =>
      fs.writeFile(path.join(target, relativePath), content),
    );
    return new Set(entries.map(([relativePath]) => relativePath));
  }

  private async readSource(projectId: string, name: string): Promise<Buffer> {
    const parts = name.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
      throw new Error('Invalid COBOL source path');
    }
    let file = this.storage.resolvePath('sources/' + projectId);
    for (const part of parts) {
      file = path.join(file, part);
      if ((await fs.lstat(file)).isSymbolicLink()) throw new Error('Invalid COBOL source link');
    }
    return fs.readFile(file);
  }

  private async getPrepared(
    key: string,
    projectId: string,
    sources: SourceEntry[],
  ): Promise<CacheEntry> {
    for (const [id, item] of this.cache) {
      if (item.expiresAt <= Date.now()) this.evict(id);
    }
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const prepare = this.normalize(projectId, sources)
      .then((entry) => {
        if (entry.bytes <= CACHE_MAX_BYTES) {
          for (const id of this.cache.keys()) {
            if (this.bytes + entry.bytes <= CACHE_MAX_BYTES && this.cache.size < CACHE_MAX_ENTRIES)
              break;
            this.evict(id);
          }
          this.cache.set(key, entry);
          this.bytes += entry.bytes;
          entry.timer = setTimeout(() => this.evict(key), CACHE_TTL_MS);
          entry.timer.unref();
        }
        return entry;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, prepare);
    return prepare;
  }

  private evict(key: string): void {
    const entry = this.cache.get(key);
    if (entry && this.cache.delete(key)) {
      clearTimeout(entry.timer);
      this.bytes -= entry.bytes;
    }
  }

  onModuleDestroy(): void {
    for (const key of this.cache.keys()) this.evict(key);
  }

  private async normalize(projectId: string, sources: SourceEntry[]): Promise<CacheEntry> {
    let total = 0;
    const files = await mapFilesConcurrently(sources, async ([name, digest]) => {
      const bytes = await this.readSource(projectId, name);
      total += bytes.length;
      if (total > MAX_SOURCE_BYTES || sha256(bytes) !== digest) {
        throw new Error('COBOL source bytes no longer match the queued snapshot');
      }
      return { name, content: bytes.toString('latin1') };
    });
    const bundle = normalizeBundle(files);
    const prepared = new Map(
      files.map(({ name, content }) => [name, bundle.rewritten.get(name) ?? content]),
    );
    const programDirs = new Set(
      files
        .filter(({ name }) => /\.(cbl|cob)$/i.test(name))
        .map(({ name }) => path.posix.dirname(name)),
    );
    for (const dir of programDirs) {
      for (const [name, content] of bundle.stubs) prepared.set(path.posix.join(dir, name), content);
    }
    const output = [...prepared].map(([relativePath, content]) => ({
      relativePath,
      content: Buffer.from(content, 'latin1'),
    }));
    return {
      files: output,
      bytes: output.reduce((sum, file) => sum + file.content.length, 0),
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
  }
}
