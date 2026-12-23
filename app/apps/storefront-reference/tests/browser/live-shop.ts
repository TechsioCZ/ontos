import { test } from '@playwright/test';
import type { APIResponse, Page, Route } from '@playwright/test';
import { Result, Schema } from 'effect';
import { SearchAnswerSchema } from '../../src/search/search-wire.ts';

const nodeProcess = process.getBuiltinModule('node:process');
const optional = Schema.optionalKey(Schema.String);
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      RUN_PRODUCT_NAME: optional,
      STOREFRONT_LIVE_BASE_URL: Schema.optionalKey(Schema.String),
      STOREFRONT_LIVE_COMPANY: optional,
      STOREFRONT_LIVE_EMAIL: optional,
      STOREFRONT_LIVE_FACET: optional,
      STOREFRONT_LIVE_FILTER_ID: optional,
      STOREFRONT_LIVE_HIDDEN_NAME: optional,
      STOREFRONT_LIVE_LANGUAGE: Schema.optionalKey(Schema.String),
      STOREFRONT_LIVE_LOGIN_PATH: optional,
      STOREFRONT_LIVE_NO_PRICE_NAME: optional,
      STOREFRONT_LIVE_OTHER_COMPANY: optional,
      STOREFRONT_LIVE_OTHER_LANGUAGE: optional,
      STOREFRONT_LIVE_PAGE_QUERY: optional,
      STOREFRONT_LIVE_PASSWORD: optional,
      STOREFRONT_LIVE_PRIVATE_NAME: optional,
      STOREFRONT_LIVE_QUERY: Schema.optionalKey(Schema.String),
      STOREFRONT_LIVE_REVOKE: optional,
      STOREFRONT_LIVE_UNAVAILABLE_QUERY: optional,
      STOREFRONT_LIVE_UNKNOWN_STOCK_NAME: optional,
      STOREFRONT_LIVE_VARIANT: optional,
    }),
  )(nodeProcess.env),
);
export const base = settings.STOREFRONT_LIVE_BASE_URL ?? '';
export const language = settings.STOREFRONT_LIVE_LANGUAGE ?? '';
export const query = settings.STOREFRONT_LIVE_QUERY ?? '';
/** A word no Product carries: the results page each case starts on before it asks for the query. */
export const START = 'ontoslivestart';

export const deployment = () =>
  test.skip(
    base === '' || language === '' || query === '',
    'STOREFRONT_LIVE_BASE_URL, STOREFRONT_LIVE_LANGUAGE and STOREFRONT_LIVE_QUERY name no deployment',
  );

export const resultsOf = (words: string) =>
  `${base}/search?${new URLSearchParams({ lang: language, q: words }).toString()}`;
export const searchesFor = (words: string) => (url: URL) =>
  url.pathname === '/search' && url.searchParams.get('q') === words && url.searchParams.get('lang') === language;
export const searchForm = (page: Page) => page.getByRole('search').first();

export const required = (key: keyof typeof settings) => {
  const value = settings[key] ?? '';
  test.skip(value === '', `Set ${key} for this journey`);
  return value;
};
export const boxOf = (page: Page) => searchForm(page).getByRole('combobox');
export const productName = () => required('RUN_PRODUCT_NAME');
/** A suggestion answer the test holds back, fetched while the page's state at request time still applied. */
export interface HeldAnswer {
  readonly body: unknown;
  readonly response: APIResponse;
  readonly route: Route;
}
/** The single held answer, which would paint the run Product if the page accepted it late. */
export const heldAnswer = (held: readonly HeldAnswer[], name: string) => {
  const [late] = held;
  const result = Schema.decodeUnknownResult(SearchAnswerSchema)(late?.body);
  if (
    held.length !== 1 ||
    late === undefined ||
    Result.isFailure(result) ||
    result.success.outcome !== 'ANSWER' ||
    result.success.kind !== 'suggestions' ||
    result.success.answer.state !== 'suggestions' ||
    !result.success.answer.groups.some((group) => group.items.some((item) => item.name === name))
  ) {
    throw new Error('Held answer lacks the run Product');
  }
  return late;
};
