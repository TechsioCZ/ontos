import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

import { scanForLeaks } from '../support/storefront-acceptance/scanners.ts';
import { input, productUrl } from './composed-input.ts';
import { collectResponses } from './responses.ts';

/*
 * The DS rows and QD2: what a browser shows of a Product's Variants over the running deployments. Every request reaches
 * the deployment's own server; a test only holds one back, or sends it on asking for a Variant the Product does not list,
 * and what comes back is what the server answered.
 */

const UNKNOWN_VARIANT = '00000000-0000-4000-8000-000000000000';
const variantLinks = (page: Page) =>
  page.getByRole('navigation').getByRole('link').and(page.locator('[href^="?variant="]'));
const current = (page: Page) => page.locator('a[href^="?variant="][aria-current="true"]');
const pending = (page: Page) => page.locator('[data-state="pending"], [data-status="pending"]').first();

/** The hrefs of the Variant links of a page, once it is served. */
const openedVariants = async (page: Page, url: string) => {
  const response = await page.goto(url);
  expect(response?.status()).toBe(200);
  return await variantLinks(page).evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
};

const linkTo = (page: Page, href: string) => page.locator(`a[href="${href}"]`);

/** Whether an address names a Variant: that of an ask of the page's script, or of a navigation to an exact link. */
const isAsk = (url: URL) => url.searchParams.has('variant');

/** Whether a request is an ask of the page's script, not a navigation, for the Variant a link names. */
const asksFor = (request: Request, href: string) =>
  request.resourceType() === 'fetch' && `?variant=${new URL(request.url()).searchParams.get('variant')}` === href;

/** Marks the document once it has ever shown the words, so that what a later answer overwrote is still told. */
const watchFor = (page: Page, words: string) =>
  page.evaluate((shown) => {
    const look = () => {
      if (document.body.textContent.includes(shown)) {
        document.body.dataset['seen'] = 'yes';
      }
    };
    new MutationObserver(look).observe(document.body, { characterData: true, childList: true, subtree: true });
  }, words);

const seen = (page: Page) => page.evaluate(() => document.body.dataset['seen'] === 'yes');

/**
 * Waits until the scripts have taken the page over, which is when the head the server wrote is gone for their own. A click
 * before that is a plain navigation, and the bodies of the page it leaves can no longer be read.
 */
const takenOver = async (page: Page) => {
  await expect(page.locator('head > [data-rh]')).toHaveCount(0);
};

/**
 * Opens a page and makes a choice in place, once the scripts have it: a click before that is a plain navigation, which is
 * not what the tests are about. The link is marked at once; the choice is done when nothing is pending.
 */
const chooseInPlace = async (page: Page, url: string, href: string) => {
  await page.goto(url);
  await takenOver(page);
  await page.evaluate(() => {
    document.body.dataset['marker'] = 'kept';
  });
  await linkTo(page, href).click();
  await expect(linkTo(page, href)).toHaveAttribute('aria-current', 'true');
  await expect(pending(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.body.dataset['marker'])).toBe('kept');
};

/** The exact link of a Variant is served with that Variant, and no other, chosen. */
const showsExactly = async (page: Page, url: string, href: string) => {
  const response = await page.goto(`${url}${href}`);
  expect(response?.status()).toBe(200);
  await expect(current(page)).toHaveCount(1);
  await expect(linkTo(page, href)).toHaveAttribute('aria-current', 'true');
};

test('DS-1646 an exact Variant link shows its Variant, the plain address chooses none, a foreign one is refused', async ({
  page,
}) => {
  const url = productUrl('dep-multi');
  const [first = '', second = ''] = await openedVariants(page, url);
  // What a navigation hint leads to is the Product address itself: nothing is chosen for the visitor there.
  await expect(current(page)).toHaveCount(0);
  await showsExactly(page, url, second);
  await showsExactly(page, url, first);
  const refused = await page.goto(`${url}?variant=${UNKNOWN_VARIANT}`);
  expect(refused?.status()).toBe(404);
  await expect(current(page)).toHaveCount(0);
});

// The pending, overtaken and unavailable states are also the browser half of DS-1647; its empty state is server-rendered.
test.describe('DS-1647', () => {
  test('DS-1647-STATES a pending ask is said, an overtaken answer is dropped, and each other state has its own words', async ({
    page,
  }) => {
    const url = productUrl('dep-multi');
    const [first = '', second = ''] = await openedVariants(page, url);
    await expect(page.getByText('Vyberte variantu')).toBeVisible();
    const unavailable = page.getByText('se nepodařilo načíst');
    const overtaken = Promise.withResolvers<true>();
    const latest = Promise.withResolvers<true>();
    // Which asks the page has had its end of: an answer, or its own giving up. A body it never reads ends neither way.
    const ended = new Set<Request>();
    page.on('response', (response) => ended.add(response.request()));
    page.on('requestfailed', (request) => ended.add(request));
    await page.route(
      (address) => isAsk(address),
      async (route) => {
        const request = route.request();
        if (asksFor(request, first)) {
          await overtaken.promise;
          // Both Variants have the same facts, so a late answer of them would change nothing to be seen. The ask the
          // visitor left is answered with the server's own failure instead, which the page would say if it took it.
          const address = new URL(request.url());
          address.searchParams.set('variant', UNKNOWN_VARIANT);
          // The page interrupted the ask it left: the request may be gone already.
          await route.continue({ url: address.href }).catch(() => null);
          return;
        }
        if (request.resourceType() === 'fetch') {
          await latest.promise;
        }
        await route.continue();
      },
    );
    // Pending, once the scripts have taken over.
    await page.goto(url);
    await takenOver(page);
    const asked = page.waitForRequest((request) => asksFor(request, first));
    await linkTo(page, first).click();
    const abandoned = await asked;
    await expect(pending(page)).toBeAttached();
    await watchFor(page, 'se nepodařilo načíst');
    await linkTo(page, second).click();
    await expect(linkTo(page, second)).toHaveAttribute('aria-current', 'true');
    // The answer of the choice the visitor left comes while the latest is still unanswered, and changes nothing.
    overtaken.resolve(true);
    await expect.poll(() => ended.has(abandoned)).toBe(true);
    await expect(pending(page)).toBeAttached();
    latest.resolve(true);
    await expect(pending(page)).toHaveCount(0);
    await expect(linkTo(page, second)).toHaveAttribute('aria-current', 'true');
    await expect(current(page)).toHaveCount(1);
    await expect(unavailable).toHaveCount(0);
    // Not even for a moment before the latest answer replaced it.
    expect(await seen(page)).toBe(false);
    await page.unrouteAll({ behavior: 'wait' });

    // Unavailable: the server is asked for a Variant the Product does not list, and says it cannot tell.
    await page.route(
      (address) => isAsk(address),
      async (route) => {
        const address = new URL(route.request().url());
        address.searchParams.set('variant', UNKNOWN_VARIANT);
        await route.continue({ url: address.href });
      },
    );
    await chooseInPlace(page, url, first);
    await expect(unavailable).toBeVisible();
    await expect(page.getByText('nelze zobrazit')).toHaveCount(0);
    await page.unrouteAll({ behavior: 'wait' });

    // Disabled: a Variant with no unit, chosen in place, asks nothing and says it cannot be shown.
    const raced = productUrl('dep-paths', 'RACED', 'en');
    const [one = '', other = ''] = await openedVariants(page, raced);
    const notShown = page.getByText('The price and availability of this variant cannot be shown.');
    await page.goto(`${raced}${one}`);
    const unitless = (await notShown.count()) > 0 ? one : other;
    const asks: string[] = [];
    page.on('request', (request) => {
      if (asksFor(request, unitless)) {
        asks.push(request.url());
      }
    });
    await chooseInPlace(page, raced, unitless);
    await expect(notShown).toBeVisible();
    await expect(page.getByText('could not be loaded')).toHaveCount(0);
    await expect(pending(page)).toHaveCount(0);
    expect(asks).toEqual([]);
  });
});

test('DS-1689 a valid choice applies in place: no reload, no scroll reset, no focus loss', async ({ page }) => {
  const url = productUrl('dep-multi');
  const [first = '', second = ''] = await openedVariants(page, url);
  await page.setViewportSize({ height: 200, width: 800 });
  await chooseInPlace(page, url, first);
  await linkTo(page, second).focus();
  await page.evaluate(() => globalThis.scrollTo(0, 120));
  const scrolled = await page.evaluate(() => globalThis.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  const asked = page.waitForResponse((response) => isAsk(new URL(response.url())));
  await page.keyboard.press('Enter');
  const answer = await asked;
  expect(answer.request().resourceType()).toBe('fetch');
  await expect(linkTo(page, second)).toHaveAttribute('aria-current', 'true');
  await expect(current(page)).toHaveCount(1);
  expect(await page.evaluate(() => document.body.dataset['marker'])).toBe('kept');
  expect(await page.evaluate(() => globalThis.scrollY)).toBe(scrolled);
  await expect(linkTo(page, second)).toBeFocused();
  // An invalid choice has no fallback: the address that names it is refused, with nothing chosen.
  const refused = await page.goto(`${url}?variant=${UNKNOWN_VARIANT}`);
  expect(refused?.status()).toBe(404);
  await expect(current(page)).toHaveCount(0);
});

test('QD2 two deployments of the one foundation each serve their own visitor, and neither sends the browser a secret', async ({
  context,
  page,
}) => {
  const surfaces: { name: string; text: string }[] = [];
  const origins: string[] = [];
  const responses = collectResponses(page);
  page.on('request', (request) => {
    const { origin, pathname, search } = new URL(request.url());
    origins.push(origin);
    surfaces.push({ name: `request ${pathname}`, text: `${pathname}${search}\n${JSON.stringify(request.headers())}` });
  });
  /** One visitor's visit of one deployment: it asks nothing of any other origin. */
  const visit = async (url: string, choose: string) => {
    origins.length = 0;
    const [first = ''] = await openedVariants(page, url);
    await expect(page.getByText(choose)).toBeVisible();
    // The bodies of a document are read before it is left: the browser keeps none of a page it has gone from.
    await responses();
    await chooseInPlace(page, url, first);
    surfaces.push({ name: `document ${url}`, text: await page.content() });
    await responses();
    expect([...new Set(origins)]).toEqual([new URL(url).origin]);
  };
  const multi = productUrl('dep-multi');
  const paths = productUrl('dep-paths', 'SHOWN', 'en');
  await visit(multi, 'Vyberte variantu');
  await visit(paths, 'Choose a variant');
  const { answeredAsks, surfaces: answered } = await responses();
  // The answer of each deployment about the chosen Variant is among what is scanned.
  expect(answeredAsks).toEqual([new URL(multi).origin, new URL(paths).origin].toSorted());
  surfaces.push(...answered, { name: 'cookies', text: JSON.stringify(await context.cookies()) });
  expect(scanForLeaks(surfaces, input.canaries)).toEqual([]);
});
