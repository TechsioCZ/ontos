import { SEARCH_QUERY_MAX_LENGTH } from "@app/merchandise-storefront-contracts/search-text";

export type CategoryQuery = Record<string, string | string[] | undefined>;
export type CategoryFilters = ReturnType<typeof parseCategoryFilters>;
const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? "";
export const parseCategoryFilters = (query: CategoryQuery) =>
  ({
    q: first(query.q).trim().slice(0, SEARCH_QUERY_MAX_LENGTH),
  }) as const;

export const categoryFilterParams = (filters: CategoryFilters): Record<string, string> => {
  const params = [["q", filters.q]] as const;
  return Object.fromEntries(params.filter(([, value]) => value !== ""));
};
