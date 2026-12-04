export type CategoryQuery = Record<string, string | string[] | undefined>;
export type CategoryFilters = ReturnType<typeof parseCategoryFilters>;
const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? "";
const price = (value: string) => {
  const normalized = value.trim().replace(",", ".");
  const minor = Math.round(Number(normalized) * 100);
  return /^\d+(?:\.\d{1,2})?$/u.test(normalized) && Number.isSafeInteger(minor) && minor >= 0
    ? minor
    : undefined;
};

export const parseCategoryFilters = (query: CategoryQuery) => {
  const min = first(query.min);
  const max = first(query.max);
  const sort = first(query.sort);
  const availability = first(query.availability);
  const minMinor = price(min);
  const maxMinor = price(max);
  return {
    availability:
      availability === "in-stock" || availability === "out-of-stock" ? availability : "",
    max: maxMinor === undefined ? "" : max,
    maxMinor,
    min: minMinor === undefined ? "" : min,
    minMinor,
    q: first(query.q).trim().slice(0, 200),
    sort: sort === "price-asc" || sort === "price-desc" ? sort : "name",
  } as const;
};

export const categoryFilterParams = (filters: CategoryFilters): Record<string, string> => {
  const params = [
    ["q", filters.q],
    ["min", filters.min],
    ["max", filters.max],
    ["availability", filters.availability],
    ["sort", filters.sort === "name" ? "" : filters.sort],
  ] as const;
  return Object.fromEntries(params.filter(([, value]) => value !== ""));
};
