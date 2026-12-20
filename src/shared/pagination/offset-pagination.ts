export interface OffsetPaginationParams {
  page?: number;
  pageSize?: number;
}

export interface OffsetPaginatedResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export function hasOffsetPaginationQuery(query?: { page?: unknown; pageSize?: unknown }): boolean {
  if (!query) return false;
  return query.page !== undefined && query.page !== '' && query.page !== null;
}

export function normalizeOffsetPagination(
  query?: { page?: unknown; pageSize?: unknown },
  defaultPageSize = 10,
  maxPageSize = 100,
): { page: number; pageSize: number; skip: number } {
  const rawPage = Number(query?.page);
  const rawSize = Number(query?.pageSize);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const clampedSize =
    Number.isFinite(rawSize) && rawSize >= 1
      ? Math.min(Math.floor(rawSize), maxPageSize)
      : defaultPageSize;
  return {
    page,
    pageSize: clampedSize,
    skip: (page - 1) * clampedSize,
  };
}

export function buildOffsetPaginatedResult<T>(
  items: T[],
  total: number,
  page: number,
  pageSize: number,
): OffsetPaginatedResult<T> {
  const safeTotal = Math.max(0, total);
  const totalPages = safeTotal > 0 ? Math.max(1, Math.ceil(safeTotal / pageSize)) : 1;
  const safePage = safeTotal === 0 ? 1 : Math.min(page, totalPages);
  return {
    items,
    page: safePage,
    pageSize,
    total: safeTotal,
    totalPages,
    hasNextPage: safeTotal > 0 && safePage < totalPages,
    hasPreviousPage: safeTotal > 0 && safePage > 1,
  };
}

export function paginateArray<T>(
  allItems: T[],
  query?: { page?: unknown; pageSize?: unknown },
  defaultPageSize = 10,
  maxPageSize = 100,
): OffsetPaginatedResult<T> {
  const { page, pageSize } = normalizeOffsetPagination(query, defaultPageSize, maxPageSize);
  const total = allItems.length;
  const totalPages = total > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const safePage = total === 0 ? 1 : Math.min(page, totalPages);
  const skip = (safePage - 1) * pageSize;
  return buildOffsetPaginatedResult(allItems.slice(skip, skip + pageSize), total, safePage, pageSize);
}
