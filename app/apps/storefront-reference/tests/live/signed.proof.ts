import type { BrowserTab, WebRoute } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import type { Locator } from 'e2e';
import { amountOf } from '../../src/storefront/amount.ts';
import { labelsOf } from '../../src/storefront/labels.ts';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
import { boxOf, upstream } from '../support/live-shop.ts';
import { chooser, company, companyDenied, loginAt, signedOut, signOut } from '../support/shop-login.ts';
import { businessCase, inputs, retailCase } from '../support/signed-inputs.ts';

const { business, path, retail } = inputs();
const retailWords = labelsOf(retail.language).search.results;
const businessWords = labelsOf(business.language).search;
const priceLabels = [
  retailWords.variantPrice,
  retailWords.packagePrice,
  retailWords.fromPrice.replace('{price}', '').trim(),
  retailWords.productPrices,
];

const search = async (page: ShopPage, shop: typeof retail | typeof business, q = shop.query) => {
  await page.browser.goto(`${shop.origin}/search?${new URLSearchParams({ lang: shop.language, q }).toString()}`);
};
const body = (page: ShopPage) => page.browser.locator('body');
const main = (page: ShopPage) => page.screen.getByRole('main');
const row = (page: ShopPage, name: string) =>
  main(page)
    .getByRole('listitem')
    .filter({ has: page.screen.getByRole('link', { name }) });
const options = (page: ShopPage) => page.screen.getByRole('listbox').getByRole('option');
const suggest = async (page: ShopPage, word: string) => {
  const box = boxOf(page);
  await box.clear();
  await box.fill(word);
};
const total = (page: ShopPage, count: number) =>
  main(page).getByText(businessWords.results.total.replace('{total}', String(count)));
const activeTab = (page: ShopPage): BrowserTab => {
  const active = page.browser.tabs().find((tab) => tab.isActive());
  if (active === undefined) {
    throw new Error('Expected an active tab');
  }
  return active;
};
/** Tells the active tab the browser restored it from its back/forward cache, or put it there. */
const lifecycle = async (page: ShopPage, type: 'pagehide' | 'pageshow') => {
  await page.browser.evaluate(
    (event) => window.dispatchEvent(new PageTransitionEvent(event, { persisted: true })),
    type,
  );
};
const showsNone = async (place: Locator, labels: readonly string[]) => {
  await Promise.all(labels.map(async (label) => await expect(place).not.toContainText(label)));
};
const guest = async (page: ShopPage) => {
  await search(page, retail);
  await expect(row(page, retail.publicName)).toBeVisible();
  await showsNone(main(page), [...priceLabels, retailWords.noPrice, retailWords.pricingUnavailable]);
};

test(retailCase, async ({ page }) => {
  await guest(page);
  await loginAt(page, retail.origin, path, credentials.user('retail'));
  await search(page, retail);
  const money = amountOf(retail.language, retail.amount, retail.currency);
  await expect(row(page, retail.priced).getByText(retailWords.fromPrice.replace('{price}', money))).toBeVisible();
  const control = row(page, retail.unpriced);
  await expect(control.getByText(retailWords.noPrice)).toBeVisible();
  await showsNone(control, priceLabels);
  await expect(main(page)).not.toContainText(retailWords.pricingUnavailable);
  await suggest(page, retail.query);
  await expect(options(page).filter({ hasText: retail.priced })).toBeVisible();
  const signedIn = activeTab(page);

  const peer = await page.browser.newTab();
  await search(page, retail);
  await expect(main(page)).toContainText(money);
  await lifecycle(page, 'pagehide');
  await expect(main(page)).toHaveCount(0);
  await expect(body(page)).not.toContainText(money);
  await lifecycle(page, 'pageshow');
  await expect(main(page)).toContainText(money);
  await suggest(page, retail.query);
  await expect(options(page).filter({ hasText: retail.priced })).toBeVisible();
  await page.browser.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.set('q', 'different-query');
    url.searchParams.set('after', 'old-cursor');
    history.pushState(null, '', url.href);
    return true;
  });

  await signedIn.activate();
  const before = await page.browser.url();
  await signOut(page);
  await expect(page.browser).toHaveURL(before);

  await peer.activate();
  await signedOut(page);
  await expect(main(page).getByRole('heading', { level: 1 })).toContainText('different-query');
  expect(new URL(await page.browser.url()).searchParams.has('after')).toBe(false);
  await expect(options(page)).toHaveCount(0);
  await expect(body(page)).not.toContainText(money);
  await peer.close();

  await signedIn.activate();
  await expect(row(page, retail.publicName)).toBeVisible();
  await expect(options(page)).toHaveCount(0);
  await expect(body(page)).not.toContainText(money);
  await guest(page);
  await expect(main(page)).not.toContainText(money);
});

const buyer = async (page: ShopPage, person: 'buyerA' | 'buyerB', label: string) => {
  await loginAt(page, business.origin, path, credentials.user(person));
  await company(page, label);
  await search(page, business);
  await expect(row(page, business.shared)).toBeVisible();
};
const seesPrivate = async (page: ShopPage) => {
  await expect(total(page, 2)).toBeVisible();
  await expect(row(page, business.hidden)).toBeVisible();
  await suggest(page, business.query);
  await expect(options(page).filter({ hasText: business.hidden })).toBeVisible();
};

/** What buyer B, who holds no grant of A's company, finds of A's private Product. */
const strangerIsRefused = async (page: ShopPage) => {
  await expect(total(page, 1)).toBeVisible();
  await expect(main(page)).not.toContainText(business.hidden);
  await suggest(page, business.query);
  await expect(options(page)).toHaveCount(1);
  await expect(options(page)).toContainText(business.shared);
  await expect(page.screen.getByRole('listbox')).not.toContainText(business.hidden);
  await suggest(page, business.privateWord);
  await expect(page.screen.getByText(businessWords.box.noSuggestions)).toBeVisible();
  await expect(options(page)).toHaveCount(0);
  await search(page, business, business.privateWord);
  await expect(main(page)).toContainText(businessWords.results.none);
  await expect(main(page)).not.toContainText(business.hidden);
  await expect(total(page, 0)).toBeVisible();
  // Submit A's real identifier through B's chooser, even though it isn't offered to B.
  const before = await page.browser.url();
  await companyDenied(page, business.companyA);
  await expect(page.browser).toHaveURL(before);
  await expect(chooser(page)).toHaveValue(business.companyB);
  await expect(main(page)).toContainText(businessWords.refusal.ACCESS_DENIED);
  await expect(main(page)).not.toContainText(businessWords.results.none);
  await expect(main(page)).not.toContainText(business.hidden);
};

/** Notes, from now on, any late option or text of the former buyer that the active tab paints. */
const watchDisclosure = async (page: ShopPage) => {
  await page.browser.evaluate(
    ({ count, name }) => {
      const selector = '[role="listbox"] [role="option"]';
      const existing = new Set(document.querySelectorAll(selector));
      const stale = (text: string) => text.includes(name) || text.includes(count);
      const mark = document.documentElement.dataset;
      mark['disclosed'] = 'no';
      const paints = (record: MutationRecord) =>
        record.type === 'characterData'
          ? stale(record.target.textContent ?? '')
          : [...record.addedNodes].some((node) => stale(node.textContent ?? ''));
      // The rows and total already shown are legitimate until sign-out clears them.
      new MutationObserver((records) => {
        if (records.some(paints) || [...document.querySelectorAll(selector)].some((option) => !existing.has(option))) {
          mark['disclosed'] = 'yes';
        }
      }).observe(document.body, { characterData: true, childList: true, subtree: true });
      return true;
    },
    { count: businessWords.results.total.replace('{total}', '2'), name: business.hidden },
  );
};
const expectNothingDisclosed = async (page: ShopPage) => {
  expect(await page.browser.evaluate(() => document.documentElement.dataset['disclosed'] ?? 'unwatched')).toBe('no');
};

test(businessCase, async ({ page }) => {
  await buyer(page, 'buyerA', business.companyA);
  await seesPrivate(page);
  await expect(options(page).filter({ hasText: business.shared })).toBeVisible();
  await search(page, business, business.privateWord);
  await expect(row(page, business.hidden)).toBeVisible();
  await expect(total(page, 1)).toBeVisible();
  await suggest(page, business.privateWord);
  await expect(options(page).filter({ hasText: business.hidden })).toBeVisible();
  await signOut(page);

  await buyer(page, 'buyerB', business.companyB);
  await strangerIsRefused(page);
  await signOut(page);

  await buyer(page, 'buyerA', business.companyA);
  await search(page, business, business.privateWord);
  await expect(row(page, business.hidden)).toBeVisible();
  const first = activeTab(page);
  // Substitute a company cookie, not a server-side membership revocation. Only the detecting tab receives a restore event.
  const detector = await page.browser.newTab();
  await search(page, business);
  await expect(row(page, business.hidden)).toBeVisible();
  await page.browser.setCookies([
    { name: 'ontos-company', secure: true, url: business.origin, value: business.companyB },
  ]);
  const removed = page.browser.waitForResponse(
    (reply) => reply.status === 409 && new URLSearchParams(reply.request.postData ?? '').get('action') === 'state',
  );
  await lifecycle(page, 'pageshow');
  await removed;
  await expect(chooser(page)).toHaveValue('');
  await first.activate();
  await expect(chooser(page)).toHaveValue('');
  await expect(total(page, 1)).toHaveCount(0);
  await expect(body(page)).not.toContainText(business.hidden);
  await expect(options(page)).toHaveCount(0);

  await detector.activate();
  await company(page, business.companyA);
  await first.activate();
  await search(page, business);
  await seesPrivate(page);

  const historyTab = await page.browser.newTab();
  await search(page, business);
  await expect(row(page, business.hidden)).toBeVisible();
  const original = await page.browser.url();
  await page.browser.goto('about:blank');

  // Hold A's private suggestions until A has signed out in another tab.
  const held = Promise.withResolvers<{
    readonly answer: Awaited<ReturnType<typeof upstream>>;
    readonly route: WebRoute;
  }>();
  const endpoint = { method: 'POST', url: `${business.origin}/search` };
  await first.activate();
  await page.browser.route(endpoint, async (route) => {
    const question: unknown = JSON.parse(route.request.postData ?? 'null');
    try {
      expect(question).toMatchObject({ kind: 'suggestions', query: business.privateWord });
      const response = await route.fetch();
      const answer = await upstream(response);
      expect(answer.status).toBe(200);
      expect(await response.text()).toContain(JSON.stringify(business.hidden));
      held.resolve({ answer, route });
    } catch (error) {
      held.reject(error);
      await route.abort();
    }
  });
  await suggest(page, business.privateWord);
  const { answer, route } = await held.promise;
  await page.browser.unroute(endpoint);
  await watchDisclosure(page);

  await detector.activate();
  await signOut(page);
  await first.activate();
  await signedOut(page);
  await expect(body(page)).not.toContainText(business.hidden);
  await expect(total(page, 2)).toHaveCount(0);
  await expect(options(page)).toHaveCount(0);
  // The page may have cancelled the question at sign-out; then there is no request left to answer.
  await route.fulfill(answer).catch(() => null);
  await detector.activate();
  await buyer(page, 'buyerB', business.companyB);
  await first.activate();
  await expect(chooser(page)).toHaveValue(business.companyB);
  await expect(row(page, business.shared)).toBeVisible();
  await expect(total(page, 1)).toBeVisible();
  await expect(body(page)).not.toContainText(business.hidden);
  await expectNothingDisclosed(page);

  // Real back navigation may reload the document rather than use the back/forward cache.
  await historyTab.activate();
  await page.browser.back();
  await expect(page.browser).toHaveURL(original);
  await expect(chooser(page)).toHaveValue(business.companyB);
  await expect(row(page, business.shared)).toBeVisible();
  await expect(total(page, 1)).toBeVisible();
  await expect(body(page)).not.toContainText(business.hidden);
});
