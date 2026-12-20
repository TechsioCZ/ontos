import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { Result, Schema } from 'effect';

/*
 * The storefront's search on a deployed storefront (#1599, #1647, #1704): its real server, the real Commerce Storefront
 * API and Commerce Search behind it, and nothing answered by the test. It runs only when STOREFRONT_LIVE_BASE_URL names
 * the deployment (on DEV the OntOS Demo shop's origin, supplied by the operator), STOREFRONT_LIVE_LANGUAGE the
 * language its search form sends (`cs` there) and STOREFRONT_LIVE_QUERY a word that finds at least one Product the
 * deployment publishes (the DEV search proof's `--existing-query`). Unless a SKU is requested, missing inputs skip the suite, as in CI,
 * which has no deployment to ask; `search.spec.ts` proves the browser behaviour that needs no real answer.
 */
// RUN_PRODUCT_NAME is the first enabled suggestion. STOREFRONT_LIVE_OTHER_LANGUAGE serves a different
// translation. STOREFRONT_LIVE_HIDDEN_NAME is a known private Product. STOREFRONT_LIVE_UNAVAILABLE_QUERY
// selects an operator-provided unavailable case. Czech UI, configured group order from the live response.
import { SearchAnswerSchema, SearchQuestionSchema } from '../../src/search/search-wire.ts';
import {
  base,
  boxOf,
  deployment,
  heldAnswer,
  productName,
  query,
  required,
  resultsOf,
  searchesFor,
  searchForm,
  START,
} from './live-shop.ts';
import type { HeldAnswer } from './live-shop.ts';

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
deployment();
test('the first HTML searches without JavaScript', async ({ page }, info) => {
  test.skip(info.project.name !== 'no-javascript', 'native form');
  await page.goto(resultsOf(START));
  const input = searchForm(page).locator('input[name=q]');
  await input.fill(query);
  await input.press('Enter');
  await expect(page).toHaveURL(searchesFor(query));
});
test.describe('interactive search on the deployment', () => {
  test.skip(({ javaScriptEnabled }) => !javaScriptEnabled);
  test('suggestions name the Products the deployment finds', async ({ page }) => {
    await page.goto(resultsOf(START));
    await searchForm(page).getByRole('combobox').fill(query);
    const list = page.getByRole('listbox');
    await expect(list).toContainText(PRODUCTS);
    await expect(list.getByRole('option').first()).toBeVisible();
  });
  test('Enter without a choice opens the results of the query', async ({ page }) => {
    await page.goto(resultsOf(START));
    const box = searchForm(page).getByRole('combobox');
    await box.fill(query);
    await expect(box).toHaveAttribute('aria-expanded', 'true');
    await box.press('Enter');
    await expect(page).toHaveURL(searchesFor(query));
  });
  test('the results page lists the Products the deployment finds', async ({ page }) => {
    await page.goto(resultsOf(query));
    const main = page.getByRole('main');
    const products = main.locator('section', { has: page.getByRole('heading', { name: PRODUCTS }) });
    await expect(products.getByRole('listitem').first()).toBeVisible();
    await expect(main).not.toContainText('Nic nebylo nalezeno');
  });
});
const suggestions = (page: Page) =>
  page.waitForResponse((response) => {
    const request = response.request();
    if (request.method() !== 'POST' || new URL(response.url()).pathname !== '/search') {
      return false;
    }
    const decoded = Schema.decodeUnknownResult(SearchQuestionSchema)(request.postDataJSON());
    return Result.isSuccess(decoded) && decoded.success.kind === 'suggestions';
  });
const openPanel = async (page: Page, words = query) => {
  await page.goto(resultsOf(START));
  const pending = suggestions(page);
  await boxOf(page).fill(words);
  const response = await pending;
  const result = Result.getOrThrow(Schema.decodeUnknownResult(SearchAnswerSchema)(await response.json()));
  if (result.outcome !== 'ANSWER' || result.kind !== 'suggestions' || result.answer.state !== 'suggestions') {
    throw new Error('Expected live suggestions');
  }
  await expect(page.getByRole('option').first()).toBeVisible();
  return result.answer.groups;
};
const empty = 'Žádné návrhy';
const unavailable = 'Návrhy teď nejsou k dispozici';
const absent = `nula${globalThis.crypto.randomUUID().slice(0, 8)}`;
test.describe('live suggestion boundaries', () => {
  test.skip(({ javaScriptEnabled }) => !javaScriptEnabled);
  test('groups keep the served order and keyboard selection opens the first Product URL', async ({ page }) => {
    const name = productName();
    const groups = await openPanel(page);
    const labels = { CATEGORIES: 'Kategorie', CONTENT: 'Obsah', PRODUCTS };
    const list = page.getByRole('listbox');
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
    await expect(page).toHaveURL(new URL(product.link.url, base).href);
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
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
    await expect(page.getByRole('option').filter({ hasText: name })).toHaveAttribute('data-highlighted', '');
    await box.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    const option = page.getByRole('navigation', { name: 'Varianta' }).getByRole('link', { exact: true, name: value });
    await expect(option).toHaveAttribute('aria-current', 'true');
  });
  test('Escape dismisses options without moving focus', async ({ page }) => {
    await openPanel(page);
    const box = boxOf(page);
    await box.press('Escape');
    await expect(box).toBeFocused();
    await expect(box).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('listbox')).toBeHidden();
  });
  test('no matches are not an outage', async ({ page }) => {
    await page.goto(resultsOf(START));
    await boxOf(page).fill(absent);
    await expect(page.getByText(empty)).toBeVisible();
    await expect(page.getByText(unavailable)).toBeHidden();
  });
  test('invalid filters are not empty, unavailable or internal Partial', async ({ page }) => {
    const target = new URL(resultsOf(query));
    target.searchParams.set('filters', 'invalid');
    await page.goto(target.href);
    const main = page.getByRole('main');
    await expect(main).toContainText('Požadavek na vyhledávání není platný.');
    await expect(main).not.toContainText(/partial|Nic nebylo nalezeno|Vyhledávání nyní není dostupné/iu);
    await expect(main.getByRole('link')).toHaveCount(0);
  });
  test('unavailable is not empty', async ({ page }) => {
    const word = required('STOREFRONT_LIVE_UNAVAILABLE_QUERY');
    await page.goto(resultsOf(START));
    await boxOf(page).fill(word);
    await expect(page.getByText(unavailable)).toBeVisible();
    await expect(page.getByText(empty)).toBeHidden();
  });
  test('Guest cannot find a private name in options, results or links', async ({ page }) => {
    const name = required('STOREFRONT_LIVE_HIDDEN_NAME');
    await page.goto(resultsOf(START));
    await boxOf(page).fill(name);
    await expect(page.getByText(empty)).toBeVisible();
    await boxOf(page).press('Enter');
    await expect(page).toHaveURL(searchesFor(name));
    const main = page.getByRole('main');
    await expect(main).toContainText('Nic nebylo nalezeno');
    await expect(main.getByRole('link')).toHaveCount(0);
  });
  for (const change of ['text', 'language']) {
    test(`late answers cannot overwrite a change of ${change}`, async ({ page }) => {
      const name = productName();
      const other = change === 'language' ? required('STOREFRONT_LIVE_OTHER_LANGUAGE') : '';
      await page.goto(resultsOf(START));
      const held: HeldAnswer[] = [];
      await boxOf(page).clear();
      await page.route(
        '**/search',
        async (route) => {
          const response = await route.fetch();
          held.push({ body: await response.json(), response, route });
        },
        { times: 1 },
      );
      await boxOf(page).fill(query);
      await expect.poll(() => held.length).toBe(1);
      if (other !== '') {
        const target = new URL(resultsOf(START));
        target.searchParams.set('lang', other);
        await page.goto(target.href);
      }
      const pending = suggestions(page);
      await boxOf(page).fill(other === '' ? absent : query);
      await pending;
      const current = other === '' ? page.getByText(empty) : page.getByRole('option').first();
      await expect(current).toBeVisible();
      await page.evaluate((wrong) => {
        const watch = new MutationObserver(() => {
          if (document.querySelector('[role=listbox]')?.textContent?.includes(wrong) === true) {
            document.body.dataset['stale'] = 'yes';
          }
        });
        watch.observe(document.body, { characterData: true, childList: true, subtree: true });
      }, name);
      const late = heldAnswer(held, name);
      await late.route.fulfill({ response: late.response });
      await page.evaluate(async () => {
        const frame = Promise.withResolvers<true>();
        requestAnimationFrame(() => {
          frame.resolve(true);
        });
        await frame.promise;
      });
      await expect(current).toBeVisible();
      await expect(page.getByRole('option').filter({ hasText: name })).toHaveCount(0);
      await expect(page.locator('body')).not.toHaveAttribute('data-stale', 'yes');
      await expect(boxOf(page)).toHaveValue(other === '' ? absent : query);
    });
  }
  test('only the shop BFF receives search requests, without confidential credentials', async ({ page }) => {
    const checks: Promise<boolean>[] = [];
    page.on('request', (request) => {
      checks.push(
        request
          .allHeaders()
          .then(
            (headers) =>
              new URL(request.url()).origin === new URL(base).origin &&
              !('authorization' in headers) &&
              !/client[_-]?secret|access_token|bearer%20/iu.test(
                [request.url(), request.postData(), ...Object.entries(headers).flat()].join(' '),
              ),
          ),
      );
    });
    await openPanel(page);
    await boxOf(page).press('Enter');
    await expect(page.getByRole('main')).toContainText(PRODUCTS);
    expect(checks.length).toBeGreaterThan(0);
    const accepted = await Promise.all(checks);
    expect(accepted.every(Boolean)).toBe(true);
  });
});
