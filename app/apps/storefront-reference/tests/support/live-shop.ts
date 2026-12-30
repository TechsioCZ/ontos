import type { WebResponse, WebRoute } from '@e2e-dev/web';
import { expect } from 'e2e';
import { Result, Schema } from 'effect';
import { SearchAnswerSchema } from '../../src/search/search-wire.ts';
import { test } from './shop-page.ts';
import type { ShopPage } from './shop-page.ts';
import { settings } from './live-inputs.ts';

export const {
  STOREFRONT_LIVE_BASE_URL: base,
  STOREFRONT_LIVE_LANGUAGE: language,
  STOREFRONT_LIVE_QUERY: query,
} = settings;
/** A word no Product carries: the results page each case starts on before it asks for the query. */
export const START = 'ontoslivestart';

export const resultsOf = (words: string) =>
  `${base}/search?${new URLSearchParams({ lang: language, q: words }).toString()}`;
export const expectSearch = (page: ShopPage, words: string) =>
  test.step(`The page asks for ${words}`, async () => {
    await expect
      .poll(async () => {
        const url = new URL(await page.browser.url());
        return [url.pathname, url.searchParams.get('q'), url.searchParams.get('lang')];
      })
      .toEqual(['/search', words, language]);
  });
export const searchForm = (page: ShopPage) => page.browser.locator('role=search').first();

export const required = (key: keyof typeof settings) => {
  const value = settings[key] ?? '';
  test.skip(value === '', `Set ${key} for this journey`);
  return value;
};
export const boxOf = (page: ShopPage) => searchForm(page).getByRole('combobox');
export const productName = () => required('RUN_PRODUCT_NAME');
/** A suggestion answer the test holds back, fetched while the page's state at request time still applied. */
export interface HeldAnswer {
  readonly body: unknown;
  readonly response: WebResponse;
  readonly route: WebRoute;
}
/** The single held answer, which would paint the run Product if the page accepted it late. */
const heldAnswer = (held: readonly HeldAnswer[], name: string) => {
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
/** Holds the next answer of the shop's search until the test sends it with `answerLate`; later asks go through. */
export const holdNextAnswer = (page: ShopPage) =>
  test.step('Hold the next search answer', async () => {
    const held: HeldAnswer[] = [];
    let holding = true;
    await page.browser.route('**/search', async (route) => {
      if (!holding) {
        await route.fallback();
        return;
      }
      holding = false;
      const response = await route.fetch();
      held.push({ body: await response.json(), response, route });
    });
    return held;
  });
export const upstream = (response: WebResponse) =>
  test.step('Read the shop answer', async () => ({
    body: await response.body(),
    headers: response.headers,
    status: response.status,
  }));
/** Sends the held answer and waits for the frame after it, in which a page that accepted it would have painted. */
export const answerLate = (page: ShopPage, held: readonly HeldAnswer[], name: string) =>
  test.step('Send the held answer late', async () => {
    const late = heldAnswer(held, name);
    await late.route.fulfill(await upstream(late.response));
    await page.browser.evaluate(async () => {
      const frame = Promise.withResolvers<true>();
      requestAnimationFrame(() => {
        frame.resolve(true);
      });
      return await frame.promise;
    });
  });
