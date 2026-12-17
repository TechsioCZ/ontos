export type CategoryQuery = Record<string, string | string[] | undefined>;
export type CategoryFilters = ReturnType<typeof parseCategoryFilters>;
const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? "";
export const parseCategoryFilters = (query: CategoryQuery) => {
  const sort = first(query.sort);
  return {
    q: first(query.q).trim().slice(0, 200),
    sort: sort === "price-asc" || sort === "price-desc" ? sort : "name",
  } as const;
};

export const categoryFilterParams = (filters: CategoryFilters): Record<string, string> => {
  const params = [
    ["q", filters.q],
    ["sort", filters.sort === "name" ? "" : filters.sort],
  ] as const;
  return Object.fromEntries(params.filter(([, value]) => value !== ""));
};
