/**
 * The shareable address of a listing: the same text, language, order, filters and page in the address bar and in the
 * rel="canonical" link. Reading an address never guesses a value, so a bad one tells the reader what language to show.
 */
import type { StorefrontSearchFilters, StorefrontSearchSort } from '@app/storefront-foundation/render/view';
import { StorefrontSearchFiltersSchema, StorefrontSearchSortSchema } from '@app/storefront-foundation/render/view';
import { Result, Schema } from 'effect';

import type { SearchQuestion } from './search-wire.ts';
import { isSearchCursor, isSearchText, SEARCH_PATH } from './search-wire.ts';

export interface SearchUrlState {
  readonly cursor?: string;
  readonly filters: StorefrontSearchFilters;
  readonly language: string;
  readonly query: string;
  readonly sort: StorefrontSearchSort;
}

export type SearchUrlRead =
  | { readonly outcome: 'READ'; readonly state: SearchUrlState }
  | { readonly language?: string; readonly outcome: 'INVALID' };

/** What one listing state asks: the full-text answer, the listing, or both. */
export interface SearchQuestions {
  readonly full?: SearchQuestion;
  readonly list?: SearchQuestion;
}

const filtersJson = Schema.fromJsonString(StorefrontSearchFiltersSchema);
const decodeFilters = Schema.decodeResult(filtersJson);
const encodeFilters = Schema.encodeResult(filtersJson);
const decodeUnknownSort = Schema.decodeUnknownResult(StorefrontSearchSortSchema);

/** A filters object with no key set narrows nothing, so it is no parameter at all. */
const hasFilterKey = (filters: StorefrontSearchFilters): boolean =>
  (filters.attributes?.length ?? 0) > 0 ||
  (filters.brandIds?.length ?? 0) > 0 ||
  (filters.categoryIds?.length ?? 0) > 0 ||
  filters.stock !== undefined ||
  filters.price !== undefined;

/** The address of a state: q, lang, sort, filters, after, always in that order. */
export const searchUrlOf = (state: SearchUrlState): string => {
  const params = new URLSearchParams();
  params.set('q', state.query);
  params.set('lang', state.language);
  if (state.sort !== 'RELEVANCE') {
    params.set('sort', state.sort);
  }
  if (hasFilterKey(state.filters)) {
    params.set('filters', Result.getOrThrow(encodeFilters(state.filters)));
  }
  if (state.cursor !== undefined) {
    params.set('after', state.cursor);
  }
  return `${SEARCH_PATH}?${params.toString()}`;
};

/** Reads a query string exactly: a value the contract does not allow makes the whole address unreadable. */
export const searchStateOf = (search: string): SearchUrlRead => {
  const params = new URLSearchParams(search);
  const language = params.get('lang');
  if (language === null || language === '') {
    return { outcome: 'INVALID' };
  }
  const invalid = { language, outcome: 'INVALID' } as const;
  const sort = decodeUnknownSort(params.get('sort') ?? 'RELEVANCE');
  if (Result.isFailure(sort) || sort.success === 'PRICE_ASC' || sort.success === 'PRICE_DESC') {
    return invalid;
  }
  const encodedFilters = params.get('filters');
  const filters = encodedFilters === null ? Result.succeed<StorefrontSearchFilters>({}) : decodeFilters(encodedFilters);
  if (
    Result.isFailure(filters) ||
    filters.success.price !== undefined ||
    (filters.success.stock !== undefined &&
      (filters.success.stock.inStock !== true || filters.success.stock.minimum !== undefined))
  ) {
    return invalid;
  }
  const cursor = params.get('after');
  if (cursor !== null && (!isSearchCursor(cursor) || filters.success.stock !== undefined)) {
    return invalid;
  }
  const query = params.get('q') ?? '';
  if (!isSearchText(query)) {
    return invalid;
  }
  const state: SearchUrlState = {
    filters: filters.success,
    language,
    query,
    sort: sort.success,
  };
  return { outcome: 'READ', state: cursor === null ? state : { ...state, cursor } };
};

/** A changed filter or order is a new first page: the old cursor belongs to a page that no longer exists. */
export const withFilters = (state: SearchUrlState, filters: StorefrontSearchFilters): SearchUrlState => ({
  filters,
  language: state.language,
  query: state.query,
  sort: state.sort,
});

export const withSort = (state: SearchUrlState, sort: StorefrontSearchSort): SearchUrlState => ({
  filters: state.filters,
  language: state.language,
  query: state.query,
  sort,
});

/** The next page of the same question. */
export const nextPageOf = (state: SearchUrlState, cursor: string): SearchUrlState => ({
  cursor,
  filters: state.filters,
  language: state.language,
  query: state.query,
  sort: state.sort,
});

export const firstPageOf = (state: SearchUrlState): SearchUrlState => ({
  filters: state.filters,
  language: state.language,
  query: state.query,
  sort: state.sort,
});

const listQuestionOf = (state: SearchUrlState): SearchQuestion | undefined => {
  if (state.query === '' && !hasFilterKey(state.filters)) {
    return undefined;
  }
  const question: SearchQuestion = {
    filters: state.filters,
    kind: 'list',
    language: state.language,
    query: state.query,
    sort: state.sort,
  };
  return state.cursor === undefined ? question : { ...question, cursor: state.cursor };
};

/** The questions this state asks: what the customer typed and, if anything is worth listing, the first page. */
export const questionsOf = (state: SearchUrlState): SearchQuestions => {
  const full: SearchQuestion | undefined =
    state.query === '' ? undefined : { kind: 'full', language: state.language, query: state.query };
  const list = listQuestionOf(state);
  if (full === undefined) {
    return list === undefined ? {} : { list };
  }
  return list === undefined ? { full } : { full, list };
};
