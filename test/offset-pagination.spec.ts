import {
  buildOffsetPaginatedResult,
  hasOffsetPaginationQuery,
  normalizeOffsetPagination,
  paginateArray,
} from '../src/shared/pagination/offset-pagination';

describe('Offset Pagination (Server-Side Standardization)', () => {
  it('detects offset pagination query only when page is provided', () => {
    expect(hasOffsetPaginationQuery(undefined)).toBe(false);
    expect(hasOffsetPaginationQuery({})).toBe(false);
    expect(hasOffsetPaginationQuery({ page: '' })).toBe(false);
    expect(hasOffsetPaginationQuery({ page: '1' })).toBe(true);
    expect(hasOffsetPaginationQuery({ page: 2, pageSize: 25 })).toBe(true);
  });

  it('handles 0, 1, 10, 11, 100, and 1,250 records accurately', () => {
    expect(paginateArray([], { page: 1, pageSize: 10 })).toEqual({
      items: [],
      page: 1,
      pageSize: 10,
      total: 0,
      totalPages: 1,
      hasNextPage: false,
      hasPreviousPage: false,
    });

    const one = paginateArray([{ id: 1 }], { page: 1, pageSize: 10 });
    expect(one.total).toBe(1);
    expect(one.totalPages).toBe(1);
    expect(one.hasNextPage).toBe(false);

    const eleven = Array.from({ length: 11 }, (_, i) => ({ id: i + 1 }));
    const elevenP2 = paginateArray(eleven, { page: 2, pageSize: 10 });
    expect(elevenP2.items).toEqual([{ id: 11 }]);
    expect(elevenP2.totalPages).toBe(2);
    expect(elevenP2.hasPreviousPage).toBe(true);
    expect(elevenP2.hasNextPage).toBe(false);

    const large = Array.from({ length: 1250 }, (_, i) => ({ id: i + 1 }));
    const largeP50 = paginateArray(large, { page: 50, pageSize: 25 });
    expect(largeP50.total).toBe(1250);
    expect(largeP50.totalPages).toBe(50);
    expect(largeP50.items).toHaveLength(25);
    expect(largeP50.items[0].id).toBe(1226);
    expect(largeP50.items[24].id).toBe(1250);
    expect(largeP50.hasNextPage).toBe(false);
    expect(largeP50.hasPreviousPage).toBe(true);
  });

  it('clamps page when last record on last page is deleted and enforces maxPageSize', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
    const afterDeleteLast = paginateArray(items, { page: 11, pageSize: 10 });
    expect(afterDeleteLast.page).toBe(10);
    expect(afterDeleteLast.totalPages).toBe(10);
    expect(afterDeleteLast.items).toHaveLength(10);

    const clamped = normalizeOffsetPagination({ page: -3, pageSize: 500 }, 10, 100);
    expect(clamped).toEqual({ page: 1, pageSize: 100, skip: 0 });

    const empty = buildOffsetPaginatedResult([], 0, 5, 10);
    expect(empty.page).toBe(1);
    expect(empty.totalPages).toBe(1);
  });
});
