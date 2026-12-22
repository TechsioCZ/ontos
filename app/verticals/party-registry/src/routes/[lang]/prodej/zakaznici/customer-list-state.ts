import {
  CUSTOMER_LIST_DEFAULT_PAGE,
  CUSTOMER_LIST_DEFAULT_PAGE_SIZE,
  CUSTOMER_LIST_MAX_PAGE,
  CUSTOMER_LIST_PAGE_SIZE_OPTIONS,
  CUSTOMER_LIST_SEARCH_MAX_LENGTH,
} from '../../../../../shared/apis/customer-list.ts';
import type { CustomerListRequest, CustomerListStatusFilter } from '../../../../../shared/apis/customer-list.ts';

/** What the customer list UI filters by; `ACTIVE_COMPANIES` is ACTIVE customers with a current IČO. */
export type CustomerListStatus = 'ACTIVE' | 'ARCHIVED' | 'ALL' | 'ACTIVE_COMPANIES';

/** Complete shareable list position: every field changes the server query and cache key. */
export interface CustomerListState {
  readonly page: number;
  readonly pageSize: number;
  readonly search: string;
  readonly status: CustomerListStatus;
}

export const customerListPageSizes = CUSTOMER_LIST_PAGE_SIZE_OPTIONS;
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
  switch (value?.trim().toLowerCase()) {
    case 'archived':
      return 'ARCHIVED';
    case 'all':
      return 'ALL';
    case 'companies':
    case 'active-companies':
    case 'active_companies':
    case 'b2b':
      return 'ACTIVE_COMPANIES';
    default:
      return 'ACTIVE';
  }
};

const serializedStatus = (status: CustomerListStatus): string | undefined => {
  switch (status) {
    case 'ARCHIVED':
      return 'archived';
    case 'ALL':
      return 'all';
    case 'ACTIVE_COMPANIES':
      return 'companies';
    default:
      return undefined;
  }
};

const positiveInt = (value: string | null, fallback: number, maximum: number): number => {
  if (value === null || !/^\d+$/u.test(value.trim())) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(parsed, maximum) : fallback;
};

const pageSizeOf = (value: string | null): number => {
  const parsed = value === null ? Number.NaN : Number.parseInt(value, 10);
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

/** The governed list read request for one UI state. */
export const customerListRequest = (state: CustomerListState): CustomerListRequest => {
  const search = state.search.trim();
  const status: CustomerListStatusFilter = state.status === 'ACTIVE_COMPANIES' ? 'ACTIVE' : state.status;
  return {
    ...(search.length === 0 ? {} : { search }),
    ...(state.status === 'ACTIVE_COMPANIES' ? { hasCompanyId: true } : {}),
    limit: state.pageSize,
    page: state.page,
    status,
  };
};

const encodedStatuses: readonly CustomerListStatus[] = ['ACTIVE', 'ARCHIVED', 'ALL', 'ACTIVE_COMPANIES'];

/** The component-internal query key of a page-data store: scope plus every input that changes the result. */
export const encodeCustomerListQuery = (scope: string, state: CustomerListState): string =>
  JSON.stringify([
    scope,
    state.search.trim(),
    state.status,
    state.page,
    state.pageSize,
  ] satisfies readonly [string, string, CustomerListStatus, number, number]);

/** The state encoded in a query key; legacy or unrelated strings read as the default first page. */
export const decodeCustomerListQuery = (query: string): CustomerListState => {
  try {
    const parsed: unknown = JSON.parse(query);
    if (
      Array.isArray(parsed) &&
      parsed.length === 5 &&
      typeof parsed[1] === 'string' &&
      encodedStatuses.includes(parsed[2] as CustomerListStatus) &&
      typeof parsed[3] === 'number' &&
      typeof parsed[4] === 'number'
    ) {
      const state: CustomerListState = {
        page: positiveInt(String(parsed[3]), CUSTOMER_LIST_DEFAULT_PAGE, CUSTOMER_LIST_MAX_PAGE),
        pageSize: pageSizeOf(String(parsed[4])),
        search: parsed[1].trim().slice(0, CUSTOMER_LIST_SEARCH_MAX_LENGTH),
        status: parsed[2] as CustomerListStatus,
      };
      return state;
    }
  } catch {
    // A legacy query string (for example a bare scope) has always meant the first default page.
  }
  return defaultCustomerListState;
};
