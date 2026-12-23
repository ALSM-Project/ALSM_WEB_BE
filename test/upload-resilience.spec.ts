import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { UploadConversionSourceService } from '../src/modules/conversions/application/upload-conversion-source.service';
import { UploadSessionService } from '../src/modules/conversions/application/upload-session.service';
import { ConversionType } from '../src/modules/projects/domain/project.types';
import { ScreenSourceType, ScreenStatus } from '../src/modules/screens/domain/screen.types';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as JSZip from 'jszip';

describe('Enterprise Resilient Upload Pipeline (Backend)', () => {
  let tmpStorageDir: string;

  beforeEach(async () => {
    tmpStorageDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'alsm-resilient-upload-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpStorageDir, { recursive: true, force: true });
  });

  function makeStorage() {
    return {
      writeFiles: jest.fn(async (scopeKey: string, files: Array<{ relativePath: string; content: Buffer }>) => {
        const ref = `${scopeKey}/batch-${Math.random().toString(36).slice(2, 8)}`;
        const dir = path.join(tmpStorageDir, ref);
        await fs.promises.mkdir(dir, { recursive: true });
        for (const f of files) {
          await fs.promises.writeFile(path.join(dir, f.relativePath), f.content);
        }
        return ref;
      }),
      resolvePath: jest.fn((ref: string) => path.join(tmpStorageDir, ref)),
      readFiles: jest.fn(async () => []),
    };
  }

  function makeSessionModel() {
    const store = new Map<string, any>();
    return {
      store,
      create: jest.fn(async (doc: any) => {
        const saved: any = {
          _id: new Types.ObjectId(),
          __v: 0,
          ...doc,
          createdAt: new Date(),
          updatedAt: new Date(),
          markModified: jest.fn(),
          save: jest.fn(async (): Promise<any> => saved),
        };
        store.set(doc.sessionId, saved);
        return saved;
      }),
      findOne: jest.fn((query: any) => {
        const resolveDoc = async () => {
          const doc = store.get(query.sessionId);
          if (!doc) return null;
          if (query['batches.idempotencyKey']) {
            const hasBatch = doc.batches.some((b: any) => b.idempotencyKey === query['batches.idempotencyKey']);
            return hasBatch ? doc : null;
          }
          return doc;
        };
        return {
          exec: resolveDoc,
          lean: () => ({ exec: resolveDoc }),
        };
      }),
      findOneAndUpdate: jest.fn((filter: any, update: any) => ({
        exec: async () => {
          let doc = filter.sessionId ? store.get(filter.sessionId) : undefined;
          if (!doc && filter._id) {
            for (const candidate of store.values()) {
              if (String(candidate._id) === String(filter._id)) {
                doc = candidate;
                break;
              }
            }
          }
          if (!doc) return null;
          if (typeof filter.__v === 'number' && doc.__v !== filter.__v) return null;
          if (update.$set) Object.assign(doc, update.$set);
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              doc[k] = (doc[k] ?? 0) + Number(v);
            }
          }
          doc.updatedAt = new Date();
          return doc;
        },
      })),
      updateOne: jest.fn((filter: any, update: any, options?: any) => ({
        exec: async () => {
          const doc = filter.sessionId ? store.get(filter.sessionId) : undefined;
          if (!doc) return { matchedCount: 0, modifiedCount: 0 };
          if (filter.status && typeof filter.status === 'string' && doc.status !== filter.status) {
            return { matchedCount: 0, modifiedCount: 0 };
          }
          if (filter.status?.$ne && doc.status === filter.status.$ne) {
            return { matchedCount: 0, modifiedCount: 0 };
          }
          const negIdem = filter['batches.idempotencyKey']?.$ne;
          if (negIdem && (doc.batches || []).some((b: any) => b.idempotencyKey === negIdem)) {
            return { matchedCount: 0, modifiedCount: 0 };
          }
          if (update.$push?.batches) {
            doc.batches = [...(doc.batches || []), update.$push.batches];
          }
          if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
              if (!k.startsWith('manifest.$[item].')) {
                doc[k] = v;
              }
            }
            const itemFilter = options?.arrayFilters?.[0];
            if (itemFilter) {
              const allowedNames: string[] | undefined = itemFilter['item.fileName']?.$in;
              const excludedStatuses: string[] | undefined = itemFilter['item.status']?.$nin;
              doc.manifest = (doc.manifest || []).map((entry: any) => {
                if (allowedNames && !allowedNames.includes(entry.fileName)) return entry;
                if (excludedStatuses && excludedStatuses.includes(entry.status)) return entry;
                const next = { ...entry };
                for (const [k, v] of Object.entries(update.$set)) {
                  if (k.startsWith('manifest.$[item].')) {
                    next[k.slice('manifest.$[item].'.length)] = v;
                  }
                }
                if (update.$unset) {
                  for (const k of Object.keys(update.$unset)) {
                    if (k.startsWith('manifest.$[item].')) {
                      delete next[k.slice('manifest.$[item].'.length)];
                    }
                  }
                }
                return next;
              });
            }
          }
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              doc[k] = (doc[k] ?? 0) + Number(v);
            }
          }
          doc.updatedAt = new Date();
          return { matchedCount: 1, modifiedCount: 1 };
        },
      })),
      find: jest.fn(() => ({ limit: () => ({ exec: async () => [] }) })),
    };
  }

  it('handles 100 files via bulkUpsertForUpload without sequential per-file create calls', async () => {
    const storage = makeStorage();
    const orgId = new Types.ObjectId().toString();
    const projectId = new Types.ObjectId().toString();
    const userId = new Types.ObjectId().toString();
    const screenService = {
      list: jest.fn(async () => []),
      create: jest.fn(),
      bulkUpsertForUpload: jest.fn(async (inputs: any[]) => ({
        screens: inputs.map((i, idx) => ({
          id: `scr-${idx}`,
          organizationId: i.organizationId,
          projectId: i.projectId,
          name: i.name,
          sourceType: i.sourceType,
          status: ScreenStatus.READY,
          inputReference: i.inputReference,
          sizeBytes: i.sizeBytes,
          createdBy: i.createdBy,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        createdCount: inputs.length,
        failedNames: [],
      })),
      recordDependencyDiagnostics: jest.fn(),
      bulkRecordDependencyDiagnostics: jest.fn(),
    };
    const service = new UploadConversionSourceService(
      storage as any,
      { resolve: jest.fn(async () => ({ id: orgId })) } as any,
      { require: jest.fn() } as any,
      { getForOrganization: jest.fn(async () => ({ id: projectId, conversionType: ConversionType.BMS_DSPF_TO_REACT })) } as any,
      screenService as any,
      { append: jest.fn() } as any,
      { getEffectivePermissions: jest.fn(async () => []) } as any,
    );

    const files = Array.from({ length: 100 }, (_, i) => ({
      originalname: `SCR${String(i).padStart(3, '0')}.bms`,
      buffer: Buffer.from(`MAP${i} DFHMSD TYPE=MAP`),
      size: 20,
    }));

    const result = await service.execute(userId, undefined, projectId, files);
    expect(result.screens).toHaveLength(100);
    expect(screenService.bulkUpsertForUpload).toHaveBeenCalledTimes(1);
    expect(screenService.create).not.toHaveBeenCalled();
  });

  it('is idempotent when the same batch and idempotencyKey are retried', async () => {
    const storage = makeStorage();
    const sessionModel = makeSessionModel();
    const orgId = new Types.ObjectId().toString();
    const projectId = new Types.ObjectId().toString();
    const userId = new Types.ObjectId().toString();
    const screenService = {
      list: jest.fn(async () => []),
      bulkUpsertForUpload: jest.fn(async (inputs: any[]) => ({
        screens: inputs.map((i, idx) => ({
          id: `scr-${idx}`,
          organizationId: i.organizationId,
          projectId: i.projectId,
          name: i.name,
          sourceType: i.sourceType,
          status: ScreenStatus.READY,
          inputReference: i.inputReference,
          createdBy: i.createdBy,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        createdCount: inputs.length,
        failedNames: [],
      })),
      bulkRecordDependencyDiagnostics: jest.fn(),
    };

    const sessionService = new UploadSessionService(
      sessionModel as any,
      storage as any,
      { resolve: jest.fn(async () => ({ id: orgId })) } as any,
      { require: jest.fn() } as any,
      { getForOrganization: jest.fn(async () => ({ id: projectId, conversionType: ConversionType.BMS_DSPF_TO_REACT })) } as any,
      screenService as any,
    );

    const session = await sessionService.createSession(userId, undefined, projectId, [
      { clientFileId: 'c1', fileName: 'LOGIN.bms', sizeBytes: 12 },
    ]);

    const uploadService = new UploadConversionSourceService(
      storage as any,
      { resolve: jest.fn(async () => ({ id: orgId })) } as any,
      { require: jest.fn() } as any,
      { getForOrganization: jest.fn(async () => ({ id: projectId, conversionType: ConversionType.BMS_DSPF_TO_REACT })) } as any,
      screenService as any,
      { append: jest.fn() } as any,
      { getEffectivePermissions: jest.fn(async () => []) } as any,
      undefined,
      sessionService,
    );

    const files = [{ originalname: 'LOGIN.bms', buffer: Buffer.from('BMS CONTENT'), size: 11 }];
    const first = await uploadService.execute(userId, undefined, projectId, files, {
      sessionId: session.sessionId,
      batchId: 'b1',
      idempotencyKey: 'idem-b1',
    });
    const second = await uploadService.execute(userId, undefined, projectId, files, {
      sessionId: session.sessionId,
      batchId: 'b1',
      idempotencyKey: 'idem-b1',
    });

    expect(second).toEqual(first);
    expect(storage.writeFiles).toHaveBeenCalledTimes(1);
    expect(screenService.bulkUpsertForUpload).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('finalizes COBOL sources and copybooks across batches with ZIP=%s even if Redis is unavailable', async (useZip) => {
    const storage = makeStorage();
    const sessionModel = makeSessionModel();
    const orgId = new Types.ObjectId().toString();
    const projectId = new Types.ObjectId().toString();
    const userId = new Types.ObjectId().toString();
    const createdScreens: any[] = [];

    const screenService = {
      list: jest.fn(async () => createdScreens),
      bulkUpsertForUpload: jest.fn(async (inputs: any[]) => {
        const mapped = inputs.map((i, idx) => ({
          id: `scr-${createdScreens.length + idx}`,
          organizationId: i.organizationId,
          projectId: i.projectId,
          name: i.name,
          sourceType: ScreenSourceType.COBOL,
          status: ScreenStatus.READY,
          inputReference: i.inputReference,
          createdBy: i.createdBy,
          createdAt: new Date(),
          updatedAt: new Date(),
        }));
        createdScreens.push(...mapped);
        return { screens: mapped, createdCount: mapped.length, failedNames: [] };
      }),
      bulkRecordDependencyDiagnostics: jest.fn(async () => undefined),
    };

    const failingDispatcher = {
      enqueueFinalize: jest.fn(async () => {
        throw new Error('Redis unavailable');
      }),
    };

    const sessionService = new UploadSessionService(
      sessionModel as any,
      storage as any,
      { resolve: jest.fn(async () => ({ id: orgId })) } as any,
      { require: jest.fn() } as any,
      { getForOrganization: jest.fn(async () => ({ id: projectId, conversionType: ConversionType.COBOL_TO_JAVA })) } as any,
      screenService as any,
      failingDispatcher,
    );

    const program = Buffer.from('       IDENTIFICATION DIVISION.\n       COPY SHARED.\n');
    const archive = new JSZip();
    archive.file('app/PROG1.cbl', program);
    const firstBuffer = useZip ? await archive.generateAsync({ type: 'nodebuffer' }) : program;
    const firstName = useZip ? 'sources.zip' : 'PROG1.cbl';
    const session = await sessionService.createSession(userId, undefined, projectId, [
      { clientFileId: 'c1', fileName: firstName, sizeBytes: firstBuffer.length },
      { clientFileId: 'c2', fileName: 'SHARED.cpy', sizeBytes: 25 },
    ]);

    const uploadService = new UploadConversionSourceService(
      storage as any,
      { resolve: jest.fn(async () => ({ id: orgId })) } as any,
      { require: jest.fn() } as any,
      { getForOrganization: jest.fn(async () => ({ id: projectId, conversionType: ConversionType.COBOL_TO_JAVA })) } as any,
      screenService as any,
      { append: jest.fn() } as any,
      { getEffectivePermissions: jest.fn(async () => []) } as any,
      undefined,
      sessionService,
    );

    // Batch 1: COBOL program without its copybook yet (deferred)
    await uploadService.execute(
      userId,
      undefined,
      projectId,
      [{ originalname: firstName, buffer: firstBuffer, size: firstBuffer.length }],
      { sessionId: session.sessionId, batchId: 'b1', idempotencyKey: 'idem-1', deferDependencyAnalysis: true },
    );
    expect(screenService.bulkRecordDependencyDiagnostics).not.toHaveBeenCalled();

    // Batch 2: Copybook arrives
    await uploadService.execute(
      userId,
      undefined,
      projectId,
      [{ originalname: 'SHARED.cpy', buffer: Buffer.from('       01 WS-REC PIC X(10).\n'), size: 28 }],
      { sessionId: session.sessionId, batchId: 'b2', idempotencyKey: 'idem-2', deferDependencyAnalysis: true },
    );

    // Finalize runs dependency analysis across both batches even when Redis is down
    const finalized = await sessionService.finalizeSession(userId, undefined, projectId, session.sessionId);
    expect(finalized.status).toBe('FINALIZED');
    expect(finalized.manifest.map((entry) => entry.status)).toEqual(['COMPLETED', 'COMPLETED']);
    expect(createdScreens.map((screen) => screen.name)).toEqual(['PROG1.cbl']);
    expect(screenService.bulkRecordDependencyDiagnostics).toHaveBeenCalledTimes(1);
    const calls = (screenService.bulkRecordDependencyDiagnostics as jest.Mock).mock.calls;
    const [updates] = calls[0] as [Array<{ diagnostics: { status: string } }>];
    expect(updates[0].diagnostics.status).toBe('READY_FOR_CONVERSION');
  });

  it('cancels remaining queued files in an upload session', async () => {
    const storage = makeStorage();
    const sessionModel = makeSessionModel();
    const orgId = new Types.ObjectId().toString();
    const projectId = new Types.ObjectId().toString();
    const userId = new Types.ObjectId().toString();

    const sessionService = new UploadSessionService(
      sessionModel as any,
      storage as any,
      { resolve: jest.fn(async () => ({ id: orgId })) } as any,
      { require: jest.fn() } as any,
      { getForOrganization: jest.fn(async () => ({ id: projectId, conversionType: ConversionType.BMS_DSPF_TO_REACT })) } as any,
      {} as any,
    );

    const session = await sessionService.createSession(userId, undefined, projectId, [
      { clientFileId: 'c1', fileName: 'A.bms', sizeBytes: 10 },
      { clientFileId: 'c2', fileName: 'B.bms', sizeBytes: 10 },
    ]);

    const cancelled = await sessionService.cancelSession(userId, undefined, projectId, session.sessionId);
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.manifest.every((m) => m.status === 'CANCELLED')).toBe(true);
  });

  it('rejects empty upload manifest', async () => {
    const sessionService = new UploadSessionService(
      makeSessionModel() as any,
      makeStorage() as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(sessionService.createSession('u1', undefined, 'p1', [])).rejects.toThrow(
      BadRequestException,
    );
  });

  it('rejects a session larger than the configured selection limit before saving a manifest', async () => {
    const sessionModel = makeSessionModel();
    const sessionService = new UploadSessionService(
      sessionModel as any,
      makeStorage() as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      new ConfigService({ MAX_UPLOAD_FILES_PER_SESSION: 1 }),
    );

    await expect(sessionService.createSession('u1', undefined, 'p1', [
      { clientFileId: 'c1', fileName: 'A.bms', sizeBytes: 10 },
      { clientFileId: 'c2', fileName: 'B.bms', sizeBytes: 10 },
    ])).rejects.toMatchObject({
      response: { code: 'MAX_UPLOAD_FILES_PER_SESSION_EXCEEDED', details: { maxFiles: 1 } },
    });
    expect(sessionModel.create).not.toHaveBeenCalled();
  });
});
