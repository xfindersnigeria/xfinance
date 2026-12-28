/**
 * Builds the CustomTable `pagination` prop from a list endpoint's response.
 * The list endpoints name their totals differently (totalPages / pages /
 * pagination.totalPages, total / totalCount / pagination.totalCount), so this
 * reads whichever is present.
 */
export function toPagination(
  data: any,
  page: number,
  setPage: (page: number) => void,
  limit: number,
) {
  const total: number | undefined =
    data?.totalCount ?? data?.total ?? data?.totalCountFiltered ?? data?.pagination?.totalCount ?? data?.pagination?.total;
  const totalPages: number =
    data?.totalPages ?? data?.pages ?? data?.pagination?.totalPages ?? data?.pagination?.pages ??
    (total ? Math.max(1, Math.ceil(total / limit)) : 1);
  return { page, totalPages, total, onPageChange: setPage };
}
