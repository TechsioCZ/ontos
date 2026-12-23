import { expect, test } from '@playwright/test';
import type { Page, Request, Route } from '@playwright/test';
import { amountOf } from '../../src/storefront/amount.ts';
import { labelsOf } from '../../src/storefront/labels.ts';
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
import { inputs, retailCase, businessCase } from './signed-inputs.ts';

const bounded = async <T>(promise: Promise<T>, phase: string) => {
  const timeout = Promise.withResolvers<never>();
  const signal = AbortSignal.timeout(10_000);
  const expire = () => timeout.reject(new Error(`Timed out: ${phase}`));
  signal.addEventListener('abort', expire);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    signal.removeEventListener('abort', expire);
  }
};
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
const { business, path, retail } = inputs();
const search = async (page: Page, shop: typeof retail | typeof business, q = shop.query) => {
  await page.goto(`${shop.origin}/search?${new URLSearchParams({ lang: shop.language, q }).toString()}`);
};
const main = (page: Page) => page.getByRole('main');
const row = (page: Page, name: string) =>
  main(page)
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { exact: true, name }) });
const options = (page: Page) => page.getByRole('listbox').getByRole('option');
const suggest = async (page: Page, word: string) => {
  const box = page.getByRole('search').first().getByRole('combobox');
  await box.clear();
  await box.fill(word);
};
const retailWords = labelsOf(retail.language).search.results;
const priceLabels = [
  retailWords.variantPrice,
  retailWords.packagePrice,
  retailWords.fromPrice.replace('{price}', '').trim(),
  retailWords.productPrices,
];
const guest = async (page: Page) => {
  await search(page, retail);
  await expect(row(page, retail.publicName)).toBeVisible();
  await Promise.all(
    [...priceLabels, retailWords.noPrice, retailWords.pricingUnavailable].map(
      async (label) => await expect(main(page)).not.toContainText(label),
    ),
  );
};
test(retailCase, async ({ page }) => {
  await guest(page);
  await loginAt(page, retail.origin, path, retail.shopper);
  await search(page, retail);
  const words = labelsOf(retail.language).search.results;
  const money = amountOf(retail.language, retail.amount, retail.currency);
  await expect(
    row(page, retail.priced).getByText(words.fromPrice.replace('{price}', money), { exact: true }),
  ).toBeVisible();
  const control = row(page, retail.unpriced);
  await expect(control.getByText(words.noPrice, { exact: true })).toBeVisible();
  await Promise.all(priceLabels.map(async (label) => await expect(control).not.toContainText(label)));
  await expect(main(page)).not.toContainText(words.pricingUnavailable);
  await suggest(page, retail.query);
  await expect(options(page).filter({ hasText: retail.priced })).toBeVisible();
  const peer = await page.context().newPage();
  await search(peer, retail);
  await expect(main(peer)).toContainText(money);
  await peer.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect(main(peer)).toHaveCount(0);
  await expect(peer.locator('body')).not.toContainText(money);
  await peer.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(main(peer)).toContainText(money);
  await suggest(peer, retail.query);
  await expect(options(peer).filter({ hasText: retail.priced })).toBeVisible();
  await peer.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.set('q', 'different-query');
    url.searchParams.set('after', 'old-cursor');
    history.pushState(null, '', url.href);
  });
  const before = page.url();
  await signOut(page);
  await expect(page).toHaveURL(before);
  await expect(signInButton(peer)).toBeVisible();
  await expect(main(peer).getByRole('heading', { level: 1 })).toContainText('different-query');
  expect(new URL(peer.url()).searchParams.has('after')).toBe(false);
  await expect(options(peer)).toHaveCount(0);
  await expect(peer.locator('body')).not.toContainText(money);
  await peer.close();
  await expect(row(page, retail.publicName)).toBeVisible();
  await expect(options(page)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(money);
  await guest(page);
  await expect(main(page)).not.toContainText(money);
});
const buyer = async (page: Page, person: typeof business.a, label: string) => {
  await loginAt(page, business.origin, path, person);
  const id = await company(page, label);
  await search(page, business);
  await expect(row(page, business.shared)).toBeVisible();
  return id;
};
const total = async (page: Page, count: number) => {
  const text = labelsOf(business.language).search.results.total.replace('{total}', String(count));
  await expect(main(page).getByText(text, { exact: true })).toBeVisible();
};
test(businessCase, async ({ browser, page }) => {
  const id = await buyer(page, business.a, business.companyA);
  await total(page, 2);
  await expect(row(page, business.hidden)).toBeVisible();
  await suggest(page, business.query);
  await expect(options(page).filter({ hasText: business.hidden })).toBeVisible();
  await expect(options(page).filter({ hasText: business.shared })).toBeVisible();
  await search(page, business, business.privateWord);
  await expect(row(page, business.hidden)).toBeVisible();
  await total(page, 1);
  await suggest(page, business.privateWord);
  await expect(options(page).filter({ hasText: business.hidden })).toBeVisible();
  const other = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const b = await other.newPage();
    const own = await buyer(b, business.b, business.companyB);
    expect(own).not.toBe(id);
    await total(b, 1);
    await expect(main(b)).not.toContainText(business.hidden);
    await suggest(b, business.query);
    await expect(options(b)).toHaveCount(1);
    await expect(options(b)).toContainText(business.shared);
    await expect(b.getByRole('listbox')).not.toContainText(business.hidden);
    await suggest(b, business.privateWord);
    await expect(b.getByText(labelsOf(business.language).search.box.noSuggestions)).toBeVisible();
    await expect(options(b)).toHaveCount(0);
    await search(b, business, business.privateWord);
    await expect(main(b)).toContainText(labelsOf(business.language).search.results.none);
    await expect(main(b)).not.toContainText(business.hidden);
    await total(b, 0);
    // Submit A's real identifier through B's chooser, even though it isn't offered to B.
    await expect(chooser(b).locator('option').filter({ hasText: business.companyA })).toHaveCount(0);
    await chooser(b).evaluate((element, value) => {
      element.append(new Option('Unauthorized', value, true, true));
    }, id);
    const before = b.url();
    await submitCompany(b, 403);
    await expect(b).toHaveURL(before);
    await expect(chooser(b)).toHaveValue(own);
    await expect(main(b)).toContainText(labelsOf(business.language).search.refusal.ACCESS_DENIED);
    await expect(main(b)).not.toContainText(labelsOf(business.language).search.results.none);
    await expect(main(b)).not.toContainText(business.hidden);
  } finally {
    await other.close();
  }
  // Substitute a company cookie, not a server-side membership revocation. Only the detecting page receives a restore event.
  const detector = await page.context().newPage();
  await search(detector, business);
  await expect(row(detector, business.hidden)).toBeVisible();
  await page
    .context()
    .addCookies([{ name: 'ontos-company', secure: true, url: business.origin, value: business.companyB }]);
  const removed = detector.waitForResponse(
    (response) => accountReply(detector, 'state')(response) && response.status() === 409,
  );
  await detector.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await removed;
  await expect(chooser(page)).toHaveValue('');
  const oldTotal = labelsOf(business.language).search.results.total.replace('{total}', '1');
  await expect(main(page).getByText(oldTotal, { exact: true })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(business.hidden);
  await expect(options(page)).toHaveCount(0);
  await expect(chooser(detector)).toHaveValue('');
  await company(detector, business.companyA);
  await search(page, business);
  await total(page, 2);
  await expect(row(page, business.hidden)).toBeVisible();
  await suggest(page, business.query);
  await expect(options(page).filter({ hasText: business.hidden })).toBeVisible();
  const formerTotal = labelsOf(business.language).search.results.total.replace('{total}', '2');
  const historyTab = await page.context().newPage();
  await search(historyTab, business);
  await expect(row(historyTab, business.hidden)).toBeVisible();
  const original = historyTab.url();
  await historyTab.goto('about:blank');

  const held = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<boolean>();
  const settled = Promise.withResolvers<{ error?: unknown }>();
  const terminal = Promise.withResolvers<'finished' | 'failed'>();
  let captured: Request | undefined;
  const finished = (request: Request) => {
    if (request === captured) {
      terminal.resolve('finished');
    }
  };
  const failed = (request: Request) => {
    if (request === captured) {
      terminal.resolve('failed');
    }
  };
  const intercept = async (route: Route) => {
    const request = route.request();
    captured = request;
    try {
      expect(request.method()).toBe('POST');
      expect(request.postDataJSON()).toMatchObject({ kind: 'suggestions', query: business.privateWord });
      const response = await route.fetch({ maxRedirects: 0, timeout: 8000 });
      expect(response.status()).toBe(200);
      expect(await response.text()).toContain(JSON.stringify(business.hidden));
      held.resolve(true);
      await bounded(release.promise, 'release private suggestions');
      try {
        await route.fulfill({ response });
      } catch (error) {
        if (!request.failure()) {
          throw error;
        }
        // Only the matching requestfailed event and cancellation reason can pass below.
      }
      settled.resolve({});
    } catch (error) {
      held.reject(error);
      settled.resolve({ error });
      await route.abort().catch(() => null);
    }
  };
  const endpoint = `${business.origin}/search`;
  await page.route(endpoint, intercept, { times: 1 });
  page.on('requestfinished', finished);
  page.on('requestfailed', failed);
  try {
    await Promise.all([bounded(held.promise, 'capture private suggestions'), suggest(page, business.privateWord)]);
    if (!captured) {
      throw new Error('Missing private request');
    }
    expect(captured.failure()).toBeNull();
    const disclosure = await page.evaluateHandle(
      ({ count, name }) => {
        let exposed = false;
        const selector = '[role="listbox"] [role="option"]';
        const existing = new Set(document.querySelectorAll(selector));
        const stale = (text: string) => text.includes(name) || text.includes(count);
        // Existing buyer rows and totals are legitimate until logout clears them.
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            exposed ||=
              record.type === 'characterData'
                ? stale(record.target.textContent ?? '')
                : [...record.addedNodes].some((node) => stale(node.textContent ?? ''));
          }
          exposed ||= [...document.querySelectorAll(selector)].some((option) => !existing.has(option));
        });
        observer.observe(document.body, { characterData: true, childList: true, subtree: true });
        return () => {
          observer.disconnect();
          return exposed;
        };
      },
      { count: formerTotal, name: business.hidden },
    );
    try {
      await signOut(detector);
      await expect(signInButton(page)).toBeVisible();
      await expect(page.locator('body')).not.toContainText(business.hidden);
      await expect(main(page).getByText(formerTotal, { exact: true })).toHaveCount(0);
      await expect(options(page)).toHaveCount(0);
      release.resolve(true);
      const result = await bounded(settled.promise, 'finish route');
      if ('error' in result) {
        throw result.error;
      }
      if ((await bounded(terminal.promise, 'page request outcome')) === 'failed') {
        expect(captured.failure()?.errorText).toMatch(/ERR_ABORTED|NS_BINDING_ABORTED|cancelled/iu);
        test.info().annotations.push({ description: 'Cancelled by browser', type: 'private suggestions' });
      } else {
        const response = await captured.response();
        expect(response?.status()).toBe(200);
        expect(await response?.text()).toContain(JSON.stringify(business.hidden));
        test.info().annotations.push({ description: 'Received by browser', type: 'private suggestions' });
      }
      await buyer(detector, business.b, business.companyB);
      await expect(chooser(page)).toHaveValue(business.companyB);
      await expect(row(page, business.shared)).toBeVisible();
      await total(page, 1);
      await expect(page.locator('body')).not.toContainText(business.hidden);
    } finally {
      const exposed = await disclosure.evaluate((read) => read());
      await disclosure.dispose();
      expect(exposed).toBe(false);
    }
  } finally {
    release.resolve(true);
    page.off('requestfinished', finished);
    page.off('requestfailed', failed);
    await page.unroute(endpoint, intercept);
    if (captured) {
      await bounded(settled.promise, 'route cleanup');
    }
  }
  // Real back navigation may reload the document rather than use the back/forward cache.
  await historyTab.goBack();
  await expect(historyTab).toHaveURL(original);
  await expect(chooser(historyTab)).toHaveValue(business.companyB);
  await expect(row(historyTab, business.shared)).toBeVisible();
  await total(historyTab, 1);
  await expect(historyTab.locator('body')).not.toContainText(business.hidden);
  await historyTab.close();
  await detector.close();
});
