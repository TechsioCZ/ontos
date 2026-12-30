import { expect } from 'e2e';
import { Result, Schema } from 'effect';

/*
 * The storefront's search on a deployed storefront (#1599, #1647, #1704): its real server, the real Commerce Storefront
 * API and Commerce Search behind it, and nothing answered by the test. STOREFRONT_LIVE_BASE_URL names the deployment
 * (on DEV the OntOS Demo shop's origin, supplied by the operator), STOREFRONT_LIVE_LANGUAGE the language its search form
 * sends (`cs` there) and STOREFRONT_LIVE_QUERY a word that finds at least one Product the deployment publishes (the DEV
 * search proof's `--existing-query`). `tests/browser/search.spec.ts` proves the browser behaviour that needs no real answer.
 */
// RUN_PRODUCT_NAME is the first enabled suggestion. STOREFRONT_LIVE_OTHER_LANGUAGE serves a different
// translation. STOREFRONT_LIVE_HIDDEN_NAME is a known private Product. STOREFRONT_LIVE_UNAVAILABLE_QUERY
// selects an operator-provided unavailable case. Czech UI, configured group order from the live response.
import { SearchAnswerSchema, SearchQuestionSchema } from '../../src/search/search-wire.ts';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
import {
  answerLate,
  base,
  boxOf,
  expectSearch,
  holdNextAnswer,
  productName,
  query,
  required,
  resultsOf,
  START,
} from '../support/live-shop.ts';

const PRODUCTS = 'Produkty';
const { env } = process.getBuiltinModule('node:process');
const { STOREFRONT_LIVE_SKU: sku } = Result.getOrThrow(
  Schema.decodeUnknownResult(Schema.Struct({ STOREFRONT_LIVE_SKU: Schema.optionalKey(Schema.Trim) }))(env),
);
if (sku !== undefined) {
  const missing = [
    'STOREFRONT_LIVE_SKU',
    'STOREFRONT_LIVE_BASE_URL',
    'STOREFRONT_LIVE_LANGUAGE',
    'STOREFRONT_LIVE_QUERY',
    'RUN_PRODUCT_NAME',
    'STOREFRONT_LIVE_VARIANT',
  ].filter((key) => !/\S/u.test(env[key] ?? ''));
  if (missing.length > 0) {
    throw new Error(`Missing inputs for exact SKU search: ${missing.join(', ')}`);
  }
}
test('the first HTML searches without JavaScript', { tags: ['scripts-off-only'] }, async ({ page }) => {
  await page.browser.goto(resultsOf(START));
  const input = page.browser.locator('role=search >> nth=0 >> input[name=q]');
  await input.fill(query);
  await input.press('Enter');
  await expectSearch(page, query);
});
test.describe('interactive search on the deployment', () => {
  test('suggestions name the Products the deployment finds', async ({ page }) => {
    await page.browser.goto(resultsOf(START));
    await boxOf(page).fill(query);
    const list = page.screen.getByRole('listbox');
    await expect(list).toContainText(PRODUCTS);
    await expect(list.getByRole('option').first()).toBeVisible();
  });
  test('Enter without a choice opens the results of the query', async ({ page }) => {
    await page.browser.goto(resultsOf(START));
    const box = boxOf(page);
    await box.fill(query);
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await box.press('Enter');
    await expectSearch(page, query);
  });
  test('the results page lists the Products the deployment finds', async ({ page }) => {
    await page.browser.goto(resultsOf(query));
    const main = page.screen.getByRole('main');
    const products = page.browser
      .locator('main section')
      .filter({ has: page.screen.getByRole('heading', { name: PRODUCTS }) });
    await expect(products.getByRole('listitem').first()).toBeVisible();
    await expect(main).not.toContainText('Nic nebylo nalezeno');
  });
});
const suggestions = (page: ShopPage) =>
  page.browser.waitForResponse((response) => {
    const { request } = response;
    if (request.method !== 'POST' || new URL(response.url).pathname !== '/search') {
      return false;
    }
    const decoded = Schema.decodeUnknownResult(SearchQuestionSchema)(JSON.parse(request.postData ?? 'null'));
    return Result.isSuccess(decoded) && decoded.success.kind === 'suggestions';
  });
const openPanel = async (page: ShopPage, words = query) => {
  await page.browser.goto(resultsOf(START));
  const pending = suggestions(page);
  await boxOf(page).fill(words);
  const response = await pending;
  const result = Result.getOrThrow(Schema.decodeUnknownResult(SearchAnswerSchema)(await response.json()));
  if (result.outcome !== 'ANSWER' || result.kind !== 'suggestions' || result.answer.state !== 'suggestions') {
    throw new Error('Expected live suggestions');
  }
  await expect(page.screen.getByRole('option').first()).toBeVisible();
  return result.answer.groups;
};
const empty = 'Žádné návrhy';
const unavailable = 'Návrhy teď nejsou k dispozici';
const absent = `nula${globalThis.crypto.randomUUID().slice(0, 8)}`;
test.describe('live suggestion boundaries', () => {
  test('groups keep the served order and keyboard selection opens the first Product URL', async ({ page }) => {
    const name = productName();
    const groups = await openPanel(page);
    const labels = { CATEGORIES: 'Kategorie', CONTENT: 'Obsah', PRODUCTS };
    const list = page.screen.getByRole('listbox');
    const text = (await list.textContent()) ?? '';
    let prior = -1;
    for (const group of groups) {
      if (group.items.length > 0) {
        const index = text.indexOf(labels[group.group]);
        expect(index).toBeGreaterThan(prior);
        prior = index;
      }
    }
    const product = groups.find((group) => group.group === 'PRODUCTS')?.items.find((item) => item.name === name);
    if (product?.link.state !== 'available') {
      throw new Error('Run Product needs a destination');
    }
    const box = boxOf(page);
    await box.press('ArrowDown');
    await expect(list.getByRole('option').filter({ hasText: name })).toHaveAttribute('data-highlighted', '');
    await box.press('Enter');
    await expect(page.browser).toHaveURL(new URL(product.link.url, base).href);
    await expect(page.screen.getByRole('heading', { level: 1, name })).toBeVisible();
  });
  // STOREFRONT_LIVE_SKU identifies the non-default option labelled STOREFRONT_LIVE_VARIANT.
  test('keyboard selection of a unique SKU opens its selected Variant', async ({ page }) => {
    test.skip(sku === undefined, 'Set STOREFRONT_LIVE_SKU for this journey');
    const name = productName();
    const value = required('STOREFRONT_LIVE_VARIANT');
    const groups = await openPanel(page, sku);
    const products = groups.find((group) => group.group === 'PRODUCTS');
    expect(products?.items).toMatchObject([{ exactTarget: { kind: 'variant' }, name }]);
    const box = boxOf(page);
    await box.press('ArrowDown');
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toHaveAttribute('data-highlighted', '');
    await box.press('Enter');
    await expect(page.screen.getByRole('heading', { level: 1, name })).toBeVisible();
    const option = page.screen
      .getByRole('navigation', { name: 'Varianta' })
      .getByRole('link', { exact: true, name: value });
    await expect(option).toHaveAttribute('aria-current', 'true');
  });
  test('Escape dismisses options without moving focus', async ({ page }) => {
    await openPanel(page);
    const box = boxOf(page);
    await box.press('Escape');
    await expect(box).toBeFocused();
    await expect(box).toHaveAttribute('aria-expanded', 'false');
    await expect(page.screen.getByRole('listbox')).toBeHidden();
  });
  test('no matches are not an outage', async ({ page }) => {
    await page.browser.goto(resultsOf(START));
    await boxOf(page).fill(absent);
    await expect(page.screen.getByText(empty)).toBeVisible();
    await expect(page.screen.getByText(unavailable, { exact: false })).toBeHidden();
  });
  test('invalid filters are not empty, unavailable or internal Partial', async ({ page }) => {
    const target = new URL(resultsOf(query));
    target.searchParams.set('filters', 'invalid');
    await page.browser.goto(target.href);
    const main = page.screen.getByRole('main');
    await expect(main).toContainText('Požadavek na vyhledávání není platný.');
    await expect(main).not.toContainText(/partial|Nic nebylo nalezeno|Vyhledávání nyní není dostupné/iu);
    await expect(main.getByRole('link')).toHaveCount(0);
  });
  test('unavailable is not empty', async ({ page }) => {
    const word = required('STOREFRONT_LIVE_UNAVAILABLE_QUERY');
    await page.browser.goto(resultsOf(START));
    await boxOf(page).fill(word);
    await expect(page.screen.getByText(unavailable)).toBeVisible();
    await expect(page.screen.getByText(empty, { exact: false })).toBeHidden();
  });
  test('Guest cannot find a private name in options, results or links', async ({ page }) => {
    const name = required('STOREFRONT_LIVE_HIDDEN_NAME');
    await page.browser.goto(resultsOf(START));
    await boxOf(page).fill(name);
    await expect(page.screen.getByText(empty)).toBeVisible();
    await boxOf(page).press('Enter');
    await expectSearch(page, name);
    const main = page.screen.getByRole('main');
    await expect(main).toContainText('Nic nebylo nalezeno');
    await expect(main.getByRole('link')).toHaveCount(0);
  });
  for (const change of ['text', 'language']) {
    test(`late answers cannot overwrite a change of ${change}`, async ({ page }) => {
      const name = productName();
      const other = change === 'language' ? required('STOREFRONT_LIVE_OTHER_LANGUAGE') : '';
      await page.browser.goto(resultsOf(START));
      await boxOf(page).clear();
      const held = await holdNextAnswer(page);
      await boxOf(page).fill(query);
      await expect.poll(() => held.length).toBe(1);
      if (other !== '') {
        const target = new URL(resultsOf(START));
        target.searchParams.set('lang', other);
        await page.browser.goto(target.href);
      }
      const pending = suggestions(page);
      await boxOf(page).fill(other === '' ? absent : query);
      await pending;
      const current = other === '' ? page.screen.getByText(empty) : page.screen.getByRole('option').first();
      await expect(current).toBeVisible();
      await page.browser.evaluate((wrong) => {
        const watch = new MutationObserver(() => {
          if (document.querySelector('[role=listbox]')?.textContent?.includes(wrong) === true) {
            document.body.dataset['stale'] = 'yes';
          }
        });
        watch.observe(document.body, { characterData: true, childList: true, subtree: true });
        return null;
      }, name);
      await answerLate(page, held, name);
      await expect(current).toBeVisible();
      await expect(page.screen.getByRole('option').filter({ hasText: name })).toHaveCount(0);
      await expect(page.browser.locator('body')).not.toHaveAttribute('data-stale', 'yes');
      await expect(boxOf(page)).toHaveValue(other === '' ? absent : query);
    });
  }
  test('only the shop BFF receives search requests, without confidential credentials', async ({ page }) => {
    const accepted: boolean[] = [];
    await page.browser.route('**/*', async (route) => {
      const { headers, postData, url } = route.request;
      accepted.push(
        new URL(url).origin === new URL(base).origin &&
          !('authorization' in headers) &&
          !/client[_-]?secret|access_token|bearer%20/iu.test(
            [url, postData, ...Object.entries(headers).flat()].join(' '),
          ),
      );
      await route.fallback();
    });
    await openPanel(page);
    await boxOf(page).press('Enter');
    await expect(page.screen.getByRole('main')).toContainText(PRODUCTS);
    expect(accepted.length).toBeGreaterThan(0);
    expect(accepted.every(Boolean)).toBe(true);
  });
});
