import { BadRequestException } from '@nestjs/common';
import mongoose, { Connection, Schema, Types } from 'mongoose';
import {
  computeQueryFingerprint,
  encodeKeysetCursor,
} from '../src/shared/pagination/keyset-pagination';
import {
  buildMongoKeysetFilter,
  buildSortObject,
  executeMongooseKeyset,
  executeNativeCollectionKeyset,
  mergeMongoFilters,
} from '../src/shared/database/mongo-keyset-pagination';

interface TestRecord {
  _id: Types.ObjectId;
  organizationId: string;
  status: 'OPEN' | 'CLOSED';
  title: string;
  priority?: number | null;
  createdAt: Date;
}

// Opt in only against a disposable local database. Never use the application URI.
const uri = process.env.KEYSET_TEST_MONGODB_URI;
const integration = uri ? describe : describe.skip;

integration('Keyset Pagination MongoDB Integration & Explain Stats', () => {
  let conn: Connection;
  let TestModel: mongoose.Model<TestRecord>;
  const mongoUri = uri || `mongodb://127.0.0.1:27017/alsm_keyset_test_${Date.now()}`;

  beforeAll(async () => {
    conn = await mongoose
      .createConnection(mongoUri, { serverSelectionTimeoutMS: 5000 })
      .asPromise();

    const TestSchema = new Schema<TestRecord>(
      {
        organizationId: { type: String, required: true },
        status: { type: String, enum: ['OPEN', 'CLOSED'], required: true },
        title: { type: String, required: true },
        priority: { type: Number, required: false },
        createdAt: { type: Date, required: true },
      },
      { collection: 'keyset_test_records', versionKey: false },
    );

    TestSchema.index({ createdAt: -1, _id: -1 });
    TestSchema.index({ createdAt: 1, _id: 1 });
    TestSchema.index({ organizationId: 1, status: 1, createdAt: -1, _id: -1 });
    TestSchema.index({ organizationId: 1, priority: -1, _id: -1 });
    TestSchema.index({ organizationId: 1, priority: 1, _id: 1 });

    TestModel = conn.model<TestRecord>('KeysetTestRecord', TestSchema);
    await TestModel.syncIndexes();
  }, 20000);

  afterAll(async () => {
    if (conn) {
      await conn.dropDatabase();
      await conn.close();
    }
  }, 15000);

  beforeEach(async () => {
    await TestModel.deleteMany({});
  });

  async function seedStandardDataset(): Promise<TestRecord[]> {
    const tTie = new Date('2026-07-01T12:00:00.000Z');
    const docs: Partial<TestRecord>[] = [
      // Distinct newer dates
      {
        _id: new Types.ObjectId('668200000000000000000010'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Alpha Project',
        priority: 50,
        createdAt: new Date('2026-07-05T12:00:00.000Z'),
      },
      {
        _id: new Types.ObjectId('668200000000000000000009'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Beta Migration',
        priority: 40,
        createdAt: new Date('2026-07-04T12:00:00.000Z'),
      },
      {
        _id: new Types.ObjectId('668200000000000000000008'),
        organizationId: 'org-a',
        status: 'CLOSED',
        title: 'Closed Item',
        priority: 45,
        createdAt: new Date('2026-07-03T12:00:00.000Z'),
      },
      // 4 documents with identical createdAt (duplicate sort key -> tie-breaker _id)
      {
        _id: new Types.ObjectId('668200000000000000000007'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Tie Gamma',
        priority: 20,
        createdAt: tTie,
      },
      {
        _id: new Types.ObjectId('668200000000000000000006'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Tie Delta',
        priority: 20,
        createdAt: tTie,
      },
      {
        _id: new Types.ObjectId('668200000000000000000005'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Tie Epsilon',
        priority: null,
        createdAt: tTie,
      },
      {
        _id: new Types.ObjectId('668200000000000000000004'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Tie Zeta',
        // priority omitted intentionally (missing field)
        createdAt: tTie,
      },
      // Older docs
      {
        _id: new Types.ObjectId('668200000000000000000003'),
        organizationId: 'org-a',
        status: 'OPEN',
        title: 'Legacy Screen',
        priority: 10,
        createdAt: new Date('2026-06-29T12:00:00.000Z'),
      },
      {
        _id: new Types.ObjectId('668200000000000000000002'),
        organizationId: 'org-b',
        status: 'OPEN',
        title: 'Other Org Item',
        priority: 99,
        createdAt: new Date('2026-07-06T12:00:00.000Z'),
      },
    ];
    return (await TestModel.insertMany(docs)) as unknown as TestRecord[];
  }

  it('paginates forward and backward across duplicate sort keys and last page', async () => {
    await seedStandardDataset();

    const baseFilter = { organizationId: 'org-a' };
    const filterHash = computeQueryFingerprint({ ...baseFilter, sortBy: 'createdAt', sortOrder: 'desc' });
    const common = {
      model: TestModel,
      baseFilter,
      sortSpecs: [{ field: 'createdAt', direction: -1 as const, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'desc' as const,
      limit: 3,
      filterHash,
      lean: true,
    };

    // 1. First page without cursor
    const page1 = await executeMongooseKeyset(common);
    expect(page1.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000010',
      '668200000000000000000009',
      '668200000000000000000008',
    ]);
    expect(page1.pagination.hasPreviousPage).toBe(false);
    expect(page1.pagination.previousCursor).toBeNull();
    expect(page1.pagination.hasNextPage).toBe(true);
    expect(page1.pagination.nextCursor).toBeTruthy();

    // 2. Second page -> all inside same createdAt tie (ids 07, 06, 05)
    const page2 = await executeMongooseKeyset({
      ...common,
      cursor: page1.pagination.nextCursor!,
    });
    expect(page2.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000007',
      '668200000000000000000006',
      '668200000000000000000005',
    ]);
    expect(page2.pagination.hasPreviousPage).toBe(true);
    expect(page2.pagination.hasNextPage).toBe(true);

    // 3. Last page -> id 04 (still same tie!) and id 03
    const page3 = await executeMongooseKeyset({
      ...common,
      cursor: page2.pagination.nextCursor!,
    });
    expect(page3.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000004',
      '668200000000000000000003',
    ]);
    expect(page3.pagination.hasNextPage).toBe(false);
    expect(page3.pagination.nextCursor).toBeNull();
    expect(page3.pagination.hasPreviousPage).toBe(true);

    // 4. Go backward from page3 -> exact page2
    const prev2 = await executeMongooseKeyset({
      ...common,
      cursor: page3.pagination.previousCursor!,
    });
    expect(prev2.docs.map((d) => String(d._id))).toEqual(page2.docs.map((d) => String(d._id)));
    expect(prev2.pagination.hasPreviousPage).toBe(true);
    expect(prev2.pagination.hasNextPage).toBe(true);

    // 5. Go backward from page2 -> exact page1
    const prev1 = await executeMongooseKeyset({
      ...common,
      cursor: prev2.pagination.previousCursor!,
    });
    expect(prev1.docs.map((d) => String(d._id))).toEqual(page1.docs.map((d) => String(d._id)));
    expect(prev1.pagination.hasPreviousPage).toBe(false);
    expect(prev1.pagination.previousCursor).toBeNull();
    expect(prev1.pagination.hasNextPage).toBe(true);
  });

  it('prevents duplicates/skips when documents are inserted or deleted mid-pagination', async () => {
    await seedStandardDataset();

    const baseFilter = { organizationId: 'org-a', status: 'OPEN' };
    const common = {
      model: TestModel,
      baseFilter,
      sortSpecs: [{ field: 'createdAt', direction: -1 as const, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'desc' as const,
      limit: 2,
      lean: true,
    };

    const page1 = await executeMongooseKeyset(common);
    expect(page1.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000010',
      '668200000000000000000009',
    ]);

    // Insert a brand new record at the top and delete an already-seen record
    await TestModel.create({
      _id: new Types.ObjectId('668200000000000000000099'),
      organizationId: 'org-a',
      status: 'OPEN',
      title: 'Inserted Mid-Scroll',
      priority: 80,
      createdAt: new Date('2026-07-08T00:00:00.000Z'),
    });
    await TestModel.deleteOne({ _id: new Types.ObjectId('668200000000000000000010') });

    // Page 2 with existing cursor MUST start directly at 07 and 06 without duplicating 09 or skipping 07
    const page2 = await executeMongooseKeyset({
      ...common,
      cursor: page1.pagination.nextCursor!,
    });
    expect(page2.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000007',
      '668200000000000000000006',
    ]);
  });

  it('supports combined filters & regex search + asc/desc sort + invalid cursor rejection', async () => {
    await seedStandardDataset();

    const searchFilter = {
      organizationId: 'org-a',
      status: 'OPEN',
      title: { $regex: 'Tie', $options: 'i' },
    };
    const filterHash = computeQueryFingerprint({ status: 'OPEN', search: 'Tie', sortOrder: 'asc' });

    const page1 = await executeMongooseKeyset({
      model: TestModel,
      baseFilter: searchFilter,
      sortSpecs: [{ field: 'createdAt', direction: 1, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'asc',
      limit: 2,
      filterHash,
      lean: true,
    });
    expect(page1.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000004',
      '668200000000000000000005',
    ]);

    const page2 = await executeMongooseKeyset({
      model: TestModel,
      baseFilter: searchFilter,
      sortSpecs: [{ field: 'createdAt', direction: 1, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'asc',
      limit: 2,
      cursor: page1.pagination.nextCursor!,
      filterHash,
      lean: true,
    });
    expect(page2.docs.map((d) => String(d._id))).toEqual([
      '668200000000000000000006',
      '668200000000000000000007',
    ]);
    expect(page2.pagination.hasNextPage).toBe(false);

    // Passing same cursor after changing search filter must throw BadRequestException
    await expect(
      executeMongooseKeyset({
        model: TestModel,
        baseFilter: { ...searchFilter, title: { $regex: 'Alpha', $options: 'i' } },
        sortSpecs: [{ field: 'createdAt', direction: 1, nullable: false }],
        sortBy: 'createdAt',
        sortOrder: 'asc',
        limit: 2,
        cursor: page1.pagination.nextCursor!,
        filterHash: computeQueryFingerprint({ status: 'OPEN', search: 'Alpha', sortOrder: 'asc' }),
      }),
    ).rejects.toThrow(BadRequestException);

    // Tampered / malformed cursor
    await expect(
      executeMongooseKeyset({
        model: TestModel,
        baseFilter: searchFilter,
        sortSpecs: [{ field: 'createdAt', direction: 1, nullable: false }],
        sortBy: 'createdAt',
        sortOrder: 'asc',
        limit: 2,
        cursor: 'tampered.token',
        filterHash,
      }),
    ).rejects.toThrow(BadRequestException);

    // Expired cursor
    const expiredCursor = encodeKeysetCursor({
      direction: 'next',
      sortBy: 'createdAt',
      sortOrder: 'asc',
      sortKeys: [new Date('2026-07-01T12:00:00.000Z')],
      id: '668200000000000000000004',
      filterHash,
      ttlMs: -5000,
    });
    await expect(
      executeMongooseKeyset({
        model: TestModel,
        baseFilter: searchFilter,
        sortSpecs: [{ field: 'createdAt', direction: 1, nullable: false }],
        sortBy: 'createdAt',
        sortOrder: 'asc',
        limit: 2,
        cursor: expiredCursor,
        filterHash,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('paginates across null and missing sort keys in both asc and desc without skipping', async () => {
    await seedStandardDataset();

    const baseFilter = { organizationId: 'org-a' };

    // ASC: missing & null sort first, then numeric 10, 20, 20, 40, 45, 50
    const collectedAsc: string[] = [];
    let cursorAsc: string | undefined;
    let lastPageCursorAsc: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await executeMongooseKeyset({
        model: TestModel,
        baseFilter,
        sortSpecs: [{ field: 'priority', direction: 1, nullable: true }],
        sortBy: 'priority',
        sortOrder: 'asc',
        limit: 2,
        cursor: cursorAsc,
        lean: true,
      });
      collectedAsc.push(...res.docs.map((d) => String(d._id)));
      lastPageCursorAsc = res.pagination.previousCursor;
      if (!res.pagination.hasNextPage || !res.pagination.nextCursor) break;
      cursorAsc = res.pagination.nextCursor;
    }
    expect(collectedAsc).toEqual([
      '668200000000000000000004', // missing priority (asc null branch, _id asc)
      '668200000000000000000005', // null priority
      '668200000000000000000003', // 10
      '668200000000000000000006', // 20
      '668200000000000000000007', // 20
      '668200000000000000000009', // 40
      '668200000000000000000008', // 45
      '668200000000000000000010', // 50
    ]);
    expect(lastPageCursorAsc).toBeTruthy();

    // DESC: numeric 50..10 first, then null & missing last!
    const collectedDesc: string[] = [];
    const descPages: string[][] = [];
    let cursorDesc: string | undefined;
    let finalPrevCursorDesc: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await executeMongooseKeyset({
        model: TestModel,
        baseFilter,
        sortSpecs: [{ field: 'priority', direction: -1, nullable: true }],
        sortBy: 'priority',
        sortOrder: 'desc',
        limit: 3,
        cursor: cursorDesc,
        lean: true,
      });
      const ids = res.docs.map((d) => String(d._id));
      collectedDesc.push(...ids);
      descPages.push(ids);
      finalPrevCursorDesc = res.pagination.previousCursor;
      if (!res.pagination.hasNextPage || !res.pagination.nextCursor) break;
      cursorDesc = res.pagination.nextCursor;
    }
    expect(collectedDesc).toEqual([
      '668200000000000000000010', // 50
      '668200000000000000000008', // 45
      '668200000000000000000009', // 40
      '668200000000000000000007', // 20
      '668200000000000000000006', // 20
      '668200000000000000000003', // 10
      '668200000000000000000005', // null
      '668200000000000000000004', // missing
    ]);

    // Walk backward from the final null/missing page in DESC to verify reverse across null boundary
    const backFromNull = await executeMongooseKeyset({
      model: TestModel,
      baseFilter,
      sortSpecs: [{ field: 'priority', direction: -1, nullable: true }],
      sortBy: 'priority',
      sortOrder: 'desc',
      limit: 3,
      cursor: finalPrevCursorDesc!,
      lean: true,
    });
    expect(backFromNull.docs.map((d) => String(d._id))).toEqual(descPages[1]);
  });

  it('supports native MongoDB collection keyset pagination', async () => {
    await seedStandardDataset();

    const collection = conn.db!.collection('keyset_test_records');
    const p1 = await executeNativeCollectionKeyset({
      collection,
      baseFilter: { organizationId: 'org-a', status: 'OPEN' },
      sortSpecs: [{ field: 'createdAt', direction: -1, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'desc',
      limit: 4,
    });
    expect(p1.docs).toHaveLength(4);
    expect(p1.pagination.hasNextPage).toBe(true);

    const p2 = await executeNativeCollectionKeyset({
      collection,
      baseFilter: { organizationId: 'org-a', status: 'OPEN' },
      sortSpecs: [{ field: 'createdAt', direction: -1, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'desc',
      limit: 4,
      cursor: p1.pagination.nextCursor!,
    });
    expect(p2.docs).toHaveLength(3);
    expect(p2.pagination.hasNextPage).toBe(false);
  });

  it('uses IXSCAN (no COLLSCAN) in MongoDB explain("executionStats") for indexed keyset queries', async () => {
    // Seed 60 documents to give optimizer realistic cardinality
    const bulk: Partial<TestRecord>[] = [];
    for (let i = 0; i < 60; i++) {
      bulk.push({
        organizationId: i % 2 === 0 ? 'org-a' : 'org-b',
        status: i % 3 === 0 ? 'CLOSED' : 'OPEN',
        title: `Doc ${i}`,
        priority: i,
        createdAt: new Date(Date.now() - i * 60_000),
      });
    }
    await TestModel.insertMany(bulk);

    const baseFilter = { organizationId: 'org-a', status: 'OPEN' };
    const page1 = await executeMongooseKeyset({
      model: TestModel,
      baseFilter,
      sortSpecs: [{ field: 'createdAt', direction: -1, nullable: false }],
      sortBy: 'createdAt',
      sortOrder: 'desc',
      limit: 10,
      lean: true,
    });

    const last = page1.docs[page1.docs.length - 1];
    const keysetFilter = buildMongoKeysetFilter(
      [{ field: 'createdAt', direction: -1, nullable: false }],
      [last.createdAt],
      last._id,
      'next',
    );
    const fullFilter = mergeMongoFilters(baseFilter, keysetFilter);
    const sortObj = buildSortObject(
      [{ field: 'createdAt', direction: -1, nullable: false }],
      'next',
    );

    const explainResult = (await conn
      .db!.collection('keyset_test_records')
      .find(fullFilter)
      .sort(sortObj)
      .limit(11)
      .explain('executionStats')) as Record<string, any>;

    const stageJson = JSON.stringify(explainResult.queryPlanner?.winningPlan || {});
    expect(stageJson).toContain('IXSCAN');
    expect(stageJson).not.toContain('COLLSCAN');
    expect(explainResult.executionStats?.nReturned).toBe(10);
    expect(explainResult.executionStats?.totalDocsExamined).toBeLessThanOrEqual(11);
  });
});
