import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export type KeysetDirection = 'next' | 'prev';
export type KeysetSortOrder = 'asc' | 'desc';

export interface KeysetSortField {
  field: string;
  direction: 1 | -1;
  nullable?: boolean;
}

export interface KeysetPaginationMeta {
  nextCursor: string | null;
  previousCursor: string | null;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export type SerializedCursorValue =
  | { t: 'null' }
  | { t: 'date'; v: string }
  | { t: 'oid'; v: string }
  | { t: 'num'; v: number }
  | { t: 'bool'; v: boolean }
  | { t: 'str'; v: string };

export interface KeysetCursorPayload {
  v: 1;
  d: KeysetDirection;
  s: string;
  o: KeysetSortOrder;
  k: SerializedCursorValue[];
  id: string;
  fh?: string;
  exp: number;
}

export interface DecodedKeysetCursor {
  direction: KeysetDirection;
  sortBy: string;
  sortOrder: KeysetSortOrder;
  values: unknown[];
  id: string;
  filterHash?: string;
  expiresAt: number;
}

export class InvalidCursorError extends Error {
  constructor(message = 'Invalid or expired pagination cursor') {
    super(message);
    this.name = 'InvalidCursorError';
  }
}

const DEFAULT_CURSOR_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const OBJECT_ID_HEX_RE = /^[a-f\d]{24}$/i;

function getCursorSecret(): string {
  return (
    process.env.CURSOR_HMAC_SECRET ||
    process.env.JWT_ACCESS_SECRET ||
    process.env.MFA_ENCRYPTION_KEY ||
    'alsm-keyset-cursor-dev-fallback-secret'
  );
}

/**
 * Computes a deterministic short SHA-256 fingerprint of query filters and sort options
 * so stale cursors cannot be reused after filters, search, or sort criteria change.
 */
export function computeQueryFingerprint(parts: Record<string, unknown>): string {
  const normalized = canonicalizeValue(parts);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('base64url').slice(0, 16);
}

function canonicalizeValue(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item)).filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj._bsontype === 'ObjectId' && typeof obj.toHexString === 'function') {
      return (obj.toHexString as () => string)();
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const child = canonicalizeValue(obj[key]);
      if (child !== undefined) {
        out[key] = child;
      }
    }
    return out;
  }
  return value;
}

export function getNestedValue(obj: unknown, path: string): unknown {
  if (obj === null || obj === undefined) return undefined;
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function serializeCursorValue(value: unknown): SerializedCursorValue {
  if (value === null || value === undefined) {
    return { t: 'null' };
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      return { t: 'null' };
    }
    return { t: 'date', v: value.toISOString() };
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    (value as { _bsontype?: string })._bsontype === 'ObjectId' &&
    typeof (value as { toHexString?: () => string }).toHexString === 'function'
  ) {
    return { t: 'oid', v: (value as { toHexString: () => string }).toHexString() };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InvalidCursorError('Non-finite numeric cursor key is not supported');
    }
    return { t: 'num', v: value };
  }
  if (typeof value === 'boolean') {
    return { t: 'bool', v: value };
  }
  if (typeof value === 'string') {
    return { t: 'str', v: value };
  }
  return { t: 'str', v: String(value) };
}

export function deserializeCursorValue(
  encoded: SerializedCursorValue,
  toObjectId?: (hex: string) => unknown,
): unknown {
  if (!encoded || typeof encoded !== 'object' || !('t' in encoded)) {
    throw new InvalidCursorError('Malformed cursor key value');
  }
  switch (encoded.t) {
    case 'null':
      return null;
    case 'date': {
      if (typeof encoded.v !== 'string') {
        throw new InvalidCursorError('Malformed date cursor key');
      }
      const parsed = new Date(encoded.v);
      if (!Number.isFinite(parsed.getTime())) {
        throw new InvalidCursorError('Invalid date cursor key');
      }
      return parsed;
    }
    case 'oid': {
      if (typeof encoded.v !== 'string' || !OBJECT_ID_HEX_RE.test(encoded.v)) {
        throw new InvalidCursorError('Invalid ObjectId cursor key');
      }
      return toObjectId ? toObjectId(encoded.v) : encoded.v;
    }
    case 'num':
      if (typeof encoded.v !== 'number' || !Number.isFinite(encoded.v)) {
        throw new InvalidCursorError('Invalid numeric cursor key');
      }
      return encoded.v;
    case 'bool':
      if (typeof encoded.v !== 'boolean') {
        throw new InvalidCursorError('Invalid boolean cursor key');
      }
      return encoded.v;
    case 'str':
      if (typeof encoded.v !== 'string') {
        throw new InvalidCursorError('Invalid string cursor key');
      }
      return encoded.v;
    default:
      throw new InvalidCursorError('Unsupported cursor key type');
  }
}

export function encodeKeysetCursor(input: {
  direction: KeysetDirection;
  sortBy: string;
  sortOrder: KeysetSortOrder;
  sortKeys: unknown[];
  id: string;
  filterHash?: string;
  ttlMs?: number;
}): string {
  const ttlMs = input.ttlMs ?? DEFAULT_CURSOR_TTL_MS;
  const payload: KeysetCursorPayload = {
    v: 1,
    d: input.direction,
    s: input.sortBy,
    o: input.sortOrder,
    k: input.sortKeys.map((val) => serializeCursorValue(val)),
    id: input.id,
    ...(input.filterHash ? { fh: input.filterHash } : {}),
    exp: Date.now() + ttlMs,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', getCursorSecret()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${signature}`;
}

export function decodeKeysetCursor(
  token: string,
  expected: {
    sortBy?: string;
    sortOrder?: KeysetSortOrder;
    expectedKeyCount?: number;
    filterHash?: string;
    validateObjectId?: boolean;
    toObjectId?: (hex: string) => unknown;
  } = {},
): DecodedKeysetCursor {
  if (typeof token !== 'string' || !token.trim()) {
    throw new InvalidCursorError('Cursor must be a non-empty string');
  }

  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new InvalidCursorError('Invalid cursor format');
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = createHmac('sha256', getCursorSecret()).update(payloadB64).digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new InvalidCursorError('Invalid or tampered pagination cursor');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError('Corrupted pagination cursor payload');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new InvalidCursorError('Malformed pagination cursor payload');
  }

  const payload = parsed as Partial<KeysetCursorPayload>;
  if (payload.v !== 1) {
    throw new InvalidCursorError('Unsupported pagination cursor version');
  }
  if (payload.d !== 'next' && payload.d !== 'prev') {
    throw new InvalidCursorError('Invalid cursor direction');
  }
  if (typeof payload.s !== 'string' || !payload.s) {
    throw new InvalidCursorError('Invalid cursor sort field');
  }
  if (payload.o !== 'asc' && payload.o !== 'desc') {
    throw new InvalidCursorError('Invalid cursor sort order');
  }
  if (typeof payload.id !== 'string' || !payload.id) {
    throw new InvalidCursorError('Invalid cursor identifier');
  }
  if (expected.validateObjectId && !OBJECT_ID_HEX_RE.test(payload.id)) {
    throw new InvalidCursorError('Invalid ObjectId in pagination cursor');
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new InvalidCursorError('Invalid cursor expiration');
  }
  if (Date.now() > payload.exp) {
    throw new InvalidCursorError('Pagination cursor has expired');
  }
  if (!Array.isArray(payload.k)) {
    throw new InvalidCursorError('Invalid cursor keys');
  }

  if (expected.sortBy !== undefined && payload.s !== expected.sortBy) {
    throw new InvalidCursorError('Cursor sort field does not match the current query');
  }
  if (expected.sortOrder !== undefined && payload.o !== expected.sortOrder) {
    throw new InvalidCursorError('Cursor sort order does not match the current query');
  }
  if (expected.expectedKeyCount !== undefined && payload.k.length !== expected.expectedKeyCount) {
    throw new InvalidCursorError('Cursor key arity does not match the current sort');
  }
  if (expected.filterHash !== undefined && payload.fh !== expected.filterHash) {
    throw new InvalidCursorError('Cursor does not match the current filter or search parameters');
  }

  const values = payload.k.map((k) => deserializeCursorValue(k, expected.toObjectId));

  return {
    direction: payload.d,
    sortBy: payload.s,
    sortOrder: payload.o,
    values,
    id: payload.id,
    filterHash: payload.fh,
    expiresAt: payload.exp,
  };
}

export function clampKeysetLimit(
  limit: unknown,
  defaultLimit = 20,
  maxLimit = 100,
): number {
  const num = Number(limit);
  if (!Number.isFinite(num) || num <= 0) {
    return defaultLimit;
  }
  return Math.max(1, Math.min(maxLimit, Math.floor(num)));
}

/**
 * Compares two scalar values using MongoDB/BSON-aligned ordering where null/undefined
 * sort lower than all non-null values in ascending order (and last in descending order).
 */
export function compareKeysetValues(a: unknown, b: unknown, direction: 1 | -1): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return -1 * direction;
  if (bNull) return 1 * direction;

  let cmp = 0;
  if (a instanceof Date || b instanceof Date) {
    const tA = a instanceof Date ? a.getTime() : new Date(String(a)).getTime();
    const tB = b instanceof Date ? b.getTime() : new Date(String(b)).getTime();
    cmp = tA < tB ? -1 : tA > tB ? 1 : 0;
  } else if (typeof a === 'number' && typeof b === 'number') {
    cmp = a < b ? -1 : a > b ? 1 : 0;
  } else if (typeof a === 'boolean' && typeof b === 'boolean') {
    cmp = a === b ? 0 : a ? 1 : -1;
  } else {
    const sA = String(a);
    const sB = String(b);
    cmp = sA < sB ? -1 : sA > sB ? 1 : 0;
  }
  return cmp * direction;
}

export function compareKeysetTuples(
  itemValues: unknown[],
  itemId: string,
  cursorValues: unknown[],
  cursorId: string,
  sortSpecs: KeysetSortField[],
): number {
  const primarySpecs = sortSpecs.filter((s) => s.field !== '_id' && s.field !== 'id');
  for (let i = 0; i < primarySpecs.length; i += 1) {
    const spec = primarySpecs[i];
    const cmp = compareKeysetValues(itemValues[i], cursorValues[i], spec.direction);
    if (cmp !== 0) return cmp;
  }
  const tieSpec = sortSpecs.find((s) => s.field === '_id' || s.field === 'id');
  const tieDir = tieSpec?.direction ?? primarySpecs[0]?.direction ?? 1;
  return compareKeysetValues(itemId, cursorId, tieDir);
}

/**
 * Performs deterministic keyset pagination over an in-memory collection (used when
 * records require computed fields/aggregations before sorting).
 */
export function paginateInMemoryWithKeyset<T>(
  items: T[],
  options: {
    cursor?: string;
    limit?: number;
    defaultLimit?: number;
    maxLimit?: number;
    sortBy: string;
    sortOrder: KeysetSortOrder;
    sortSpecs: KeysetSortField[];
    getId: (item: T) => string;
    filterHash?: string;
  },
): { items: T[]; pagination: KeysetPaginationMeta; limit: number } {
  const limit = clampKeysetLimit(options.limit, options.defaultLimit ?? 20, options.maxLimit ?? 100);
  const primarySpecs = options.sortSpecs.filter((s) => s.field !== '_id' && s.field !== 'id');

  const sorted = [...items].sort((a, b) => {
    const valsA = primarySpecs.map((s) => getNestedValue(a, s.field));
    const valsB = primarySpecs.map((s) => getNestedValue(b, s.field));
    return compareKeysetTuples(valsA, options.getId(a), valsB, options.getId(b), options.sortSpecs);
  });

  const getTuple = (item: T) => primarySpecs.map((s) => getNestedValue(item, s.field));

  if (!options.cursor) {
    const sliced = sorted.slice(0, limit);
    const hasNextPage = sorted.length > limit;
    const last = sliced[sliced.length - 1];
    return {
      items: sliced,
      limit,
      pagination: {
        nextCursor:
          hasNextPage && last
            ? encodeKeysetCursor({
                direction: 'next',
                sortBy: options.sortBy,
                sortOrder: options.sortOrder,
                sortKeys: getTuple(last),
                id: options.getId(last),
                filterHash: options.filterHash,
              })
            : null,
        previousCursor: null,
        hasNextPage,
        hasPreviousPage: false,
      },
    };
  }

  const decoded = decodeKeysetCursor(options.cursor, {
    sortBy: options.sortBy,
    sortOrder: options.sortOrder,
    expectedKeyCount: primarySpecs.length,
    filterHash: options.filterHash,
  });

  if (decoded.direction === 'next') {
    const after = sorted.filter(
      (item) =>
        compareKeysetTuples(getTuple(item), options.getId(item), decoded.values, decoded.id, options.sortSpecs) > 0,
    );
    const hasNextPage = after.length > limit;
    const sliced = after.slice(0, limit);
    const first = sliced[0];
    const last = sliced[sliced.length - 1];
    const hasPreviousPage =
      sliced.length > 0
        ? sorted.some(
            (item) =>
              compareKeysetTuples(getTuple(item), options.getId(item), getTuple(first), options.getId(first), options.sortSpecs) < 0,
          )
        : sorted.some(
            (item) =>
              compareKeysetTuples(getTuple(item), options.getId(item), decoded.values, decoded.id, options.sortSpecs) < 0,
          );

    return {
      items: sliced,
      limit,
      pagination: {
        nextCursor:
          hasNextPage && last
            ? encodeKeysetCursor({
                direction: 'next',
                sortBy: options.sortBy,
                sortOrder: options.sortOrder,
                sortKeys: getTuple(last),
                id: options.getId(last),
                filterHash: options.filterHash,
              })
            : null,
        previousCursor:
          hasPreviousPage && first
            ? encodeKeysetCursor({
                direction: 'prev',
                sortBy: options.sortBy,
                sortOrder: options.sortOrder,
                sortKeys: getTuple(first),
                id: options.getId(first),
                filterHash: options.filterHash,
              })
            : null,
        hasNextPage,
        hasPreviousPage,
      },
    };
  }

  // Backward ('prev')
  const before = sorted.filter(
    (item) =>
      compareKeysetTuples(getTuple(item), options.getId(item), decoded.values, decoded.id, options.sortSpecs) < 0,
  );
  const hasPreviousPage = before.length > limit;
  const sliced = before.slice(Math.max(0, before.length - limit));
  const first = sliced[0];
  const last = sliced[sliced.length - 1];
  const hasNextPage =
    sliced.length > 0
      ? sorted.some(
          (item) =>
            compareKeysetTuples(getTuple(item), options.getId(item), getTuple(last), options.getId(last), options.sortSpecs) > 0,
        )
      : sorted.some(
          (item) =>
            compareKeysetTuples(getTuple(item), options.getId(item), decoded.values, decoded.id, options.sortSpecs) > 0,
        );

  return {
    items: sliced,
    limit,
    pagination: {
      nextCursor:
        hasNextPage && last
          ? encodeKeysetCursor({
              direction: 'next',
              sortBy: options.sortBy,
              sortOrder: options.sortOrder,
              sortKeys: getTuple(last),
              id: options.getId(last),
              filterHash: options.filterHash,
            })
          : null,
      previousCursor:
        hasPreviousPage && first
          ? encodeKeysetCursor({
              direction: 'prev',
              sortBy: options.sortBy,
              sortOrder: options.sortOrder,
              sortKeys: getTuple(first),
              id: options.getId(first),
              filterHash: options.filterHash,
            })
          : null,
      hasNextPage,
      hasPreviousPage,
    },
  };
}
