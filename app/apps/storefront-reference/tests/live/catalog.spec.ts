/* Deployed Czech shop only: STOREFRONT_LIVE_BASE_URL, STOREFRONT_LIVE_LANGUAGE and STOREFRONT_LIVE_QUERY
 * as in `search.spec.ts`. RUN_PRODUCT_NAME is a linked Product in both views. STOREFRONT_LIVE_FACET names a
 * checkbox, STOREFRONT_LIVE_FILTER_ID its category, brand or attribute ID. STOREFRONT_LIVE_VARIANT is a
 * different, fully selectable option. STOREFRONT_LIVE_PAGE_QUERY must have multiple pages.
 * STOREFRONT_LIVE_NO_PRICE_NAME and STOREFRONT_LIVE_UNKNOWN_STOCK_NAME identify Products with those owner states.
 * Signed-in cases require STOREFRONT_LIVE_LOGIN_PATH (same-origin HTTPS shop sign-in), STOREFRONT_LIVE_EMAIL
 * and STOREFRONT_LIVE_PASSWORD. STOREFRONT_LIVE_COMPANY and STOREFRONT_LIVE_OTHER_COMPANY are chooser labels.
 * For revocation only, set STOREFRONT_LIVE_REVOKE=operator; run alone headed. Revoke externally when the
 * private suggestion appears. A second tab verifies denial before the stored destination is opened. Restore
 * externally afterwards. `e2e-live.config.ts` keeps traces and video off; never turn them on for signed-in runs.
 */
import { RenderPurchaseFactsSchema } from '@app/storefront-foundation/render/view';
import { credentials, expect } from 'e2e';
import type { Locator } from 'e2e';
import { Result, Schema } from 'effect';
import { SearchQuestionSchema, SearchAnswerSchema } from '../../src/search/search-wire.ts';
import { amountOf } from '../../src/storefront/amount.ts';
import { labelsOf } from '../../src/storefront/labels.ts';
import { PURCHASE_MEDIA_TYPE } from '../../src/storefront/purchase-media-type.ts';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
import {
  answerLate,
  base,
  boxOf,
  holdNextAnswer,
  language,
  productName,
  query,
  required,
  resultsOf,
  START,
  upstream,
} from '../support/live-shop.ts';
import { company, loginAt, signOut } from '../support/shop-login.ts';

const mark = async (page: ShopPage, control: Locator) => {
  await control.focus();
  return await page.browser.evaluate(() => {
    document.activeElement?.scrollIntoView({ block: 'center' });
    document.body.dataset['marker'] = 'kept';
    return globalThis.scrollY;
  });
};
const stayed = async (page: ShopPage, control: Locator, scroll: number) => {
  await expect(control).toBeFocused();
  await expect(page.browser.locator('body')).toHaveAttribute('data-marker', 'kept');
  expect(await page.browser.evaluate(() => globalThis.scrollY)).toBe(scroll);
};
const listing = async (page: ShopPage) => {
  const response = await page.browser.waitForResponse((reply) => {
    const { request } = reply;
    if (request.method !== 'POST' || new URL(reply.url).pathname !== '/search') {
      return false;
    }
    const decoded = Schema.decodeUnknownResult(SearchQuestionSchema)(JSON.parse(request.postData ?? 'null'));
    return Result.isSuccess(decoded) && decoded.success.kind === 'list';
  });
  const question = Result.getOrThrow(
    Schema.decodeUnknownResult(SearchQuestionSchema)(JSON.parse(response.request.postData ?? 'null')),
  );
  const result = Result.getOrThrow(Schema.decodeUnknownResult(SearchAnswerSchema)(await response.json()));
  if (
    question.kind !== 'list' ||
    result.outcome !== 'ANSWER' ||
    result.kind !== 'list' ||
    result.answer.state !== 'results'
  ) {
    throw new Error('Expected a complete listing');
  }
  const products = page.browser
    .locator('main section')
    .filter({ has: page.screen.getByRole('heading', { name: 'Produkty' }) });
  const items = products.getByRole('listitem');
  expect(result.answer.items.length).toBeGreaterThan(0);
  await expect(items).toHaveCount(result.answer.items.length);
  await expect(items).toContainText(result.answer.items.map((item) => item.name));
  return question;
};
const detail = (page: ShopPage, name: string) => page.screen.getByRole('heading', { level: 1, name });
const resultLink = (page: ShopPage, name: string) => page.screen.getByRole('main').getByRole('link', { name });
const purchase = async (page: ShopPage) => {
  const response = await page.browser.waitForResponse(
    (reply) => reply.request.headers['accept']?.startsWith(PURCHASE_MEDIA_TYPE) === true,
  );
  const { purchase: facts } = Result.getOrThrow(
    Schema.decodeUnknownResult(Schema.Struct({ purchase: RenderPurchaseFactsSchema }))(await response.json()),
  );
  const { availability, price } = facts;
  const words = labelsOf(language).product;
  const stock =
    availability.kind === 'NOT_READ'
      ? words.availability.notRead[availability.reason]
      : words.availability[availability.kind];
  const priceText = () => {
    if (price.kind === 'PRICED') {
      return amountOf(language, price.amount, price.currencyCode);
    }
    return price.kind === 'NOT_READ' ? words.price.notRead[price.reason] : words.price.outcome[price.kind];
  };
  await expect(page.screen.getByText(stock)).toBeVisible();
  await expect(page.screen.getByText(priceText())).toBeVisible();
};
for (const [screen, viewport] of [
  ['phone', { height: 844, width: 390 }],
  ['desktop', { height: 800, width: 1280 }],
] as const) {
  test.describe(screen, () => {
    test.beforeEach(async ({ browser }) => {
      await browser.setViewport(viewport);
    });
    test('facet and title sort autoapply typed filters and preserve the served order', async ({ page }) => {
      const name = required('STOREFRONT_LIVE_FACET');
      const id = required('STOREFRONT_LIVE_FILTER_ID');
      await page.browser.goto(resultsOf(query));
      const facet = page.screen.getByRole('checkbox', { name });
      const scroll = await mark(page, facet);
      const first = listing(page);
      await facet.click();
      const { filters } = await first;
      expect([
        ...(filters.categoryIds ?? []),
        ...(filters.brandIds ?? []),
        ...(filters.attributes ?? []).map((attribute) => attribute.attributeId),
      ]).toContain(id);
      await expect(page.browser).toHaveURL(/filters=/u);
      await expect(facet).toBeChecked();
      await stayed(page, facet, scroll);
      const sort = page.screen.getByRole('main').getByRole('combobox');
      const before = await mark(page, sort);
      await sort.click();
      const next = listing(page);
      await page.screen.getByRole('option', { name: 'Název A–Z' }).click();
      const sorted = await next;
      expect(sorted.filters).toEqual(filters);
      expect(sorted.sort).toBe('TITLE_ASC');
      await expect(page.browser).toHaveURL(/sort=TITLE_ASC/u);
      await stayed(page, sort, before);
    });
    test('Variant choice keeps its axis, focus and Current purchase facts without redundant filters', async ({
      page,
    }) => {
      const name = productName();
      const value = required('STOREFRONT_LIVE_VARIANT');
      await page.browser.goto(resultsOf(query));
      await resultLink(page, name).click();
      await expect(detail(page, name)).toBeVisible();
      const option = page.screen.getByRole('navigation', { name: 'Varianta' }).getByRole('link', { name: value });
      await expect(option).not.toHaveAttribute('aria-current', 'true');
      await expect(page.screen.getByRole('button', { name: /apply|použít|potvrdit/iu })).toHaveCount(0);
      await expect(page.screen.getByRole('main').getByRole('combobox', { name: /cena|materiál/iu })).toHaveCount(0);
      const scroll = await mark(page, option);
      const pending = purchase(page);
      await option.click();
      await pending;
      await expect(option).toHaveAttribute('aria-current', 'true');
      await stayed(page, option, scroll);
    });
  });
}
test('suggestions and Full Search open the same Current detail', async ({ page }) => {
  const name = productName();
  await page.browser.goto(resultsOf(START));
  await boxOf(page).fill(query);
  await page.screen.getByRole('option').filter({ hasText: name }).click();
  await expect(detail(page, name)).toBeVisible();
  const url = await page.browser.url();
  await page.browser.goto(resultsOf(query));
  await resultLink(page, name).click();
  await expect(page.browser).toHaveURL(url);
  await expect(detail(page, name)).toBeVisible();
});
test('a real next page has its own cursor and first page restores the original hits', async ({ page }) => {
  const word = required('STOREFRONT_LIVE_PAGE_QUERY');
  await page.browser.goto(resultsOf(word));
  const main = page.screen.getByRole('main');
  const next = page.screen.getByRole('button', { name: 'Další stránka' });
  await expect(next).toBeVisible();
  const links = main.getByRole('link');
  const original = await links.allTextContents();
  expect(original.length).toBeGreaterThan(0);
  const pending = listing(page);
  await next.click();
  const question = await pending;
  expect(question.cursor).toBeTruthy();
  await expect(page.browser).toHaveURL(/after=/u);
  await expect(links).not.toHaveText(original);
  await page.screen.getByRole('button', { name: 'První stránka' }).click();
  await expect(page.browser).not.toHaveURL(/after=/u);
  await expect(links).toHaveText(original);
});

test('rapid facet removal wins even if its filtered answer arrives last', async ({ page }) => {
  const name = required('STOREFRONT_LIVE_FACET');
  await page.browser.goto(resultsOf(query));
  const facet = page.screen.getByRole('checkbox', { name });
  await expect(facet).toBeVisible();
  const links = page.screen.getByRole('main').getByRole('link');
  const original = await links.allTextContents();
  expect(original.length).toBeGreaterThan(0);
  const held = Promise.withResolvers<true>();
  const release = Promise.withResolvers<true>();
  const done = Promise.withResolvers<true>();
  let holding = true;
  await page.browser.route('**/search', async (route) => {
    if (!holding) {
      await route.fallback();
      return;
    }
    holding = false;
    const response = await route.fetch();
    const result = Result.getOrThrow(Schema.decodeUnknownResult(SearchAnswerSchema)(await response.json()));
    if (result.outcome !== 'ANSWER' || result.kind !== 'list' || result.answer.state !== 'results') {
      throw new Error('Expected filtered answer');
    }
    expect(result.answer.items.map((item) => item.name)).not.toEqual(original);
    held.resolve(true);
    await release.promise;
    await route.fulfill(await upstream(response));
    done.resolve(true);
  });
  await facet.click();
  await held.promise;
  await facet.click();
  await expect(facet).not.toBeChecked();
  await expect(links).toHaveText(original);
  release.resolve(true);
  await done.promise;
  await expect(page.browser).not.toHaveURL(/filters=/u);
  await expect(links).toHaveText(original);
});
const signIn = async (page: ShopPage) => {
  required('STOREFRONT_LIVE_EMAIL');
  required('STOREFRONT_LIVE_PASSWORD');
  await loginAt(page, new URL(base).origin, required('STOREFRONT_LIVE_LOGIN_PATH'), credentials.user('shopper'));
};
const words = labelsOf(language).search;
const signedPanel = async (page: ShopPage, name: string) => {
  const label = required('STOREFRONT_LIVE_COMPANY');
  await signIn(page);
  await company(page, label);
  await page.browser.goto(resultsOf(query));
  const link = resultLink(page, name);
  await expect(link).toBeVisible();
  const href = await link.getAttribute('href');
  if (href === null) {
    throw new Error('Expected private destination');
  }
  await boxOf(page).fill(query);
  await expect(page.screen.getByRole('option').filter({ hasText: name })).toBeVisible();
  return new URL(href, base).href;
};
test.describe('signed-in shop', () => {
  test('no price is not zero, an outage or no result', async ({ page }) => {
    const name = required('STOREFRONT_LIVE_NO_PRICE_NAME');
    await signIn(page);
    await page.browser.goto(resultsOf(name));
    const row = page.screen.getByRole('listitem').filter({ has: page.screen.getByRole('link', { name }) });
    await expect(row).toContainText(words.results.noPrice);
    await expect(row).not.toContainText(words.results.variantPrice);
    await expect(row).not.toContainText(words.results.packagePrice);
    await expect(page.screen.getByRole('main')).not.toContainText(words.results.pricingUnavailable);
  });
  test('Retail sign-in opens the customer result and signs out without retaining a private suggestion', async ({
    page,
  }) => {
    const name = required('STOREFRONT_LIVE_HIDDEN_NAME');
    await signIn(page);
    await page.browser.goto(resultsOf(name));
    await expect(resultLink(page, name)).toBeVisible();
    await boxOf(page).fill(name);
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toBeVisible();
    await boxOf(page).clear();
    const held = await holdNextAnswer(page);
    await boxOf(page).fill(name);
    await expect.poll(() => held.length).toBe(1);
    await signOut(page);
    await answerLate(page, held, name);
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await page.browser.goto(resultsOf(name));
    await expect(page.screen.getByRole('main')).toContainText(words.results.none);
    await expect(resultLink(page, name)).toHaveCount(0);
  });
  test('changing company drops the private suggestion and result', async ({ page }) => {
    const other = required('STOREFRONT_LIVE_OTHER_COMPANY');
    const name = required('STOREFRONT_LIVE_PRIVATE_NAME');
    expect(name).not.toBe(productName());
    await signedPanel(page, name);
    await boxOf(page).clear();
    const held = await holdNextAnswer(page);
    await boxOf(page).fill(query);
    await expect.poll(() => held.length).toBe(1);
    await company(page, other);
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await boxOf(page).fill(name);
    await expect(page.screen.getByText(words.box.noSuggestions)).toBeVisible();
    await answerLate(page, held, name);
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await expect(page.screen.getByText(words.box.noSuggestions)).toBeVisible();
    await boxOf(page).press('Enter');
    await expect(page.screen.getByRole('main')).toContainText(words.results.none);
    await expect(resultLink(page, name)).toHaveCount(0);
  });
  test('external revocation clears the open panel and denies the stored Product link', async ({ page }) => {
    test.skip(required('STOREFRONT_LIVE_REVOKE') !== 'operator', 'Set STOREFRONT_LIVE_REVOKE=operator');
    // The operator revokes by hand once the private suggestion shows; the wait for that stays bounded.
    test.setTimeout(90_000);
    const name = required('STOREFRONT_LIVE_PRIVATE_NAME');
    expect(name).not.toBe(productName());
    const [home] = page.browser.tabs();
    const href = await signedPanel(page, name);
    // Another tab of the same session verifies the denial, a third holds the stored link; the first keeps its open panel.
    const stored = await page.browser.newTab();
    await page.browser.goto(resultsOf(query));
    const link = resultLink(page, name);
    await expect(link).toBeVisible();
    await home?.activate();
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toBeVisible();
    const witness = await page.browser.newTab();
    await expect
      .poll(
        async () => {
          await page.browser.goto(resultsOf(query));
          const denied = page.screen.getByText('K těmto výsledkům nemáte přístup.').first();
          await denied.or(resultLink(page, name)).first().waitFor();
          return await denied.isVisible();
        },
        { intervals: [500, 1000], timeout: 60_000 },
      )
      .toBe(true);
    await witness.close();
    await home?.activate();
    await expect(page.screen.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await stored.activate();
    const response = page.browser.waitForResponse(href);
    await link.click();
    const refusal = await response;
    expect([403, 404]).toContain(refusal.status);
    await expect(page.screen.getByRole('heading', { level: 1, name })).toHaveCount(0);
    await expect(page.screen.getByRole('navigation', { name: 'Varianta' })).toHaveCount(0);
  });
});

test('unknown stock is neither in stock nor sold out', async ({ page }) => {
  const name = required('STOREFRONT_LIVE_UNKNOWN_STOCK_NAME');
  await page.browser.goto(resultsOf(name));
  const row = page.screen.getByRole('listitem').filter({ has: page.screen.getByRole('link', { name }) });
  await expect(row).toContainText('Dostupnost není známa');
  await expect(row).not.toContainText(/skladem/iu);
});
test('a previous page cursor cannot continue a changed search and can recover', async ({ page }) => {
  const word = required('STOREFRONT_LIVE_PAGE_QUERY');
  expect(word).not.toBe(query);
  await page.browser.goto(resultsOf(word));
  await page.screen.getByRole('button', { name: 'Další stránka' }).click();
  await expect(page.browser).toHaveURL(/after=/u);
  const changed = new URL(await page.browser.url());
  changed.searchParams.set('q', query);
  await page.browser.goto(changed.href);
  const main = page.screen.getByRole('main');
  await expect(main).toContainText('Spusťte vyhledávání znovu.');
  await page.screen.getByRole('button', { name: 'První stránka' }).click();
  await expect(page.browser).not.toHaveURL(/after=/u);
  await expect(main.getByRole('link').first()).toBeVisible();
  await expect(main).not.toContainText('Spusťte vyhledávání znovu.');
});
