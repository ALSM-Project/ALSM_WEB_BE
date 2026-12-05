import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  clampKeysetLimit,
  computeQueryFingerprint,
  decodeKeysetCursor,
  encodeKeysetCursor,
  InvalidCursorError,
  paginateInMemoryWithKeyset,
} from '../src/shared/pagination/keyset-pagination';
import {
  buildMongoKeysetFilter,
  parseKeysetCursorOrThrow,
} from '../src/shared/database/mongo-keyset-pagination';

interface SampleItem {
  id: string;
  name: string;
  score: number | null | undefined;
  createdAt: Date;
  status: 'OPEN' | 'CLOSED';
}

describe('Keyset Pagination Utilities (unit)', () => {
  describe('cursor encode/decode security and validation', () => {
    it('round-trips typed cursor values (Date, number, boolean, string, null, ObjectId)', () => {
      const createdAt = new Date('2026-06-01T10:30:00.123Z');
      const oid = new Types.ObjectId('65f000000000000000000010');
      const filterHash = computeQueryFingerprint({ status: 'OPEN', search: 'acme' });

      const token = encodeKeysetCursor({
        direction: 'next',
        sortBy: 'createdAt',
        sortOrder: 'desc',
        sortKeys: [createdAt, 42, true, 'alpha', null, oid],
        id: oid.toHexString(),
        filterHash,
      });

      const decoded = decodeKeysetCursor(token, {
        sortBy: 'createdAt',
        sortOrder: 'desc',
        expectedKeyCount: 6,
        filterHash,
        validateObjectId: true,
        toObjectId: (hex) => new Types.ObjectId(hex),
      });

      expect(decoded.direction).toBe('next');
      expect(decoded.sortBy).toBe('createdAt');
      expect(decoded.sortOrder).toBe('desc');
      expect(decoded.id).toBe(oid.toHexString());
      expect((decoded.values[0] as Date).toISOString()).toBe(createdAt.toISOString());
      expect(decoded.values[1]).toBe(42);
      expect(decoded.values[2]).toBe(true);
      expect(decoded.values[3]).toBe('alpha');
      expect(decoded.values[4]).toBeNull();
      expect(String(decoded.values[5])).toBe(oid.toHexString());
    });

    it('rejects malformed, tampered, expired, and filter-mismatched cursors', () => {
      const filterHash = computeQueryFingerprint({ status: 'OPEN', search: 'alpha' });
      const token = encodeKeysetCursor({
        direction: 'next',
        sortBy: 'createdAt',
        sortOrder: 'desc',
        sortKeys: [new Date('2026-06-01T00:00:00Z')],
        id: '65f000000000000000000001',
        filterHash,
      });

      const [payloadB64, sig] = token.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({
          v: 1,
          d: 'next',
          s: 'createdAt',
          o: 'desc',
          k: [{ t: 'num', v: 999 }],
          id: '65f000000000000000000001',
          fh: filterHash,
          exp: Date.now() + 60_000,
        }),
        'utf8',
      ).toString('base64url');

      expect(() => decodeKeysetCursor('not-a-valid-cursor')).toThrow(InvalidCursorError);
      expect(() => decodeKeysetCursor(`${tamperedPayload}.${sig}`)).toThrow(InvalidCursorError);
      expect(() => decodeKeysetCursor(`${payloadB64}.${sig.slice(0, -2)}xx`)).toThrow(
        InvalidCursorError,
      );

      // Expired token
      const expired = encodeKeysetCursor({
        direction: 'next',
        sortBy: 'createdAt',
        sortOrder: 'desc',
        sortKeys: [new Date()],
        id: '65f000000000000000000001',
        ttlMs: -1000,
      });
      expect(() => decodeKeysetCursor(expired)).toThrow(InvalidCursorError);

      // Filter / sort mismatches throw BadRequestException via parseKeysetCursorOrThrow
      expect(() =>
        parseKeysetCursorOrThrow(token, {
          sortBy: 'createdAt',
          sortOrder: 'desc',
          expectedKeyCount: 1,
          filterHash: computeQueryFingerprint({ status: 'CLOSED', search: 'alpha' }),
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        parseKeysetCursorOrThrow(token, {
          sortBy: 'createdAt',
          sortOrder: 'asc',
          expectedKeyCount: 1,
          filterHash,
        }),
      ).toThrow(BadRequestException);
    });

    it('normalizes fingerprints independently of key order and empty/undefined values', () => {
      const fp1 = computeQueryFingerprint({ a: 'x', b: undefined, c: '', d: 10 });
      const fp2 = computeQueryFingerprint({ d: 10, a: 'x', extra: null });
      expect(fp1).toBe(fp2);
    });

    it('clamps page size safely', () => {
      expect(clampKeysetLimit(undefined, 20, 100)).toBe(20);
      expect(clampKeysetLimit(0, 20, 100)).toBe(20);
      expect(clampKeysetLimit(999, 20, 100)).toBe(100);
      expect(clampKeysetLimit(15, 20, 100)).toBe(15);
    });
  });

  describe('paginateInMemoryWithKeyset', () => {
    const baseTime = new Date('2026-06-10T00:00:00Z').getTime();
    const dataset: SampleItem[] = [
      { id: '01', name: 'Bravo', score: 10, createdAt: new Date(baseTime + 1000), status: 'OPEN' },
      { id: '02', name: 'Alpha', score: 10, createdAt: new Date(baseTime + 1000), status: 'OPEN' },
      { id: '03', name: 'Delta', score: 30, createdAt: new Date(baseTime + 3000), status: 'OPEN' },
      { id: '04', name: 'Charlie', score: 20, createdAt: new Date(baseTime + 2000), status: 'CLOSED' },
      { id: '05', name: 'Echo', score: null, createdAt: new Date(baseTime + 5000), status: 'OPEN' },
      { id: '06', name: 'Foxtrot', score: undefined, createdAt: new Date(baseTime + 4000), status: 'OPEN' },
      { id: '07', name: 'Golf', score: 40, createdAt: new Date(baseTime + 6000), status: 'OPEN' },
    ];

    it('handles first page, forward pagination, backward pagination, and last page in asc & desc', () => {
      const fh = computeQueryFingerprint({ sortBy: 'createdAt', sortOrder: 'desc' });
      const opts = {
        sortBy: 'createdAt',
        sortOrder: 'desc' as const,
        sortSpecs: [
          { field: 'createdAt', direction: -1 as const },
          { field: '_id', direction: -1 as const },
        ],
        getId: (item: SampleItem) => item.id,
        limit: 3,
        filterHash: fh,
      };

      const p1 = paginateInMemoryWithKeyset(dataset, opts);
      expect(p1.items.map((x) => x.id)).toEqual(['07', '05', '06']);
      expect(p1.pagination.hasPreviousPage).toBe(false);
      expect(p1.pagination.previousCursor).toBeNull();
      expect(p1.pagination.hasNextPage).toBe(true);
      expect(p1.pagination.nextCursor).toBeTruthy();

      const p2 = paginateInMemoryWithKeyset(dataset, { ...opts, cursor: p1.pagination.nextCursor! });
      expect(p2.items.map((x) => x.id)).toEqual(['03', '04', '02']);
      expect(p2.pagination.hasPreviousPage).toBe(true);
      expect(p2.pagination.hasNextPage).toBe(true);

      const p3 = paginateInMemoryWithKeyset(dataset, { ...opts, cursor: p2.pagination.nextCursor! });
      expect(p3.items.map((x) => x.id)).toEqual(['01']);
      expect(p3.pagination.hasNextPage).toBe(false);
      expect(p3.pagination.nextCursor).toBeNull();
      expect(p3.pagination.hasPreviousPage).toBe(true);

      // Go back from p3 -> p2 -> p1
      const backTo2 = paginateInMemoryWithKeyset(dataset, {
        ...opts,
        cursor: p3.pagination.previousCursor!,
      });
      expect(backTo2.items.map((x) => x.id)).toEqual(['03', '04', '02']);
      expect(backTo2.pagination.hasPreviousPage).toBe(true);
      expect(backTo2.pagination.hasNextPage).toBe(true);

      const backTo1 = paginateInMemoryWithKeyset(dataset, {
        ...opts,
        cursor: backTo2.pagination.previousCursor!,
      });
      expect(backTo1.items.map((x) => x.id)).toEqual(['07', '05', '06']);
      expect(backTo1.pagination.hasPreviousPage).toBe(false);
      expect(backTo1.pagination.hasNextPage).toBe(true);
    });

    it('handles null and missing sort keys in asc and desc order without skipping', () => {
      const ascOpts = {
        sortBy: 'score',
        sortOrder: 'asc' as const,
        sortSpecs: [
          { field: 'score', direction: 1 as const, nullable: true },
          { field: '_id', direction: 1 as const },
        ],
        getId: (item: SampleItem) => item.id,
        limit: 2,
      };

      const seenAsc: string[] = [];
      let cur: string | undefined;
      for (let i = 0; i < 10; i++) {
        const res = paginateInMemoryWithKeyset(dataset, { ...ascOpts, cursor: cur });
        seenAsc.push(...res.items.map((x) => x.id));
        if (!res.pagination.hasNextPage || !res.pagination.nextCursor) break;
        cur = res.pagination.nextCursor;
      }
      // Null/missing ('05', '06') come first in asc, followed by 10 ('01', '02'), 20 ('04'), 30 ('03'), 40 ('07')
      expect(seenAsc).toEqual(['05', '06', '01', '02', '04', '03', '07']);

      const descOpts = {
        sortBy: 'score',
        sortOrder: 'desc' as const,
        sortSpecs: [
          { field: 'score', direction: -1 as const, nullable: true },
          { field: '_id', direction: -1 as const },
        ],
        getId: (item: SampleItem) => item.id,
        limit: 2,
      };
      const seenDesc: string[] = [];
      let curDesc: string | undefined;
      for (let i = 0; i < 10; i++) {
        const res = paginateInMemoryWithKeyset<SampleItem>(dataset, {
          ...descOpts,
          cursor: curDesc,
        });
        seenDesc.push(...res.items.map((x) => x.id));
        if (!res.pagination.hasNextPage || !res.pagination.nextCursor) break;
        curDesc = res.pagination.nextCursor;
      }
      expect(seenDesc).toEqual(['07', '03', '04', '02', '01', '06', '05']);
    });

    it('remains stable when items are inserted or deleted between pages', () => {
      const opts = {
        sortBy: 'createdAt',
        sortOrder: 'desc' as const,
        sortSpecs: [{ field: 'createdAt', direction: -1 as const }],
        getId: (item: SampleItem) => item.id,
        limit: 2,
      };

      const p1 = paginateInMemoryWithKeyset(dataset, opts);
      expect(p1.items.map((x) => x.id)).toEqual(['07', '05']);

      // Simulate inserting a newer record ('08') and deleting '07' before requesting page 2
      const mutated: SampleItem[] = [
        { id: '08', name: 'Hotel', score: 50, createdAt: new Date(baseTime + 9000), status: 'OPEN' },
        ...dataset.filter((d) => d.id !== '07'),
      ];

      const p2 = paginateInMemoryWithKeyset(mutated, { ...opts, cursor: p1.pagination.nextCursor! });
      expect(p2.items.map((x) => x.id)).toEqual(['06', '03']);
    });
  });

  describe('buildMongoKeysetFilter structure', () => {
    it('builds composite $or tuple comparison with nullable fallback on desc', () => {
      const oid = new Types.ObjectId('65f000000000000000000010');
      const filter = buildMongoKeysetFilter(
        [{ field: 'score', direction: -1, nullable: true }],
        [20],
        oid,
        'next',
      );
      expect(filter).toEqual({
        $or: [
          { score: { $lt: 20 } },
          { score: 20, _id: { $lt: oid } },
          { score: null },
        ],
      });

      const nonNullableDesc = buildMongoKeysetFilter(
        [{ field: 'createdAt', direction: -1, nullable: false }],
        [new Date('2026-06-10T00:00:00.000Z')],
        oid,
        'next',
      );
      expect(nonNullableDesc).toEqual({
        createdAt: { $lte: new Date('2026-06-10T00:00:00.000Z') },
        $or: [
          { createdAt: { $lt: new Date('2026-06-10T00:00:00.000Z') } },
          { createdAt: new Date('2026-06-10T00:00:00.000Z'), _id: { $lt: oid } },
        ],
      });
    });
  });
});
