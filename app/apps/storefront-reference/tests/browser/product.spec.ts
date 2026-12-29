import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { devices, expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { PageView } from '@app/storefront-foundation/render/view';
import { Option } from 'effect';
import { build } from 'esbuild';

import { askedQuantityOf, purchaseResponseOf } from '../../src/bff/purchase-response.ts';
import { labelsOf } from '../../src/storefront/labels.ts';
import { PURCHASE_MEDIA_TYPE } from '../../src/storefront/purchase-media-type.ts';
import { OPTIONS_PATH, optionsPageFor } from './harness-options.ts';
import { emptyView, pageFor, purchaseOf } from './harness-world.ts';
import { fileURLToPath } from 'node:url';

/*
 * The Product page in a real browser, against a substituted world. The page is the real one: the application's own
 * components, rendered by `react-dom/server` into the first HTML and hydrated by the real client island, with the real
 * ui-kit styles. What is substituted is everything behind it: there is no Modern.js server, no gate, no address store and no
 * owner. The browser's requests are answered here, a purchase ask the way the application does (`purchaseResponseOf`), and the
 * answer of Variant 1 is held until the test lets it go, so a test can overtake a slow answer with a quick one. It proves what
 * the browser does with the page and with the server's answers, and nothing of the gate, the owners or the framework
 * (docs/evidence/1562/1574.md).
 */
const ORIGIN = 'http://storefront.harness.test';
const SLOW = 'variant-1';
const BROKEN = 'variant-3';
const require = createRequire(import.meta.url);

/*
 * Playwright compiles every file it loads with its own JSX runtime, which the real components cannot run on. So the
 * server side of the page, the first HTML, is bundled apart by esbuild and loaded from there.
 */
const documentRenderer = async (): Promise<(view: PageView) => string> => {
  const bundle = await build({
    alias: { '@modern-js/runtime/head': fileURLToPath(new URL('harness-server-head.tsx', import.meta.url)) },
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    bundle: true,
    entryPoints: [fileURLToPath(new URL('harness-render.tsx', import.meta.url))],
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'error',
    platform: 'node',
    write: false,
  });
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'storefront-harness-')), 'render.mjs');
  await writeFile(file, bundle.outputFiles[0]?.text ?? '');
  const loaded: { documentOf: (view: PageView) => string } = await import(file);
  return loaded.documentOf;
};

const assets = async () => {
  const client = await build({
    bundle: true,
    entryPoints: [fileURLToPath(new URL('harness-client.tsx', import.meta.url))],
    format: 'iife',
    jsx: 'automatic',
    logLevel: 'error',
    platform: 'browser',
    write: false,
  });
  return new Map([
    ['/client.js', { body: client.outputFiles[0]?.text ?? '', type: 'text/javascript' }],
    ['/styles.css', { body: await readFile(require.resolve('@techsio/ui-kit/styles.css'), 'utf-8'), type: 'text/css' }],
    ['/theme.css', { body: await readFile(require.resolve('@techsio/ui-kit/theme.css'), 'utf-8'), type: 'text/css' }],
  ]);
};

interface Harness {
  /** The asks the server has answered, or failed to answer, in the order it did. */
  readonly answered: string[];
  /** The Variants the browser asked a purchase answer of, in order. */
  readonly asked: string[];
  /** Lets the held answer of the slow Variant go. */
  readonly releaseSlowAnswer: () => void;
}

const serve = async (page: Page): Promise<Harness> => {
  const files = await assets();
  const documentOf = await documentRenderer();
  const slow = Promise.withResolvers<true>();
  const answered: string[] = [];
  const asked: string[] = [];
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const file = files.get(url.pathname);
    const variantId = url.searchParams.get('variant');
    if (file !== undefined) {
      await route.fulfill({ body: file.body, contentType: file.type });
    } else if ((route.request().headers()['accept'] ?? '').startsWith(PURCHASE_MEDIA_TYPE)) {
      asked.push(variantId ?? '');
      if (variantId === SLOW) {
        await slow.promise;
      }
      const quantity = askedQuantityOf(new Headers(route.request().headers()));
      const answer = purchaseResponseOf(
        variantId === null || variantId === BROKEN ? Option.none() : Option.some(pageFor(variantId, quantity)),
      );
      await route
        .fulfill({ body: await answer.text(), headers: Object.fromEntries(answer.headers), status: answer.status })
        .catch(() => null);
      answered.push(variantId ?? '');
    } else if (url.pathname === OPTIONS_PATH) {
      await route.fulfill({ body: documentOf(optionsPageFor(variantId)), contentType: 'text/html; charset=utf-8' });
    } else {
      const view = url.pathname === '/empty' ? emptyView() : pageFor(variantId);
      await route.fulfill({ body: documentOf(view), contentType: 'text/html; charset=utf-8' });
    }
  });
  return { answered, asked, releaseSlowAnswer: () => slow.resolve(true) };
};

const view = pageFor('variant-2');
const labels = labelsOf(view.language).product;
const variant = (page: Page, id: string) => page.locator(`main section nav a[href="?variant=${id}"]`);
const option = (page: Page, axis: number, index: number) =>
  page.locator('main section nav fieldset').nth(axis).getByRole('link').nth(index);
const live = (page: Page) => page.locator('main section [aria-live="polite"]');
const expectStatus = async (page: Page, expected: 'choose' | 'noVariants' | 'cannotBeAsked' | 'unavailable') => {
  const status =
    expected === 'unavailable' ? live(page).getByRole('alert') : live(page).locator('[data-status="default"]');
  await expect(status).toBeVisible();
  await expect(live(page).locator('[data-state]')).toHaveCount(0);
  await expect(status.locator('span:not([aria-hidden]):not(:empty)')).toBeVisible();
  const choices = page.locator('main section nav');
  await expect(choices).toHaveCount(expected === 'noVariants' ? 0 : 1);
  if (expected === 'choose') {
    await expect(status).toContainText(labels.choose);
  }
  if (expected === 'cannotBeAsked') {
    await expect(variant(page, 'variant-4')).toHaveAttribute('aria-current', 'true');
  }
  if (expected !== 'unavailable') {
    await expect(page.locator('fieldset output')).toHaveCount(0);
  }
};
const expectPrice = async (page: Page, variantId: string, quantity = 1) => {
  const facts = purchaseOf(variantId, String(quantity));
  if (facts?.price.kind !== 'PRICED') {
    throw new Error('Expected priced fixture');
  }
  const price = live(page).locator('[data-state="known"]');
  await expect(price).toBeVisible();
  await expect(live(page).locator('[data-status=available]')).toBeVisible();
  await expect
    .poll(() =>
      price.evaluate((node) => {
        const amounts = node.firstElementChild?.textContent?.match(/\d+(?:,\d+)?/gu) ?? [];
        const units = node.lastElementChild?.lastElementChild?.textContent ?? '';
        return {
          amounts: amounts.map((value) => Number(value.replace(',', '.'))),
          quantity: Number(/\d+/u.exec(units)?.[0]),
          unit: units.trim().split(/\s+/u).at(-1),
        };
      }),
    )
    .toEqual({ amounts: [Number(facts.price.amount)], quantity, unit: 'ks' });
};

test('the first HTML holds the whole page: the heading, the chosen Variant with its facts, and every paragraph', async ({
  page,
}) => {
  await serve(page);
  await page.goto(`${ORIGIN}/?variant=variant-2`);
  await expect(page.getByRole('heading', { level: 1, name: view.heading })).toBeVisible();
  await expect(variant(page, 'variant-2')).toHaveAttribute('aria-current', 'true');
  await expect(variant(page, 'variant-1')).not.toHaveAttribute('aria-current', 'true');
  await expectPrice(page, 'variant-2');
  const paragraphs = page.getByRole('article').locator('p');
  await expect(paragraphs).toHaveCount(40);
  expect(
    await paragraphs.evaluateAll((nodes) => nodes.map((node) => Number(/\d+/u.exec(node.textContent)?.[0]))),
  ).toEqual(Array.from({ length: 40 }, (_, index) => index));
});

test('a hydrated page states each thing of its head once, the server copy dropped for its own', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  await serve(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${ORIGIN}/?variant=variant-2`);
  // The island has hydrated once an ask it makes itself is answered in place.
  await variant(page, BROKEN).click();
  await expectStatus(page, 'unavailable');
  await expect(page.locator('title')).toHaveCount(1);
  await expect(page).toHaveTitle(view.head.title);
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(1);
  await expect(page.locator('meta[name="description"]')).toHaveCount(1);
  await expect(page.locator('meta[name="robots"]')).toHaveCount(1);
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(1);
  const stated = [
    ...['cs-CZ', 'en-GB', 'x-default'].map((hreflang) => `link[rel="alternate"][hreflang="${hreflang}"]`),
    ...['og:title', 'og:type', 'og:locale', 'og:url'].map((property) => `meta[property="${property}"]`),
  ];
  await Promise.all(stated.map((selector) => expect(page.locator(selector)).toHaveCount(1)));
  // The browser took over the server's page as it was, without rendering it anew.
  expect(errors).toEqual([]);
});

test('a page with no Variant named says so and shows no price', async ({ page }) => {
  await serve(page);
  await page.goto(`${ORIGIN}/`);
  await expectStatus(page, 'choose');
  await expect(page.locator('[aria-current="true"]')).toHaveCount(0);
});

test('a Product with no Variants says it has none and offers no choice', async ({ page }) => {
  await serve(page);
  await page.goto(`${ORIGIN}/empty`);
  await expectStatus(page, 'noVariants');
  await expect(page.getByRole('navigation', { name: labels.variants })).toHaveCount(0);
});

test('with no script, a Variant is chosen by following its link, to the same page with the Variant named', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'no-javascript', 'the no-JavaScript project only');
  await serve(page);
  await page.goto(`${ORIGIN}/`);
  await variant(page, 'variant-2').click();
  await expect(variant(page, 'variant-2')).toHaveAttribute('aria-current', 'true');
  await expectPrice(page, 'variant-2');
});

test('choosing a Variant shows its facts in place: no reload, no jump, no loss of focus', async ({ page }, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  const { releaseSlowAnswer } = await serve(page);
  await page.goto(`${ORIGIN}/?variant=variant-2`);
  await page.evaluate(() => {
    document.body.dataset['marker'] = 'kept';
  });
  const link = variant(page, 'variant-1');
  await link.focus();
  await page.evaluate(() => globalThis.scrollTo(0, 300));
  const scrolled = await page.evaluate(() => globalThis.scrollY);
  releaseSlowAnswer();
  await page.keyboard.press('Enter');
  await expectPrice(page, 'variant-1');
  await expect(link).toHaveAttribute('aria-current', 'true');
  expect(await page.evaluate(() => document.body.dataset['marker'])).toBe('kept');
  expect(await page.evaluate(() => globalThis.scrollY)).toBe(scrolled);
  await expect(link).toBeFocused();
});

test('a slow answer for a Variant the visitor already left never replaces the one they chose', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  const { answered, asked, releaseSlowAnswer } = await serve(page);
  await page.goto(`${ORIGIN}/`);
  await variant(page, 'variant-1').click();
  await expect(page.locator('[data-state="pending"], [data-status="pending"]').first()).toBeAttached();
  await variant(page, 'variant-2').click();
  await expectPrice(page, 'variant-2');
  releaseSlowAnswer();
  await expect.poll(() => answered).toContain(SLOW);
  expect(asked).toEqual([SLOW, 'variant-2']);
  await expectPrice(page, 'variant-2');
  await expect(live(page).locator('[data-state=known]')).toHaveCount(1);
  await expect(variant(page, 'variant-2')).toHaveAttribute('aria-current', 'true');
});

test('a failed ask says so in its own words and keeps the choice', async ({ page }, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  await serve(page);
  await page.goto(`${ORIGIN}/`);
  await variant(page, BROKEN).click();
  await expectStatus(page, 'unavailable');
  await expect(variant(page, 'variant-3')).toHaveAttribute('aria-current', 'true');
});

test('a Variant with no unit asks nothing and says it cannot be shown', async ({ page }, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  const { asked } = await serve(page);
  await page.goto(`${ORIGIN}/`);
  await variant(page, 'variant-4').click();
  await expectStatus(page, 'cannotBeAsked');
  expect(asked).toEqual([]);
});

test('a quantity the visitor steps to is priced by the server, in place and without a quantity in the address', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  await serve(page);
  await page.goto(`${ORIGIN}/?variant=variant-2`);
  const more = page.getByRole('button', { name: labels.quantity.more });
  await expect(page.getByRole('button', { name: labels.quantity.fewer })).toBeDisabled();
  await more.click();
  await more.click();
  await expectPrice(page, 'variant-2', 3);
  await expect(page.locator('fieldset output')).toBeVisible();
  expect(page.url()).toBe(`${ORIGIN}/?variant=variant-2`);
});

test('choosing the Variant whose answer is awaited again keeps the ask', async ({ page }, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  const { releaseSlowAnswer } = await serve(page);
  await page.goto(`${ORIGIN}/`);
  await variant(page, 'variant-1').click();
  await variant(page, 'variant-1').click();
  releaseSlowAnswer();
  await expectPrice(page, 'variant-1');
});

test('with no script, no quantity is offered, since no address carries one', async ({ page }, info) => {
  test.skip(info.project.name !== 'no-javascript', 'the no-JavaScript project only');
  await serve(page);
  await page.goto(`${ORIGIN}/?variant=variant-2`);
  await expect(page.getByRole('button', { name: labels.quantity.more })).toHaveCount(0);
});

test('options are chosen one at a time in place, and a value no listed Variant has beside the chosen ones cannot be chosen', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  const { releaseSlowAnswer } = await serve(page);
  await page.goto(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
  await expect(option(page, 0, 0)).toHaveAttribute('aria-current', 'true');
  await expect(option(page, 1, 1)).toHaveAttribute('aria-current', 'true');
  await expectPrice(page, 'variant-2');
  await page.evaluate(() => {
    document.body.dataset['marker'] = 'kept';
  });
  // Blue comes only in 20 cm, so choosing it chooses Variant 3, whose ask fails, in place and keeping the focus.
  const blue = option(page, 0, 1);
  await blue.focus();
  await page.keyboard.press('Enter');
  await expectStatus(page, 'unavailable');
  await expect(blue).toHaveAttribute('aria-current', 'true');
  await expect(blue).toBeFocused();
  await expect(option(page, 1, 0)).toHaveAttribute('aria-disabled', 'true');
  expect(page.url()).toBe(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
  expect(await page.evaluate(() => document.body.dataset['marker'])).toBe('kept');
  // Picking the chosen colour again opens the choice: nothing is priced, and 10 cm can be chosen again.
  await blue.click();
  await expect(blue).not.toHaveAttribute('aria-current', 'true');
  await expectStatus(page, 'choose');
  await option(page, 1, 0).click();
  await expect(option(page, 0, 1)).toHaveAttribute('aria-disabled', 'true');
  releaseSlowAnswer();
  await option(page, 0, 0).click();
  await expectPrice(page, 'variant-1');
});

test('on a phone-sized touch screen an option applies in place without an Apply button, reload, jump or loss of focus', async ({
  browser,
}, info) => {
  test.skip(info.project.name !== 'javascript', 'needs JavaScript');
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  try {
    const page = await context.newPage();
    const { releaseSlowAnswer } = await serve(page);
    await page.goto(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
    // The script has taken the page over once the quantity stepper it alone renders is there.
    await expect(page.getByRole('button', { name: labels.quantity.more })).toBeVisible();
    await page.evaluate(() => {
      document.body.dataset['marker'] = 'kept';
    });
    releaseSlowAnswer();
    const small = option(page, 1, 0);
    await small.focus();
    // Keep the tapped option in view while scrolled away from the top, so the tap itself does not scroll the page.
    const scrolled = await small.evaluate((element) => {
      const top = element.getBoundingClientRect().top + globalThis.scrollY;
      globalThis.scrollTo(0, Math.max(0, Math.floor(top / 2)));
      return globalThis.scrollY;
    });
    expect(scrolled).toBeGreaterThan(0);
    await small.tap();
    await expectPrice(page, 'variant-1');
    await expect(small).toHaveAttribute('aria-current', 'true');
    expect(await page.evaluate(() => document.body.dataset['marker'])).toBe('kept');
    expect(await page.evaluate(() => globalThis.scrollY)).toBe(scrolled);
    await expect(small).toBeFocused();
    await expect(page.getByRole('navigation', { name: labels.variants }).getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('button')).toHaveCount(2);
  } finally {
    await context.close();
  }
});

test('with no script, an option is chosen by following its link to the listed Variant that has it', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'no-javascript', 'the no-JavaScript project only');
  await serve(page);
  await page.goto(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
  await option(page, 1, 0).click();
  await expect(option(page, 1, 0)).toHaveAttribute('aria-current', 'true');
  await expect(option(page, 0, 0)).toHaveAttribute('aria-current', 'true');
  await expectPrice(page, 'variant-1');
  // The chosen value's link names no Variant: the choice is open again.
  await option(page, 1, 0).click();
  await expect(page.locator('[aria-current="true"]')).toHaveCount(0);
  await expectStatus(page, 'choose');
});
