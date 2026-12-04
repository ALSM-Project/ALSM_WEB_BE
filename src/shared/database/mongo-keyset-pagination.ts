import { BadRequestException } from '@nestjs/common';
import { FilterQuery, Model, Types, mongo } from 'mongoose';
import {
  clampKeysetLimit,
  DecodedKeysetCursor,
  decodeKeysetCursor,
  encodeKeysetCursor,
  getNestedValue,
  InvalidCursorError,
  KeysetDirection,
  KeysetPaginationMeta,
  KeysetSortField,
  KeysetSortOrder,
  paginateInMemoryWithKeyset,
} from '../pagination/keyset-pagination';

export function paginateInMemoryKeysetOrThrow<T>(
  items: T[],
  options: Parameters<typeof paginateInMemoryWithKeyset<T>>[1],
): { items: T[]; pagination: KeysetPaginationMeta; limit: number } {
  try {
    return paginateInMemoryWithKeyset(items, options);
  } catch (err) {
    throwInvalidCursorBadRequest(err);
  }
}

export function throwInvalidCursorBadRequest(err: unknown): never {
  const message =
    err instanceof InvalidCursorError
      ? err.message
      : 'Invalid or expired pagination cursor';
  throw new BadRequestException({
    code: 'INVALID_CURSOR',
    message,
  });
}

export function parseKeysetCursorOrThrow(
  token: string,
  expected: {
    sortBy?: string;
    sortOrder?: KeysetSortOrder;
    expectedKeyCount?: number;
    filterHash?: string;
    validateObjectId?: boolean;
  } = {},
): DecodedKeysetCursor {
  try {
    return decodeKeysetCursor(token, {
      ...expected,
      validateObjectId: expected.validateObjectId ?? true,
      toObjectId: (hex) => new Types.ObjectId(hex),
    });
  } catch (err) {
    throwInvalidCursorBadRequest(err);
  }
}

export function normalizeMongoSortSpecs(
  sortSpecs: KeysetSortField[],
): { primarySpecs: KeysetSortField[]; tieDir: 1 | -1 } {
  const primarySpecs = sortSpecs.filter((s) => s.field !== '_id');
  const tieSpec = sortSpecs.find((s) => s.field === '_id');
  const tieDir: 1 | -1 = tieSpec?.direction ?? primarySpecs[0]?.direction ?? -1;
  return { primarySpecs, tieDir };
}

export function buildSortObject(
  sortSpecs: KeysetSortField[],
  direction: KeysetDirection = 'next',
): Record<string, 1 | -1> {
  const { primarySpecs, tieDir } = normalizeMongoSortSpecs(sortSpecs);
  const flip = direction === 'prev' ? -1 : 1;
  const out: Record<string, 1 | -1> = {};
  for (const spec of primarySpecs) {
    out[spec.field] = (spec.direction * flip) as 1 | -1;
  }
  out._id = (tieDir * flip) as 1 | -1;
  return out;
}

function mergeEqWithTail(
  field: string,
  value: unknown,
  tail: Record<string, unknown>,
): Record<string, unknown> {
  if (!(field in tail) && !('$and' in tail) && !('$or' in tail)) {
    return { [field]: value, ...tail };
  }
  return { $and: [{ [field]: value }, tail] };
}

export function buildMongoKeysetFilter(
  sortSpecs: KeysetSortField[],
  cursorValues: unknown[],
  cursorId: Types.ObjectId | string,
  direction: KeysetDirection,
): Record<string, unknown> {
  const { primarySpecs, tieDir } = normalizeMongoSortSpecs(sortSpecs);
  const flip = direction === 'prev' ? -1 : 1;
  const effectiveSorts: KeysetSortField[] = [
    ...primarySpecs.map((s) => ({
      ...s,
      direction: (s.direction * flip) as 1 | -1,
    })),
    { field: '_id', direction: (tieDir * flip) as 1 | -1 },
  ];

  const idValue =
    typeof cursorId === 'string' && Types.ObjectId.isValid(cursorId)
      ? new Types.ObjectId(cursorId)
      : cursorId;

  const buildStep = (index: number): Record<string, unknown> => {
    const spec = effectiveSorts[index];
    if (index === effectiveSorts.length - 1) {
      const op = spec.direction === 1 ? '$gt' : '$lt';
      return { _id: { [op]: idValue } };
    }

    const val = cursorValues[index];
    const tail = buildStep(index + 1);
    const op = spec.direction === 1 ? '$gt' : '$lt';

    if (val === null || val === undefined) {
      if (spec.direction === 1) {
        return {
          $or: [
            mergeEqWithTail(spec.field, null, tail),
            { [spec.field]: { $ne: null } },
          ],
        };
      }
      return mergeEqWithTail(spec.field, null, tail);
    }

    const branches: Record<string, unknown>[] = [
      { [spec.field]: { [op]: val } },
      mergeEqWithTail(spec.field, val, tail),
    ];

    if (spec.direction === -1 && spec.nullable !== false) {
      branches.push({ [spec.field]: null });
    }

    // Adding a monotonic outer bound lets MongoDB seek the B-tree directly to `val`
    // rather than scanning all prior index entries before evaluating `$or`.
    if (spec.direction === 1) {
      return {
        [spec.field]: { $gte: val },
        $or: branches,
      };
    }

    if (spec.nullable === false) {
      return {
        [spec.field]: { $lte: val },
        $or: branches,
      };
    }

    return { $or: branches };
  };

  return buildStep(0);
}

export function mergeMongoFilters(
  baseFilter: Record<string, unknown>,
  extraFilter?: Record<string, unknown>,
): Record<string, unknown> {
  if (!extraFilter || Object.keys(extraFilter).length === 0) {
    return baseFilter;
  }
  if (!baseFilter || Object.keys(baseFilter).length === 0) {
    return extraFilter;
  }
  return { $and: [baseFilter, extraFilter] };
}

function extractSortKeys(doc: unknown, primarySpecs: KeysetSortField[]): unknown[] {
  return primarySpecs.map((spec) => {
    const val = getNestedValue(doc, spec.field);
    return val === undefined ? null : val;
  });
}

function extractDocId(doc: unknown): string {
  const rec = doc as { _id?: unknown; id?: unknown };
  const raw = rec?._id ?? rec?.id;
  return raw !== undefined && raw !== null ? String(raw) : '';
}

export interface ExecuteKeysetOptions {
  sortSpecs: KeysetSortField[];
  sortBy: string;
  sortOrder: KeysetSortOrder;
  cursor?: string;
  limit?: number;
  defaultLimit?: number;
  maxLimit?: number;
  filterHash?: string;
}

export async function executeMongooseKeyset(
  options: ExecuteKeysetOptions & {
    model: Model<any>;
    baseFilter: FilterQuery<any>;
    populate?: Array<string | { path: string; select?: string }>;
    select?: string;
    lean?: boolean;
  },
): Promise<{ docs: any[]; pagination: KeysetPaginationMeta; limit: number }> {
  const { primarySpecs } = normalizeMongoSortSpecs(options.sortSpecs);
  const limit = clampKeysetLimit(
    options.limit,
    options.defaultLimit ?? 20,
    options.maxLimit ?? 100,
  );

  const decoded = options.cursor
    ? parseKeysetCursorOrThrow(options.cursor, {
        sortBy: options.sortBy,
        sortOrder: options.sortOrder,
        expectedKeyCount: primarySpecs.length,
        filterHash: options.filterHash,
        validateObjectId: true,
      })
    : null;

  const direction: KeysetDirection = decoded?.direction ?? 'next';
  const querySort = buildSortObject(options.sortSpecs, direction);
  const keysetFilter = decoded
    ? buildMongoKeysetFilter(
        options.sortSpecs,
        decoded.values,
        decoded.id,
        direction,
      )
    : undefined;

  const combinedFilter = mergeMongoFilters(
    options.baseFilter as Record<string, unknown>,
    keysetFilter,
  ) as FilterQuery<any>;

  let query = options.model.find(combinedFilter);
  if (options.populate) {
    for (const pop of options.populate) {
      if (typeof pop === 'string') {
        query = query.populate(pop);
      } else {
        query = query.populate(pop.path, pop.select);
      }
    }
  }
  if (options.select) {
    query = query.select(options.select);
  }
  query = query.sort(querySort).limit(limit + 1);
  if (options.lean && typeof (query as any).lean === 'function') {
    query = (query as any).lean();
  }

  const rows: any[] = await query.exec();
  const hasMoreInQueryDir = rows.length > limit;
  const sliced = hasMoreInQueryDir ? rows.slice(0, limit) : rows;

  if (direction === 'prev') {
    sliced.reverse();
  }

  let hasNextPage: boolean;
  let hasPreviousPage: boolean;

  if (!decoded) {
    hasPreviousPage = false;
    hasNextPage = hasMoreInQueryDir;
  } else if (direction === 'next') {
    hasNextPage = hasMoreInQueryDir;
    const anchorDoc = sliced[0];
    const anchorValues = anchorDoc
      ? extractSortKeys(anchorDoc, primarySpecs)
      : decoded.values;
    const anchorId = anchorDoc ? extractDocId(anchorDoc) : decoded.id;
    const reverseFilter = mergeMongoFilters(
      options.baseFilter as Record<string, unknown>,
      buildMongoKeysetFilter(options.sortSpecs, anchorValues, anchorId, 'prev'),
    ) as FilterQuery<any>;
    const reverseSort = buildSortObject(options.sortSpecs, 'prev');
    hasPreviousPage = await checkMongooseExists(options.model, reverseFilter, reverseSort);
  } else {
    hasPreviousPage = hasMoreInQueryDir;
    const anchorDoc = sliced[sliced.length - 1];
    const anchorValues = anchorDoc
      ? extractSortKeys(anchorDoc, primarySpecs)
      : decoded.values;
    const anchorId = anchorDoc ? extractDocId(anchorDoc) : decoded.id;
    const forwardFilter = mergeMongoFilters(
      options.baseFilter as Record<string, unknown>,
      buildMongoKeysetFilter(options.sortSpecs, anchorValues, anchorId, 'next'),
    ) as FilterQuery<any>;
    const forwardSort = buildSortObject(options.sortSpecs, 'next');
    hasNextPage = await checkMongooseExists(options.model, forwardFilter, forwardSort);
  }

  const first = sliced[0];
  const last = sliced[sliced.length - 1];

  const pagination: KeysetPaginationMeta = {
    nextCursor:
      hasNextPage && last
        ? encodeKeysetCursor({
            direction: 'next',
            sortBy: options.sortBy,
            sortOrder: options.sortOrder,
            sortKeys: extractSortKeys(last, primarySpecs),
            id: extractDocId(last),
            filterHash: options.filterHash,
          })
        : null,
    previousCursor:
      hasPreviousPage && first
        ? encodeKeysetCursor({
            direction: 'prev',
            sortBy: options.sortBy,
            sortOrder: options.sortOrder,
            sortKeys: extractSortKeys(first, primarySpecs),
            id: extractDocId(first),
            filterHash: options.filterHash,
          })
        : null,
    hasNextPage,
    hasPreviousPage,
  };

  return { docs: sliced, pagination, limit };
}

async function checkMongooseExists(
  model: Model<any>,
  filter: FilterQuery<any>,
  sort: Record<string, 1 | -1>,
): Promise<boolean> {
  if (typeof (model as any).findOne === 'function') {
    const q = (model as any).findOne(filter, { _id: 1 });
    if (q && typeof q.sort === 'function') {
      const sorted = q.sort(sort);
      const leaned = typeof sorted.lean === 'function' ? sorted.lean() : sorted;
      const doc = typeof leaned.exec === 'function' ? await leaned.exec() : await leaned;
      return Boolean(doc);
    }
    if (q && typeof q.exec === 'function') {
      return Boolean(await q.exec());
    }
    if (q && typeof q.then === 'function') {
      return Boolean(await q);
    }
  }
  return false;
}

export async function executeNativeCollectionKeyset(
  options: ExecuteKeysetOptions & {
    collection: mongo.Collection;
    baseFilter: Record<string, unknown>;
    projection?: Record<string, 0 | 1>;
  },
): Promise<{ docs: any[]; pagination: KeysetPaginationMeta; limit: number }> {
  const { primarySpecs } = normalizeMongoSortSpecs(options.sortSpecs);
  const limit = clampKeysetLimit(
    options.limit,
    options.defaultLimit ?? 15,
    options.maxLimit ?? 50,
  );

  const decoded = options.cursor
    ? parseKeysetCursorOrThrow(options.cursor, {
        sortBy: options.sortBy,
        sortOrder: options.sortOrder,
        expectedKeyCount: primarySpecs.length,
        filterHash: options.filterHash,
        validateObjectId: true,
      })
    : null;

  const direction: KeysetDirection = decoded?.direction ?? 'next';
  const querySort = buildSortObject(options.sortSpecs, direction);
  const keysetFilter = decoded
    ? buildMongoKeysetFilter(
        options.sortSpecs,
        decoded.values,
        decoded.id,
        direction,
      )
    : undefined;

  const combinedFilter = mergeMongoFilters(options.baseFilter, keysetFilter);

  const cursor = options.collection.find(
    combinedFilter,
    options.projection ? { projection: options.projection } : undefined,
  );
  const rows: any[] = await cursor.sort(querySort).limit(limit + 1).toArray();

  const hasMoreInQueryDir = rows.length > limit;
  const sliced = hasMoreInQueryDir ? rows.slice(0, limit) : rows;
  if (direction === 'prev') {
    sliced.reverse();
  }

  let hasNextPage: boolean;
  let hasPreviousPage: boolean;

  if (!decoded) {
    hasPreviousPage = false;
    hasNextPage = hasMoreInQueryDir;
  } else if (direction === 'next') {
    hasNextPage = hasMoreInQueryDir;
    const anchorDoc = sliced[0];
    const anchorValues = anchorDoc
      ? extractSortKeys(anchorDoc, primarySpecs)
      : decoded.values;
    const anchorId = anchorDoc ? extractDocId(anchorDoc) : decoded.id;
    const reverseFilter = mergeMongoFilters(
      options.baseFilter,
      buildMongoKeysetFilter(options.sortSpecs, anchorValues, anchorId, 'prev'),
    );
    const reverseDoc = await options.collection.findOne(reverseFilter, {
      projection: { _id: 1 },
      sort: buildSortObject(options.sortSpecs, 'prev'),
    });
    hasPreviousPage = Boolean(reverseDoc);
  } else {
    hasPreviousPage = hasMoreInQueryDir;
    const anchorDoc = sliced[sliced.length - 1];
    const anchorValues = anchorDoc
      ? extractSortKeys(anchorDoc, primarySpecs)
      : decoded.values;
    const anchorId = anchorDoc ? extractDocId(anchorDoc) : decoded.id;
    const forwardFilter = mergeMongoFilters(
      options.baseFilter,
      buildMongoKeysetFilter(options.sortSpecs, anchorValues, anchorId, 'next'),
    );
    const forwardDoc = await options.collection.findOne(forwardFilter, {
      projection: { _id: 1 },
      sort: buildSortObject(options.sortSpecs, 'next'),
    });
    hasNextPage = Boolean(forwardDoc);
  }

  const first = sliced[0];
  const last = sliced[sliced.length - 1];

  const pagination: KeysetPaginationMeta = {
    nextCursor:
      hasNextPage && last
        ? encodeKeysetCursor({
            direction: 'next',
            sortBy: options.sortBy,
            sortOrder: options.sortOrder,
            sortKeys: extractSortKeys(last, primarySpecs),
            id: extractDocId(last),
            filterHash: options.filterHash,
          })
        : null,
    previousCursor:
      hasPreviousPage && first
        ? encodeKeysetCursor({
            direction: 'prev',
            sortBy: options.sortBy,
            sortOrder: options.sortOrder,
            sortKeys: extractSortKeys(first, primarySpecs),
            id: extractDocId(first),
            filterHash: options.filterHash,
          })
        : null,
    hasNextPage,
    hasPreviousPage,
  };

  return { docs: sliced, pagination, limit };
}
