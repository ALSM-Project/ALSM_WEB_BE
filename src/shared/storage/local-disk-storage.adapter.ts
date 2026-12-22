import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { StoragePort, StoredFile, StoredFileInput } from './storage.port';
import { mapFilesConcurrently } from '../utils/map-files-concurrently';

/** Local filesystem implementation of StoragePort, rooted at STORAGE_ROOT. Swap for an S3/GridFS adapter later without touching callers. */
@Injectable()
export class LocalDiskStorageAdapter implements StoragePort {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = path.resolve(config.get<string>('STORAGE_ROOT') || './storage');
  }

  async writeFiles(scopeKey: string, files: StoredFileInput[]): Promise<string> {
    const storageReference = [this.sanitizeSegment(scopeKey), randomUUID()].join('/');
    const targetDir = this.resolvePath(storageReference);
    const stagingRoot = this.resolvePath('.alsm-staging');
    await fs.promises.mkdir(stagingRoot, { recursive: true });
    const stagingDir = await fs.promises.mkdtemp(path.join(stagingRoot, 'write-'));
    try {
      await this.writeStaged(stagingDir, files);
      await fs.promises.mkdir(path.dirname(targetDir), { recursive: true });
      await this.moveDirectory(stagingDir, targetDir);
    } finally {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return storageReference;
  }

  private async moveDirectory(sourceDir: string, targetDir: string): Promise<void> {
    const delays = [50, 100, 200, 400];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        await fs.promises.rename(sourceDir, targetDir);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        const transientWinLock = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!transientWinLock) throw error;
        if (attempt < delays.length) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
      }
    }
    await fs.promises.cp(sourceDir, targetDir, { recursive: true });
  }

  private async writeStaged(targetDir: string, files: StoredFileInput[]): Promise<void> {
    const writes = new Map<string, { filePath: string; content: Buffer }>();
    for (const file of files) {
      const filePath = this.resolveWithinDir(targetDir, file.relativePath);
      const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
      writes.set(key, { filePath, content: file.content });
    }
    const directories = [...new Set([...writes.values()].map((file) => path.dirname(file.filePath)))];
    await mapFilesConcurrently(directories, (dir) => fs.promises.mkdir(dir, { recursive: true }));
    await mapFilesConcurrently([...writes.values()], ({ filePath, content }) =>
      fs.promises.writeFile(filePath, content),
    );
  }

  resolvePath(storageReference: string): string {
    return this.resolveWithinDir(this.root, storageReference);
  }

  async readFiles(storageReference: string): Promise<StoredFile[]> {
    const dir = this.resolvePath(storageReference);
    const out: StoredFile[] = [];
    await this.collect(dir, dir, out);
    return out;
  }

  private async collect(rootDir: string, currentDir: string, out: StoredFile[]): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await this.collect(rootDir, fullPath, out);
        } else if (entry.isFile()) {
          out.push({
            relativePath: path.relative(rootDir, fullPath).split(path.sep).join('/'),
            content: await fs.promises.readFile(fullPath),
          });
        }
      }),
    );
  }

  private sanitizeSegment(segment: string): string {
    const parts = segment
      .replace(/\\/g, '/')
      .split('/')
      .filter((part) => part && part !== '.' && part !== '..');
    if (parts.length === 0) {
      throw new Error('Invalid storage scope key');
    }
    return parts.join('/');
  }

  private resolveWithinDir(baseDir: string, relativePath: string): string {
    const base = path.resolve(baseDir);
    const resolved = path.resolve(base, relativePath);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      throw new Error('Path traversal detected in storage reference');
    }
    return resolved;
  }
}
