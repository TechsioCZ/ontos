import { Option, Result, Schema } from 'effect';

import {
  CUSTOMER_LIST_DEFAULT_PAGE,
  CUSTOMER_LIST_DEFAULT_PAGE_SIZE,
  CUSTOMER_LIST_MAX_PAGE,
  CUSTOMER_LIST_PAGE_SIZE_OPTIONS,
  CUSTOMER_LIST_SEARCH_MAX_LENGTH,
} from '../../shared/apis/customer-list.ts';
import type { CustomerListRequest, CustomerListStatusFilter } from '../../shared/apis/customer-list.ts';

const CustomerListStatusSchema = Schema.Literals(['ACTIVE', 'ARCHIVED', 'ALL', 'ACTIVE_COMPANIES']);
/** What the customer list UI filters by; `ACTIVE_COMPANIES` is ACTIVE customers with a current IČO. */
export type CustomerListStatus = typeof CustomerListStatusSchema.Type;

/** Complete shareable list position: every field changes the server query and cache key. */
export interface CustomerListState {
  readonly page: number;
  readonly pageSize: number;
  readonly search: string;
  readonly status: CustomerListStatus;
}

export const customerListPageSizes: readonly number[] = CUSTOMER_LIST_PAGE_SIZE_OPTIONS;
export const defaultCustomerListState: CustomerListState = {
  page: CUSTOMER_LIST_DEFAULT_PAGE,
  pageSize: CUSTOMER_LIST_DEFAULT_PAGE_SIZE,
  search: '',
  status: 'ACTIVE',
};

const sameStatus = (left: CustomerListStatus, right: CustomerListStatus) => left === right;

export const sameCustomerListState = (left: CustomerListState, right: CustomerListState): boolean =>
  left.page === right.page &&
  left.pageSize === right.pageSize &&
  left.search === right.search &&
  sameStatus(left.status, right.status);

const statusOf = (value: string | null): CustomerListStatus => {
  const normalized = value?.trim().toLowerCase() ?? '';
  if (normalized === 'archived') {
    return 'ARCHIVED';
  }
  if (normalized === 'all') {
    return 'ALL';
  }
  if (
    normalized === 'companies' ||
    normalized === 'active-companies' ||
    normalized === 'active_companies' ||
    normalized === 'b2b'
  ) {
    return 'ACTIVE_COMPANIES';
  }
  return 'ACTIVE';
};

const serializedStatus = (status: CustomerListStatus): string | undefined => {
  if (status === 'ARCHIVED') {
    return 'archived';
  }
  if (status === 'ALL') {
    return 'all';
  }
  if (status === 'ACTIVE_COMPANIES') {
    return 'companies';
  }
  return undefined;
};

const positiveInt = (value: string | null, fallback: number, maximum: number): number => {
  if (value === null || !/^\d+$/u.test(value.trim())) {
    return fallback;
  }
  const parsed = Math.trunc(Number(value));
  return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(parsed, maximum) : fallback;
};

const pageSizeOf = (value: string | null): number => {
  const parsed = value === null ? Number.NaN : Math.trunc(Number(value));
  return customerListPageSizes.some((size) => size === parsed) ? parsed : CUSTOMER_LIST_DEFAULT_PAGE_SIZE;
};

/** The list state a URL query string describes; unknown or invalid values fall back to the defaults. */
export const parseCustomersSearch = (search: string): CustomerListState => {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const typed = (params.get('q') ?? params.get('search') ?? '').trim().slice(0, CUSTOMER_LIST_SEARCH_MAX_LENGTH);
  return {
    page: positiveInt(params.get('page'), CUSTOMER_LIST_DEFAULT_PAGE, CUSTOMER_LIST_MAX_PAGE),
    pageSize: pageSizeOf(params.get('pageSize')),
    search: typed,
    status: statusOf(params.get('status')),
  };
};

/** The URL query string of `state`, preserving unrelated query parameters of the current URL. */
export const serializeCustomersSearch = (currentSearch: string, state: CustomerListState): string => {
  const params = new URLSearchParams(currentSearch.startsWith('?') ? currentSearch.slice(1) : currentSearch);
  for (const key of ['q', 'search', 'status', 'page', 'pageSize']) {
    params.delete(key);
  }
  const search = state.search.trim().slice(0, CUSTOMER_LIST_SEARCH_MAX_LENGTH);
  if (search.length > 0) {
    params.set('q', search);
  }
  const status = serializedStatus(state.status);
  if (status !== undefined) {
    params.set('status', status);
  }
  if (state.page !== CUSTOMER_LIST_DEFAULT_PAGE) {
    params.set('page', String(state.page));
  }
  if (state.pageSize !== CUSTOMER_LIST_DEFAULT_PAGE_SIZE) {
    params.set('pageSize', String(state.pageSize));
  }
  const query = params.toString();
  return query.length === 0 ? '' : `?${query}`;
};

/** TanStack Router search object for one list state, preserving unrelated query parameters. */
export const customerListSearchObject = (
  currentSearch: string,
  state: CustomerListState,
): Readonly<Record<string, string>> => {
  const serialized = serializeCustomersSearch(currentSearch, state);
  return Object.fromEntries(new URLSearchParams(serialized.slice(1)));
};

/** The governed list read request for one UI state. */
export const customerListRequest = (state: CustomerListState): CustomerListRequest => {
  const search = state.search.trim();
  const status: CustomerListStatusFilter = state.status === 'ACTIVE_COMPANIES' ? 'ACTIVE' : state.status;
  const base = { limit: state.pageSize, page: state.page, status };
  if (search.length === 0) {
    return state.status === 'ACTIVE_COMPANIES' ? { ...base, hasCompanyId: true } : base;
  }
  return state.status === 'ACTIVE_COMPANIES' ? { ...base, hasCompanyId: true, search } : { ...base, search };
};

const CustomerListQueryKeySchema = Schema.Tuple([
  Schema.String,
  Schema.String,
  CustomerListStatusSchema,
  Schema.Int,
  Schema.Int,
]);
const CustomerListQueryKeyJson = Schema.fromJsonString(CustomerListQueryKeySchema);

/** The component-internal query key of a page-data store: scope plus every input that changes the result. */
export const encodeCustomerListQuery = (scope: string, state: CustomerListState): string =>
  Result.getOrElse(
    Schema.encodeResult(CustomerListQueryKeyJson)([
      scope,
      state.search.trim(),
      state.status,
      state.page,
      state.pageSize,
    ]),
    () => '',
  );

/** The state encoded in a query key; legacy or unrelated strings read as the default first page. */
export const decodeCustomerListQuery = (query: string): CustomerListState => {
  const decoded = Schema.decodeUnknownOption(CustomerListQueryKeyJson)(query);
  if (Option.isNone(decoded)) {
    // A legacy query string (for example a bare scope) has always meant the first default page.
    return defaultCustomerListState;
  }
  const [, search, status, page, pageSize] = decoded.value;
  return {
    page: Math.min(Math.max(Math.trunc(page), 1), CUSTOMER_LIST_MAX_PAGE),
    pageSize: pageSizeOf(String(pageSize)),
    search: search.trim().slice(0, CUSTOMER_LIST_SEARCH_MAX_LENGTH),
    status,
  };
};
