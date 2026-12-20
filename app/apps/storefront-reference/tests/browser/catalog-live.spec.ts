/* Deployed Czech shop only: STOREFRONT_LIVE_BASE_URL, STOREFRONT_LIVE_LANGUAGE and STOREFRONT_LIVE_QUERY
 * as in search-live. RUN_PRODUCT_NAME is a linked Product in both views. STOREFRONT_LIVE_FACET names a
 * checkbox, STOREFRONT_LIVE_FILTER_ID its category, brand or attribute ID. STOREFRONT_LIVE_VARIANT is a
 * different, fully selectable option. STOREFRONT_LIVE_PAGE_QUERY must have multiple pages.
 * STOREFRONT_LIVE_NO_PRICE_NAME and STOREFRONT_LIVE_UNKNOWN_STOCK_NAME identify Products with those owner states.
 * Signed-in cases require STOREFRONT_LIVE_LOGIN_PATH (same-origin HTTPS shop sign-in), STOREFRONT_LIVE_EMAIL
 * and STOREFRONT_LIVE_PASSWORD. STOREFRONT_LIVE_COMPANY and STOREFRONT_LIVE_OTHER_COMPANY are chooser labels.
 * For revocation only, set STOREFRONT_LIVE_REVOKE=operator; run alone headed. Revoke externally when the
 * private suggestion appears. A second tab verifies denial before the stored destination is opened. Restore
 * externally afterwards. Never enable debugging, traces or recording for signed-in runs.
 */
import { RenderPurchaseFactsSchema } from '@app/storefront-foundation/render/view';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { Result, Schema } from 'effect';
import { SearchQuestionSchema, SearchAnswerSchema } from '../../src/search/search-wire.ts';
import { amountOf } from '../../src/storefront/amount.ts';
import { labelsOf } from '../../src/storefront/labels.ts';
import { PURCHASE_MEDIA_TYPE } from '../../src/storefront/purchase-media-type.ts';
import {
  base,
  boxOf,
  deployment,
  heldAnswer,
  language,
  productName,
  query,
  required,
  resultsOf,
  START,
} from './live-shop.ts';
import type { HeldAnswer } from './live-shop.ts';

import {
  accountReply,
  chooser,
  companyButton,
  companyTrigger,
  loginUrl,
  signInButton,
  signOutButton,
  submitLogin,
} from './shop-login.ts';

deployment();
test.use({ screenshot: 'off', trace: 'off', video: 'off' });
test.skip(({ javaScriptEnabled }) => !javaScriptEnabled);
const mark = async (control: Locator) => {
  await control.focus();
  return await control.evaluate((element) => {
    element.scrollIntoView({ block: 'center' });
    document.body.dataset['marker'] = 'kept';
    return globalThis.scrollY;
  });
};
const stayed = async (control: Locator, scroll: number) => {
  await expect(control).toBeFocused();
  await expect(control.page().locator('body')).toHaveAttribute('data-marker', 'kept');
  expect(await control.evaluate(() => globalThis.scrollY)).toBe(scroll);
};
const listing = async (page: Page) => {
  const response = await page.waitForResponse((reply) => {
    const request = reply.request();
    if (request.method() !== 'POST' || new URL(reply.url()).pathname !== '/search') {
      return false;
    }
    const decoded = Schema.decodeUnknownResult(SearchQuestionSchema)(request.postDataJSON());
    return Result.isSuccess(decoded) && decoded.success.kind === 'list';
  });
  const question = Result.getOrThrow(
    Schema.decodeUnknownResult(SearchQuestionSchema)(response.request().postDataJSON()),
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
  const products = page.getByRole('main').locator('section', { has: page.getByRole('heading', { name: 'Produkty' }) });
  const items = products.getByRole('listitem');
  expect(result.answer.items.length).toBeGreaterThan(0);
  await expect(items).toHaveCount(result.answer.items.length);
  await expect(items).toContainText(result.answer.items.map((item) => item.name));
  return question;
};
const detail = (page: Page, name: string) => page.getByRole('heading', { level: 1, name });
const resultLink = (page: Page, name: string) => page.getByRole('main').getByRole('link', { exact: true, name });
const purchase = async (page: Page) => {
  const response = await page.waitForResponse(
    (reply) => reply.request().headers()['accept']?.startsWith(PURCHASE_MEDIA_TYPE) === true,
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
  await expect(page.getByText(stock, { exact: true })).toBeVisible();
  await expect(page.getByText(priceText(), { exact: true })).toBeVisible();
};
for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({ hasTouch: touch, viewport: touch ? { height: 844, width: 390 } : { height: 800, width: 1280 } });
    const choose = (control: Locator) => (touch ? control.tap() : control.click());
    test('facet and title sort autoapply typed filters and preserve the served order', async ({ page }) => {
      const name = required('STOREFRONT_LIVE_FACET');
      const id = required('STOREFRONT_LIVE_FILTER_ID');
      await page.goto(resultsOf(query));
      const facet = page.getByRole('checkbox', { name });
      const scroll = await mark(facet);
      const first = listing(page);
      await choose(facet);
      const { filters } = await first;
      expect([
        ...(filters.categoryIds ?? []),
        ...(filters.brandIds ?? []),
        ...(filters.attributes ?? []).map((attribute) => attribute.attributeId),
      ]).toContain(id);
      await expect(page).toHaveURL(/filters=/u);
      await expect(facet).toBeChecked();
      await stayed(facet, scroll);
      const sort = page.getByRole('main').getByRole('combobox');
      const before = await mark(sort);
      await choose(sort);
      const next = listing(page);
      await choose(page.getByRole('option', { name: 'Název A–Z' }));
      const sorted = await next;
      expect(sorted.filters).toEqual(filters);
      expect(sorted.sort).toBe('TITLE_ASC');
      await expect(page).toHaveURL(/sort=TITLE_ASC/u);
      await stayed(sort, before);
    });
    test('Variant choice keeps its axis, focus and Current purchase facts without redundant filters', async ({
      page,
    }) => {
      const name = productName();
      const value = required('STOREFRONT_LIVE_VARIANT');
      await page.goto(resultsOf(query));
      await resultLink(page, name).click();
      await expect(detail(page, name)).toBeVisible();
      const option = page.getByRole('navigation', { name: 'Varianta' }).getByRole('link', { exact: true, name: value });
      await expect(option).not.toHaveAttribute('aria-current', 'true');
      await expect(page.getByRole('button', { name: /apply|použít|potvrdit/iu })).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('combobox', { name: /cena|materiál/iu })).toHaveCount(0);
      const scroll = await mark(option);
      const pending = purchase(page);
      await choose(option);
      await pending;
      await expect(option).toHaveAttribute('aria-current', 'true');
      await stayed(option, scroll);
    });
  });
}
test('suggestions and Full Search open the same Current detail', async ({ page }) => {
  const name = productName();
  await page.goto(resultsOf(START));
  await boxOf(page).fill(query);
  await page.getByRole('option').filter({ hasText: name }).click();
  await expect(detail(page, name)).toBeVisible();
  const url = page.url();
  await page.goto(resultsOf(query));
  await resultLink(page, name).click();
  await expect(page).toHaveURL(url);
  await expect(detail(page, name)).toBeVisible();
});
test('a real next page has its own cursor and first page restores the original hits', async ({ page }) => {
  const word = required('STOREFRONT_LIVE_PAGE_QUERY');
  await page.goto(resultsOf(word));
  const main = page.getByRole('main');
  const next = page.getByRole('button', { name: 'Další stránka' });
  await expect(next).toBeVisible();
  const links = main.getByRole('link');
  const original = await links.allTextContents();
  expect(original.length).toBeGreaterThan(0);
  const pending = listing(page);
  await next.click();
  const question = await pending;
  expect(question.cursor).toBeTruthy();
  await expect(page).toHaveURL(/after=/u);
  await expect(links).not.toHaveText(original);
  await page.getByRole('button', { name: 'První stránka' }).click();
  await expect(page).not.toHaveURL(/after=/u);
  await expect(links).toHaveText(original);
});

test('rapid facet removal wins even if its filtered answer arrives last', async ({ page }) => {
  const name = required('STOREFRONT_LIVE_FACET');
  await page.goto(resultsOf(query));
  const facet = page.getByRole('checkbox', { name });
  await expect(facet).toBeVisible();
  const links = page.getByRole('main').getByRole('link');
  const original = await links.allTextContents();
  expect(original.length).toBeGreaterThan(0);
  const held = Promise.withResolvers<true>();
  const release = Promise.withResolvers<true>();
  const done = Promise.withResolvers<true>();
  await page.route(
    '**/search',
    async (route) => {
      const response = await route.fetch();
      const result = Result.getOrThrow(Schema.decodeUnknownResult(SearchAnswerSchema)(await response.json()));
      if (result.outcome !== 'ANSWER' || result.kind !== 'list' || result.answer.state !== 'results') {
        throw new Error('Expected filtered answer');
      }
      expect(result.answer.items.map((item) => item.name)).not.toEqual(original);
      held.resolve(true);
      await release.promise;
      await route.fulfill({ response });
      done.resolve(true);
    },
    { times: 1 },
  );
  await facet.click();
  await held.promise;
  await facet.click();
  await expect(facet).not.toBeChecked();
  await expect(links).toHaveText(original);
  release.resolve(true);
  await done.promise;
  await expect(page).not.toHaveURL(/filters=/u);
  await expect(links).toHaveText(original);
});
const loginAt = async (page: Page, origin: string, path: string, credentials: { email: string; password: string }) => {
  await page.goto(loginUrl(origin, path));
  const submit = signInButton(page);
  await expect(submit).toBeVisible();
  const [reply] = await Promise.all([
    page.waitForResponse(accountReply(page, 'login')),
    submit.evaluate(submitLogin, { ...credentials, origin }),
  ]);
  expect(reply.status()).toBe(204);
  await expect(signOutButton(page)).toBeVisible();
};
const signOut = async (page: Page) => {
  const [reply] = await Promise.all([page.waitForResponse(accountReply(page, 'logout')), signOutButton(page).click()]);
  expect(reply.status()).toBe(204);
  await expect(signInButton(page)).toBeVisible();
};
const submitCompany = async (page: Page, status: number) => {
  const [reply] = await Promise.all([page.waitForResponse(accountReply(page, 'company')), companyButton(page).click()]);
  expect(reply.status()).toBe(status);
};
const company = async (page: Page, label: string) => {
  await companyTrigger(page).click();
  await page.getByRole('option', { exact: true, name: label }).click();
  await expect(chooser(page)).toHaveValue(label);
  await submitCompany(page, 204);
  await expect(chooser(page)).toHaveValue(label);
  return label;
};
const signIn = (page: Page) =>
  loginAt(page, new URL(base).origin, required('STOREFRONT_LIVE_LOGIN_PATH'), {
    email: required('STOREFRONT_LIVE_EMAIL'),
    password: required('STOREFRONT_LIVE_PASSWORD'),
  });
const words = labelsOf(language).search;
const signedPanel = async (page: Page, name: string) => {
  const label = required('STOREFRONT_LIVE_COMPANY');
  await signIn(page);
  await company(page, label);
  await page.goto(resultsOf(query));
  const link = resultLink(page, name);
  await expect(link).toBeVisible();
  const href = await link.getAttribute('href');
  if (href === null) {
    throw new Error('Expected private destination');
  }
  await boxOf(page).fill(query);
  await expect(page.getByRole('option').filter({ hasText: name })).toBeVisible();
  return new URL(href, base).href;
};
test.describe('signed-in shop', () => {
  test('no price is not zero, an outage or no result', async ({ page }) => {
    const name = required('STOREFRONT_LIVE_NO_PRICE_NAME');
    await signIn(page);
    await page.goto(resultsOf(name));
    const row = page.getByRole('listitem').filter({ has: page.getByRole('link', { exact: true, name }) });
    await expect(row).toContainText(words.results.noPrice);
    await expect(row).not.toContainText(words.results.variantPrice);
    await expect(row).not.toContainText(words.results.packagePrice);
    await expect(page.getByRole('main')).not.toContainText(words.results.pricingUnavailable);
  });
  test('Retail sign-in opens the customer result and signs out without retaining a private suggestion', async ({
    page,
  }) => {
    const name = required('STOREFRONT_LIVE_HIDDEN_NAME');
    await signIn(page);
    await page.goto(resultsOf(name));
    await expect(resultLink(page, name)).toBeVisible();
    await boxOf(page).fill(name);
    await expect(page.getByRole('option').filter({ hasText: name })).toBeVisible();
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
    await boxOf(page).fill(name);
    await expect.poll(() => held.length).toBe(1);
    await signOut(page);
    const late = heldAnswer(held, name);
    await late.route.fulfill({ response: late.response });
    await page.evaluate(async () => {
      const frame = Promise.withResolvers<true>();
      requestAnimationFrame(() => {
        frame.resolve(true);
      });
      await frame.promise;
    });
    await expect(page.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await page.goto(resultsOf(name));
    await expect(page.getByRole('main')).toContainText(words.results.none);
    await expect(resultLink(page, name)).toHaveCount(0);
  });
  test('changing company drops the private suggestion and result', async ({ page }) => {
    const other = required('STOREFRONT_LIVE_OTHER_COMPANY');
    const name = required('STOREFRONT_LIVE_PRIVATE_NAME');
    expect(name).not.toBe(productName());
    await signedPanel(page, name);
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
    await company(page, other);
    await expect(page.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await boxOf(page).fill(name);
    await expect(page.getByText(words.box.noSuggestions)).toBeVisible();
    const late = heldAnswer(held, name);
    await late.route.fulfill({ response: late.response });
    await page.evaluate(async () => {
      const frame = Promise.withResolvers<true>();
      requestAnimationFrame(() => {
        frame.resolve(true);
      });
      await frame.promise;
    });
    await expect(page.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    await expect(page.getByText(words.box.noSuggestions)).toBeVisible();
    await boxOf(page).press('Enter');
    await expect(page.getByRole('main')).toContainText(words.results.none);
    await expect(resultLink(page, name)).toHaveCount(0);
  });
  test('external revocation clears the open panel and denies the stored Product link', async ({ page }) => {
    test.skip(required('STOREFRONT_LIVE_REVOKE') !== 'operator', 'Set STOREFRONT_LIVE_REVOKE=operator');
    // The operator revokes by hand once the private suggestion shows; the wait for that stays bounded.
    test.setTimeout(90_000);
    const name = required('STOREFRONT_LIVE_PRIVATE_NAME');
    expect(name).not.toBe(productName());
    const witness = await page.context().newPage();
    const stored = await page.context().newPage();
    await page.bringToFront();
    const href = await signedPanel(page, name);
    await stored.goto(resultsOf(query));
    const link = resultLink(stored, name);
    await expect(link).toBeVisible();
    await expect(page.getByRole('option').filter({ hasText: name })).toBeVisible();
    await expect
      .poll(
        async () => {
          await witness.goto(resultsOf(query));
          const denied = witness.getByText('K těmto výsledkům nemáte přístup.').first();
          await denied.or(resultLink(witness, name)).first().waitFor();
          return await denied.isVisible();
        },
        { intervals: [500, 1000], timeout: 60_000 },
      )
      .toBe(true);
    await witness.close();
    await expect(page.getByRole('option').filter({ hasText: name })).toHaveCount(0);
    const response = stored.waitForResponse((reply) => reply.request().isNavigationRequest() && reply.url() === href);
    await link.click();
    const refusal = await response;
    expect([403, 404]).toContain(refusal.status());
    await expect(stored.getByRole('heading', { level: 1, name })).toHaveCount(0);
    await expect(stored.getByRole('navigation', { name: 'Varianta' })).toHaveCount(0);
  });
});

test('unknown stock is neither in stock nor sold out', async ({ page }) => {
  const name = required('STOREFRONT_LIVE_UNKNOWN_STOCK_NAME');
  await page.goto(resultsOf(name));
  const row = page.getByRole('listitem').filter({ has: page.getByRole('link', { exact: true, name }) });
  await expect(row).toContainText('Dostupnost není známa');
  await expect(row).not.toContainText(/skladem/iu);
});
test('a previous page cursor cannot continue a changed search and can recover', async ({ page }) => {
  const word = required('STOREFRONT_LIVE_PAGE_QUERY');
  expect(word).not.toBe(query);
  await page.goto(resultsOf(word));
  await page.getByRole('button', { name: 'Další stránka' }).click();
  await expect(page).toHaveURL(/after=/u);
  const changed = new URL(page.url());
  changed.searchParams.set('q', query);
  await page.goto(changed.href);
  const main = page.getByRole('main');
  await expect(main).toContainText('Spusťte vyhledávání znovu.');
  await page.getByRole('button', { name: 'První stránka' }).click();
  await expect(page).not.toHaveURL(/after=/u);
  await expect(main.getByRole('link').first()).toBeVisible();
  await expect(main).not.toContainText('Spusťte vyhledávání znovu.');
});
