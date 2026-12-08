import { ConfigService } from '@nestjs/config';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CobolSourceSnapshot } from '../src/modules/conversions/infrastructure/cobol-source-snapshot';
import { LocalDiskStorageAdapter } from '../src/shared/storage/local-disk-storage.adapter';

describe('COBOL source snapshots', () => {
  const organizationId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const projectId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const projectScope = 'sources/' + projectId;
  let root: string;
  let config: ConfigService;
  let storage: LocalDiskStorageAdapter;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'alsm-source-snapshot-test-'));
    config = new ConfigService({ STORAGE_ROOT: root, COBOL_BATCH_EXECUTION_ENABLED: true });
    storage = new LocalDiskStorageAdapter(config);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('pins published uploads and rejects references from another tenant', async () => {
    const initial = await storage.writeFiles(projectScope, [
      { relativePath: 'ORIGINAL.cbl', content: Buffer.from('       IDENTIFICATION DIVISION.\n') },
      { relativePath: 'legacy-vsam.dat', content: Buffer.from('dataset') },
    ]);
    const snapshot = new CobolSourceSnapshot(config, storage);
    const reference = await snapshot.capture(organizationId, projectId);
    if (!reference) throw new Error('Expected a snapshot for the fixture');
    await storage.writeFiles(projectScope, [
      { relativePath: 'NEW.cpy', content: Buffer.from('       01 NEW-FIELD PIC X.\n') },
    ]);
    const target = path.join(root, 'work');
    const files = await snapshot.prepare(
      organizationId,
      projectId,
      reference,
      ['engine-v1'],
      target,
    );
    const name = initial.slice(projectScope.length + 1) + '/ORIGINAL.cbl';
    expect(files).toEqual(new Set([name]));
    expect(await fs.readFile(path.join(target, name), 'utf8')).toContain('IDENTIFICATION DIVISION');
    await expect(
      snapshot.prepare('cccccccccccccccccccccccc', projectId, reference, ['engine-v1'], target),
    ).rejects.toThrow('does not belong');
  });

  it('keeps the verified bytes on a warm read and rejects a cold read after out-of-band mutation', async () => {
    const initial = await storage.writeFiles(projectScope, [
      { relativePath: 'ORIGINAL.cbl', content: Buffer.from('       IDENTIFICATION DIVISION.\n') },
    ]);
    const snapshots = new CobolSourceSnapshot(config, storage);
    const reference = await snapshots.capture(organizationId, projectId);
    if (!reference) throw new Error('Expected a snapshot for the fixture');
    const name = initial.slice(projectScope.length + 1) + '/ORIGINAL.cbl';
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await snapshots.prepare(organizationId, projectId, reference, ['engine-v1'], first);
    await fs.writeFile(
      path.join(storage.resolvePath(initial), 'ORIGINAL.cbl'),
      'modified before execution',
    );
    await snapshots.prepare(organizationId, projectId, reference, ['engine-v1'], second);
    expect(await fs.readFile(path.join(second, name))).toEqual(
      await fs.readFile(path.join(first, name)),
    );
    await expect(
      snapshots.prepare(
        organizationId,
        projectId,
        reference,
        ['engine-v2'],
        path.join(root, 'third'),
      ),
    ).rejects.toThrow('no longer match');
  });

  it('keeps the legacy route for equally ranked copybooks with conflicting content', async () => {
    await storage.writeFiles(projectScope, [
      { relativePath: 'FIELDS.cpy', content: Buffer.from('       01 FIELD-A PIC X.\n') },
    ]);
    await storage.writeFiles(projectScope, [
      { relativePath: 'fields.CPY', content: Buffer.from('       01 FIELD-B PIC X.\n') },
    ]);
    const snapshots = new CobolSourceSnapshot(config, storage);
    await expect(snapshots.capture(organizationId, projectId)).resolves.toBeUndefined();
  });
});
