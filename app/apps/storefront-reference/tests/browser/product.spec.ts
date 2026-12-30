import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { expect } from 'e2e';
import type { PageView } from '@app/storefront-foundation/render/view';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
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
declare global {
  interface Window {
    __pageErrors?: string[];
  }
}

const ORIGIN = 'http://storefront.harness.test';
const SLOW = 'variant-1';
const BROKEN = 'variant-3';
const require = createRequire(import.meta.url);

/* The server side of the page, the first HTML, is bundled by esbuild as the client is, with the framework's head replaced. */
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

const serve = async (page: ShopPage): Promise<Harness> => {
  const files = await assets();
  const documentOf = await documentRenderer();
  const slow = Promise.withResolvers<true>();
  const answered: string[] = [];
  const asked: string[] = [];
  await page.browser.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request.url);
    const file = files.get(url.pathname);
    const variantId = url.searchParams.get('variant');
    if (file !== undefined) {
      await route.fulfill({ body: file.body, contentType: file.type });
    } else if ((route.request.headers['accept'] ?? '').startsWith(PURCHASE_MEDIA_TYPE)) {
      asked.push(variantId ?? '');
      if (variantId === SLOW) {
        await slow.promise;
      }
      const quantity = askedQuantityOf(new Headers(route.request.headers));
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
const variant = (page: ShopPage, id: string) => page.browser.locator(`main section nav a[href="?variant=${id}"]`);
const option = (page: ShopPage, axis: number, index: number) =>
  page.browser.locator('main section nav fieldset').nth(axis).getByRole('link').nth(index);
const LIVE = 'main section [aria-live="polite"]';
const live = (page: ShopPage, within: string) => page.browser.locator(`${LIVE} ${within}`);
const expectStatus = async (page: ShopPage, expected: 'choose' | 'noVariants' | 'cannotBeAsked' | 'unavailable') => {
  const status = expected === 'unavailable' ? '[role="alert"]' : '[data-status="default"]';
  await expect(live(page, status)).toBeVisible();
  await expect(live(page, '[data-state]')).toHaveCount(0);
  await expect(live(page, `${status} span:not([aria-hidden]):not(:empty)`)).toBeVisible();
  const choices = page.browser.locator('main section nav');
  await expect(choices).toHaveCount(expected === 'noVariants' ? 0 : 1);
  if (expected === 'choose') {
    await expect(live(page, status)).toContainText(labels.choose);
  }
  if (expected === 'cannotBeAsked') {
    await expect(variant(page, 'variant-4')).toHaveAttribute('aria-current', 'true');
  }
  if (expected !== 'unavailable') {
    await expect(page.browser.locator('fieldset output')).toHaveCount(0);
  }
};
const expectPrice = async (page: ShopPage, variantId: string, quantity = 1) => {
  const facts = purchaseOf(variantId, String(quantity));
  if (facts?.price.kind !== 'PRICED') {
    throw new Error('Expected priced fixture');
  }
  const known = '[data-state="known"]';
  await expect(live(page, known)).toBeVisible();
  await expect(live(page, '[data-status=available]')).toBeVisible();
  await expect
    .poll(() =>
      page.browser.evaluate((selector) => {
        const node = document.querySelector(selector);
        const amounts = node?.firstElementChild?.textContent?.match(/\d+(?:,\d+)?/gu) ?? [];
        const units = node?.lastElementChild?.lastElementChild?.textContent ?? '';
        return {
          amounts: amounts.map((value) => Number(value.replace(',', '.'))),
          quantity: Number(/\d+/u.exec(units)?.[0]),
          unit: units.trim().split(/\s+/u).at(-1) ?? '',
        };
      }, `${LIVE} ${known}`),
    )
    .toEqual({ amounts: [Number(facts.price.amount)], quantity, unit: 'ks' });
};

test(
  'the first HTML holds the whole page: the heading, the chosen Variant with its facts, and every paragraph',
  { tags: ['scripts-off'] },
  async ({ page }) => {
    await serve(page);
    await page.browser.goto(`${ORIGIN}/?variant=variant-2`);
    await expect(page.screen.getByRole('heading', { level: 1, name: view.heading })).toBeVisible();
    await expect(variant(page, 'variant-2')).toHaveAttribute('aria-current', 'true');
    await expect(variant(page, 'variant-1')).not.toHaveAttribute('aria-current', 'true');
    await expectPrice(page, 'variant-2');
    const paragraphs = page.browser.locator('article p');
    await expect(paragraphs).toHaveCount(40);
    const texts = await paragraphs.allTextContents();
    expect(texts.map((text) => Number(/\d+/u.exec(text)?.[0]))).toEqual(
      Array.from({ length: 40 }, (_, index) => index),
    );
  },
);

test('a hydrated page states each thing of its head once, the server copy dropped for its own', async ({ page }) => {
  await serve(page);
  await page.browser.addInitScript(() => {
    window.__pageErrors = [];
    window.addEventListener('error', (event) => {
      window.__pageErrors?.push(event.message);
    });
  });
  await page.browser.goto(`${ORIGIN}/?variant=variant-2`);
  // The island has hydrated once an ask it makes itself is answered in place.
  await variant(page, BROKEN).click();
  await expectStatus(page, 'unavailable');
  await expect(page.browser.locator('title')).toHaveCount(1);
  await expect(page.browser).toHaveTitle(view.head.title);
  await expect(page.browser.locator('link[rel="canonical"]')).toHaveCount(1);
  await expect(page.browser.locator('meta[name="description"]')).toHaveCount(1);
  await expect(page.browser.locator('meta[name="robots"]')).toHaveCount(1);
  await expect(page.browser.locator('script[type="application/ld+json"]')).toHaveCount(1);
  const stated = [
    ...['cs-CZ', 'en-GB', 'x-default'].map((hreflang) => `link[rel="alternate"][hreflang="${hreflang}"]`),
    ...['og:title', 'og:type', 'og:locale', 'og:url'].map((property) => `meta[property="${property}"]`),
  ];
  await Promise.all(stated.map((selector) => expect(page.browser.locator(selector)).toHaveCount(1)));
  // The browser took over the server's page as it was, without rendering it anew.
  expect(await page.browser.evaluate(() => window.__pageErrors ?? ['the page error record is missing'])).toEqual([]);
});

test('a page with no Variant named says so and shows no price', { tags: ['scripts-off'] }, async ({ page }) => {
  await serve(page);
  await page.browser.goto(`${ORIGIN}/`);
  await expectStatus(page, 'choose');
  await expect(page.browser.locator('[aria-current="true"]')).toHaveCount(0);
});

test(
  'a Product with no Variants says it has none and offers no choice',
  { tags: ['scripts-off'] },
  async ({ page }) => {
    await serve(page);
    await page.browser.goto(`${ORIGIN}/empty`);
    await expectStatus(page, 'noVariants');
    await expect(page.screen.getByRole('navigation', { exact: false, name: labels.variants })).toHaveCount(0);
  },
);

test(
  'with no script, a Variant is chosen by following its link, to the same page with the Variant named',
  { tags: ['scripts-off-only'] },
  async ({ page }) => {
    await serve(page);
    await page.browser.goto(`${ORIGIN}/`);
    await variant(page, 'variant-2').click();
    await expect(variant(page, 'variant-2')).toHaveAttribute('aria-current', 'true');
    await expectPrice(page, 'variant-2');
  },
);

test('choosing a Variant shows its facts in place: no reload, no jump, no loss of focus', async ({ page }) => {
  const { releaseSlowAnswer } = await serve(page);
  await page.browser.goto(`${ORIGIN}/?variant=variant-2`);
  await page.browser.evaluate(() => {
    document.body.dataset['marker'] = 'kept';
    return null;
  });
  const link = variant(page, 'variant-1');
  await link.focus();
  await page.browser.evaluate(() => {
    globalThis.scrollTo(0, 300);
    return null;
  });
  const scrolled = await page.browser.evaluate(() => globalThis.scrollY);
  releaseSlowAnswer();
  await page.browser.keyboard.press('Enter');
  await expectPrice(page, 'variant-1');
  await expect(link).toHaveAttribute('aria-current', 'true');
  expect(await page.browser.evaluate(() => document.body.dataset['marker'] ?? null)).toBe('kept');
  expect(await page.browser.evaluate(() => globalThis.scrollY)).toBe(scrolled);
  await expect(link).toBeFocused();
});

test('a slow answer for a Variant the visitor already left never replaces the one they chose', async ({ page }) => {
  const { answered, asked, releaseSlowAnswer } = await serve(page);
  await page.browser.goto(`${ORIGIN}/`);
  await variant(page, 'variant-1').click();
  await expect(page.browser.locator('[data-state="pending"], [data-status="pending"]').first()).toBeAttached();
  await variant(page, 'variant-2').click();
  await expectPrice(page, 'variant-2');
  releaseSlowAnswer();
  await expect.poll(() => answered).toContain(SLOW);
  expect(asked).toEqual([SLOW, 'variant-2']);
  await expectPrice(page, 'variant-2');
  await expect(live(page, '[data-state=known]')).toHaveCount(1);
  await expect(variant(page, 'variant-2')).toHaveAttribute('aria-current', 'true');
});

test('a failed ask says so in its own words and keeps the choice', async ({ page }) => {
  await serve(page);
  await page.browser.goto(`${ORIGIN}/`);
  await variant(page, BROKEN).click();
  await expectStatus(page, 'unavailable');
  await expect(variant(page, 'variant-3')).toHaveAttribute('aria-current', 'true');
});

test('a Variant with no unit asks nothing and says it cannot be shown', async ({ page }) => {
  const { asked } = await serve(page);
  await page.browser.goto(`${ORIGIN}/`);
  await variant(page, 'variant-4').click();
  await expectStatus(page, 'cannotBeAsked');
  expect(asked).toEqual([]);
});

test('a quantity the visitor steps to is priced by the server, in place and without a quantity in the address', async ({
  page,
}) => {
  await serve(page);
  await page.browser.goto(`${ORIGIN}/?variant=variant-2`);
  const more = page.screen.getByRole('button', { name: labels.quantity.more });
  await expect(page.screen.getByRole('button', { name: labels.quantity.fewer })).toBeDisabled();
  await more.click();
  await more.click();
  await expectPrice(page, 'variant-2', 3);
  await expect(page.browser.locator('fieldset output')).toBeVisible();
  expect(await page.browser.url()).toBe(`${ORIGIN}/?variant=variant-2`);
});

test('choosing the Variant whose answer is awaited again keeps the ask', async ({ page }) => {
  const { releaseSlowAnswer } = await serve(page);
  await page.browser.goto(`${ORIGIN}/`);
  await variant(page, 'variant-1').click();
  await variant(page, 'variant-1').click();
  releaseSlowAnswer();
  await expectPrice(page, 'variant-1');
});

test(
  'with no script, no quantity is offered, since no address carries one',
  { tags: ['scripts-off-only'] },
  async ({ page }) => {
    await serve(page);
    await page.browser.goto(`${ORIGIN}/?variant=variant-2`);
    await expect(page.screen.getByRole('button', { exact: false, name: labels.quantity.more })).toHaveCount(0);
  },
);

test('options are chosen one at a time in place, and a value no listed Variant has beside the chosen ones cannot be chosen', async ({
  page,
}) => {
  const { releaseSlowAnswer } = await serve(page);
  await page.browser.goto(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
  await expect(option(page, 0, 0)).toHaveAttribute('aria-current', 'true');
  await expect(option(page, 1, 1)).toHaveAttribute('aria-current', 'true');
  await expectPrice(page, 'variant-2');
  await page.browser.evaluate(() => {
    document.body.dataset['marker'] = 'kept';
    return null;
  });
  // Blue comes only in 20 cm, so choosing it chooses Variant 3, whose ask fails, in place and keeping the focus.
  const blue = option(page, 0, 1);
  await blue.focus();
  await page.browser.keyboard.press('Enter');
  await expectStatus(page, 'unavailable');
  await expect(blue).toHaveAttribute('aria-current', 'true');
  await expect(blue).toBeFocused();
  await expect(option(page, 1, 0)).toHaveAttribute('aria-disabled', 'true');
  expect(await page.browser.url()).toBe(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
  expect(await page.browser.evaluate(() => document.body.dataset['marker'] ?? null)).toBe('kept');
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

test('on a phone-sized screen an option applies in place without an Apply button, reload, jump or loss of focus', async ({
  page,
}) => {
  await page.browser.setViewport({ height: 839, width: 412 });
  const { releaseSlowAnswer } = await serve(page);
  await page.browser.goto(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
  // The script has taken the page over once the quantity stepper it alone renders is there.
  await expect(page.screen.getByRole('button', { name: labels.quantity.more })).toBeVisible();
  await page.browser.evaluate(() => {
    document.body.dataset['marker'] = 'kept';
    return null;
  });
  releaseSlowAnswer();
  const small = option(page, 1, 0);
  await small.focus();
  // Keep the tapped option in view while scrolled away from the top, so the tap itself does not scroll the page.
  const scrolled = await page.browser.evaluate(() => {
    const top = (document.activeElement?.getBoundingClientRect().top ?? 0) + globalThis.scrollY;
    globalThis.scrollTo(0, Math.max(0, Math.floor(top / 2)));
    return globalThis.scrollY;
  });
  expect(scrolled).toBeGreaterThan(0);
  await small.tap();
  await expectPrice(page, 'variant-1');
  await expect(small).toHaveAttribute('aria-current', 'true');
  expect(await page.browser.evaluate(() => document.body.dataset['marker'] ?? null)).toBe('kept');
  expect(await page.browser.evaluate(() => globalThis.scrollY)).toBe(scrolled);
  await expect(small).toBeFocused();
  await expect(
    page.screen.getByRole('navigation', { exact: false, name: labels.variants }).getByRole('button'),
  ).toHaveCount(0);
  await expect(page.screen.getByRole('main').getByRole('button')).toHaveCount(2);
});

test(
  'with no script, an option is chosen by following its link to the listed Variant that has it',
  { tags: ['scripts-off-only'] },
  async ({ page }) => {
    await serve(page);
    await page.browser.goto(`${ORIGIN}${OPTIONS_PATH}?variant=variant-2`);
    await option(page, 1, 0).click();
    await expect(option(page, 1, 0)).toHaveAttribute('aria-current', 'true');
    await expect(option(page, 0, 0)).toHaveAttribute('aria-current', 'true');
    await expectPrice(page, 'variant-1');
    // The chosen value's link names no Variant: the choice is open again.
    await option(page, 1, 0).click();
    await expect(page.browser.locator('[aria-current="true"]')).toHaveCount(0);
    await expectStatus(page, 'choose');
  },
);
