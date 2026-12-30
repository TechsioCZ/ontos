import { expect } from 'e2e';

import { test } from '../support/shell-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import { scanForLeaks } from '../support/storefront-acceptance/scanners.ts';
import { input, productUrl } from '../support/storefront-composed/composed-input.ts';
import { VARIANT_LINK, askedVariant, opens, takenOver } from '../support/storefront-composed/product-page.ts';
import { answerOf, recordWire } from '../support/storefront-composed/wire.ts';

/*
 * The DS rows and QD2: what a browser shows of a Product's Variants over the running deployments. Every request reaches
 * the deployment's own server; a test only holds one back, or sends it on asking for a Variant the Product does not list,
 * and what comes back is what the server answered.
 */

const purchaseError = 'section > div[aria-live="polite"] [data-status="error"]';
const UNKNOWN_VARIANT = '00000000-0000-4000-8000-000000000000';
const current = ({ browser }: ShellPage) => browser.locator('a[href^="?variant="][aria-current="true"]');
const pending = ({ browser }: ShellPage) => browser.locator('[data-state="pending"], [data-status="pending"]').first();

/** The hrefs of the Variant links of a page, once it is served. */
const openedVariants = (page: ShellPage, url: string) =>
  test.step('Read the Variant links', async () => {
    await opens(page, url);
    return await page.browser.evaluate(
      (links) => [...document.querySelectorAll(links)].map((link) => link.getAttribute('href') ?? ''),
      VARIANT_LINK,
    );
  });

const linkTo = ({ browser }: ShellPage, href: string) => browser.locator(`a[href="${href}"]`);

/** The address of an ask, asking for a Variant the Product does not list instead. */
const askingUnknown = (url: string) => {
  const address = new URL(url);
  address.searchParams.set('variant', UNKNOWN_VARIANT);
  return address.href;
};

/** Keeps the Variant links the page's script asks about from now on, whatever becomes of the asks. */
const recordAsks = ({ browser }: ShellPage) =>
  test.step('Record the asks', async () => {
    const asks: string[] = [];
    await browser.route('**/*', async (route) => {
      const asked = askedVariant(route.request);
      if (asked !== undefined) {
        asks.push(asked);
      }
      await route.fallback();
    });
    return asks;
  });

/** Marks the document once it has ever shown a purchase error, so that what a later answer overwrote is still told. */
const watchFor = ({ browser }: ShellPage) =>
  browser.evaluate((shown) => {
    const look = () => {
      if (document.querySelector(shown) !== null) {
        document.body.dataset['seen'] = 'yes';
      }
    };
    new MutationObserver(look).observe(document.body, { attributes: true, childList: true, subtree: true });
    return null;
  }, purchaseError);

const seen = ({ browser }: ShellPage) => browser.evaluate(() => document.body.dataset['seen'] === 'yes');
const markerOf = ({ browser }: ShellPage) => browser.evaluate(() => document.body.dataset['marker'] ?? null);

/**
 * Opens a page and makes a choice in place, once the scripts have it: a click before that is a plain navigation, which is
 * not what the tests are about. The link is marked at once; the choice is done when nothing is pending.
 */
const chooseInPlace = (page: ShellPage, url: string, href: string) =>
  test.step(`Choose ${href} in place`, async () => {
    await page.browser.goto(url);
    await takenOver(page);
    await page.browser.evaluate(() => {
      document.body.dataset['marker'] = 'kept';
      return null;
    });
    await linkTo(page, href).click();
    await expect(linkTo(page, href)).toHaveAttribute('aria-current', 'true');
    await expect(pending(page)).toHaveCount(0);
    expect(await markerOf(page)).toBe('kept');
  });

/** The exact link of a Variant is served with that Variant, and no other, chosen. */
const showsExactly = (page: ShellPage, url: string, href: string) =>
  test.step(`${href} shows its Variant`, async () => {
    await opens(page, `${url}${href}`);
    await expect(current(page)).toHaveCount(1);
    await expect(linkTo(page, href)).toHaveAttribute('aria-current', 'true');
  });

test('DS-1646 an exact Variant link shows its Variant, the plain address chooses none, a foreign one is refused', async ({
  page,
}) => {
  const url = productUrl('dep-multi');
  const [first = '', second = ''] = await openedVariants(page, url);
  // What a navigation hint leads to is the Product address itself: nothing is chosen for the visitor there.
  await expect(current(page)).toHaveCount(0);
  await showsExactly(page, url, second);
  await showsExactly(page, url, first);
  await opens(page, `${url}?variant=${UNKNOWN_VARIANT}`, 404);
  await expect(current(page)).toHaveCount(0);
});

// The pending, overtaken and unavailable states are also the browser half of DS-1647; its empty state is server-rendered.
test.describe('DS-1647', () => {
  test('DS-1647-STATES discards stale answers and distinguishes pending, refused and unitless selections', async ({
    page,
  }) => {
    const url = productUrl('dep-multi');
    const [first = '', second = ''] = await openedVariants(page, url);
    await expect(current(page)).toHaveCount(0);
    const unavailable = page.browser.locator(purchaseError);
    const overtaken = Promise.withResolvers<true>();
    const latest = Promise.withResolvers<true>();
    const left = Promise.withResolvers<true>();
    await page.browser.route('**/*', async (route) => {
      const asked = askedVariant(route.request);
      if (asked === undefined) {
        await route.fallback();
        return;
      }
      if (asked === first) {
        await overtaken.promise;
        // Both Variants have the same facts, so a late answer of them would change nothing to be seen. The ask the
        // visitor left is answered with the server's own failure instead, which the page would say if it took it.
        // The page interrupted the ask it left: the request may be gone already.
        const { fulfilment } = await answerOf({ ...route.request, url: askingUnknown(route.request.url) });
        await route.fulfill(fulfilment).catch(() => null);
        left.resolve(true);
        return;
      }
      await latest.promise;
      await route.continue();
    });
    const asks = await recordAsks(page);
    // Pending, once the scripts have taken over.
    await page.browser.goto(url);
    await takenOver(page);
    await linkTo(page, first).click();
    await expect.poll(() => asks.filter((asked) => asked === first).length).toBe(1);
    await expect(pending(page)).toBeAttached();
    await watchFor(page);
    await linkTo(page, second).click();
    await expect(linkTo(page, second)).toHaveAttribute('aria-current', 'true');
    // The answer of the choice the visitor left comes while the latest is still unanswered, and changes nothing.
    overtaken.resolve(true);
    await left.promise;
    await expect(pending(page)).toBeAttached();
    latest.resolve(true);
    await expect(pending(page)).toHaveCount(0);
    await expect(linkTo(page, second)).toHaveAttribute('aria-current', 'true');
    await expect(current(page)).toHaveCount(1);
    await expect(unavailable).toHaveCount(0);
    // Not even for a moment before the latest answer replaced it.
    expect(await seen(page)).toBe(false);
    await page.browser.unrouteAll();

    // Unavailable: the server is asked for a Variant the Product does not list, and says it cannot tell.
    await page.browser.route('**/*', async (route) => {
      await (askedVariant(route.request) === undefined
        ? route.fallback()
        : route.continue({ url: askingUnknown(route.request.url) }));
    });
    await chooseInPlace(page, url, first);
    await expect(unavailable).toBeVisible();
    await expect(linkTo(page, first)).toHaveAttribute('aria-current', 'true');
    await page.browser.unrouteAll();

    // Disabled: a Variant with no unit, chosen in place, asks nothing and says it cannot be shown.
    const racedAsks = await recordAsks(page);
    const raced = productUrl('dep-paths', 'RACED', 'en');
    const [one = '', other = ''] = await openedVariants(page, raced);
    const quantity = page.browser.locator('section > fieldset:has(output)');
    await page.browser.goto(`${raced}${one}`);
    await takenOver(page);
    const unitless = (await quantity.count()) === 0 ? one : other;
    await chooseInPlace(page, raced, unitless);
    await expect(quantity).toHaveCount(0);
    await expect(unavailable).toHaveCount(0);
    await expect(pending(page)).toHaveCount(0);
    expect(racedAsks).not.toContain(unitless);
  });
});

test('DS-1689 a valid choice applies in place: no reload, no scroll reset, no focus loss', async ({ page }) => {
  const url = productUrl('dep-multi');
  const [first = '', second = ''] = await openedVariants(page, url);
  await page.browser.setViewport({ height: 200, width: 800 });
  await chooseInPlace(page, url, first);
  await linkTo(page, second).focus();
  const scrolled = await page.browser.evaluate(() => {
    scrollTo(0, 120);
    return scrollY;
  });
  expect(scrolled).toBeGreaterThan(0);
  const asked = page.browser.waitForRequest((request) => askedVariant(request) === second);
  await page.browser.keyboard.press('Enter');
  await asked;
  await expect(linkTo(page, second)).toHaveAttribute('aria-current', 'true');
  await expect(current(page)).toHaveCount(1);
  expect(await markerOf(page)).toBe('kept');
  expect(await page.browser.evaluate(() => scrollY)).toBe(scrolled);
  await expect(linkTo(page, second)).toBeFocused();
  // An invalid choice has no fallback: the address that names it is refused, with nothing chosen.
  await opens(page, `${url}?variant=${UNKNOWN_VARIANT}`, 404);
  await expect(current(page)).toHaveCount(0);
});

test('QD2 two deployments of the one foundation each serve their own visitor, and neither sends the browser a secret', async ({
  page,
}) => {
  const documents: { name: string; text: string }[] = [];
  const wire = await recordWire(page);
  /** One visitor's visit of one deployment: it asks nothing of any other origin. */
  const visit = async (url: string) => {
    wire.origins.clear();
    const [first = ''] = await openedVariants(page, url);
    await expect(current(page)).toHaveCount(0);
    await chooseInPlace(page, url, first);
    documents.push({
      name: `document ${url}`,
      text: await page.browser.evaluate(() => document.documentElement.outerHTML),
    });
    expect([...wire.origins]).toEqual([new URL(url).origin]);
  };
  const multi = productUrl('dep-multi');
  const paths = productUrl('dep-paths', 'SHOWN', 'en');
  await visit(multi);
  await visit(paths);
  // The answer of each deployment about the chosen Variant is among what is scanned.
  expect([...wire.answeredAsks].toSorted()).toEqual([new URL(multi).origin, new URL(paths).origin].toSorted());
  const cookies = { name: 'cookies', text: JSON.stringify(await page.browser.cookies()) };
  expect(scanForLeaks([...wire.surfaces, ...documents, cookies], input.canaries)).toEqual([]);
});
