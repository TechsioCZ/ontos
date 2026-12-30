import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { expect } from 'e2e';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
import { build } from 'esbuild';

/*
 * The Cart screen in a real browser (#1975): the component of the application, mounted by a test-only client that only this
 * spec serves. It adds no route and answers no Cart operation: none is published (ADR-0037). It proves what the browser does
 * with the screen's states and a keyboard. A screen reader is not run: what is checked of announcements is the live regions
 * in the DOM, not what a reader says.
 */
const ORIGIN = 'http://storefront.harness.test';
const require = createRequire(import.meta.url);

const client = await build({
  bundle: true,
  entryPoints: [fileURLToPath(new URL('cart-harness-client.tsx', import.meta.url))],
  format: 'iife',
  jsx: 'automatic',
  logLevel: 'error',
  platform: 'browser',
  write: false,
});
const files = new Map([
  ['/client.js', { body: client.outputFiles[0]?.text ?? '', type: 'text/javascript' }],
  ['/styles.css', { body: await readFile(require.resolve('@techsio/ui-kit/styles.css'), 'utf-8'), type: 'text/css' }],
  ['/theme.css', { body: await readFile(require.resolve('@techsio/ui-kit/theme.css'), 'utf-8'), type: 'text/css' }],
]);

const PAGE =
  '<!doctype html><html lang="cs"><head><meta charset="utf-8"/><title>cart</title><link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/></head><body><div id="root"></div><pre id="calls"></pre><script src="/client.js"></script></body></html>';

const mount = async (page: ShopPage, scenario: string, pending = false) => {
  await page.browser.route(`${ORIGIN}/**`, async (route) => {
    const file = files.get(new URL(route.request.url).pathname);
    await (file === undefined
      ? route.fulfill({ body: PAGE, contentType: 'text/html; charset=utf-8' })
      : route.fulfill({ body: file.body, contentType: file.type }));
  });
  await page.browser.goto(`${ORIGIN}/?scenario=${scenario}${pending ? '&pending=1' : ''}`);
  await expect(page.browser.locator('html')).toHaveAttribute('data-ready', 'true');
};

/** What the screen sent, as the client wrote it into the page. */
const sent = async (page: ShopPage): Promise<string> => (await page.browser.locator('#calls').textContent()) ?? '';

test('an empty Cart says so and offers no way on', async ({ page }) => {
  await mount(page, 'empty');
  await expect(page.screen.getByText('Košík je prázdný. Přidejte produkt.')).toBeVisible();
  await expect(page.screen.getByRole('button', { exact: false, name: 'Pokračovat' })).toHaveCount(0);
  await expect(page.screen.getByRole('spinbutton')).toHaveCount(0);
});

test('a rejected change keeps every line and says why once, on its own row', async ({ page }) => {
  await mount(page, 'rejected');
  await expect(page.screen.getByText('Kladivo').first()).toBeVisible();
  await expect(page.screen.getByText('Hřebíky').first()).toBeVisible();
  await expect(page.screen.getByRole('spinbutton')).toHaveCount(2);
  await expect(page.screen.getByText('Produkt není dostupný, proto nebyl přidán.')).toHaveCount(1);
});

test('an owner outage keeps the lines, Remove and Verify again, and is not an empty Cart', async ({ page }) => {
  await mount(page, 'outage');
  await expect(page.screen.getByText('Dostupnost se teď nepodařilo ověřit. Nic nebylo odebráno.')).toBeVisible();
  await expect(page.screen.getByText('Kladivo').first()).toBeVisible();
  await expect(page.screen.getByRole('button', { name: /Odebrat z košíku/u })).toHaveCount(2);
  await expect(page.screen.getByRole('button', { name: 'Ověřit znovu' })).toBeVisible();
  await expect(page.screen.getByText('Košík je prázdný. Přidejte produkt.', { exact: false })).toHaveCount(0);
});

test('a stale Cart keeps the lines, cannot continue, and Verify again works from the keyboard', async ({ page }) => {
  await mount(page, 'stale');
  await expect(
    page.screen.getByText('Tyto částky nemusí být aktuální. Před pokračováním košík znovu ověřte.'),
  ).toHaveCount(1);
  await expect(page.screen.getByRole('button', { name: 'Pokračovat' })).toBeDisabled();
  await page.screen.getByRole('button', { name: 'Ověřit znovu' }).focus();
  await page.browser.keyboard.press('Enter');
  expect(await sent(page)).toBe(JSON.stringify([['reverify', '7']]));
});

for (const scenario of ['outage', 'stale', 'rejected']) {
  test(`${scenario}: each message sits in exactly one live region and no live region sits in another`, async ({
    page,
  }) => {
    await mount(page, scenario);
    const live = await page.browser.evaluate(() => {
      const selector = '[role="alert"], [role="status"], [aria-live]';
      const regions = [...document.querySelectorAll(selector)];
      return {
        announced: regions.map((region) => (region.textContent ?? '').trim()).filter((text) => text !== ''),
        nested: regions.filter((region) => region.parentElement?.closest(selector) !== null).length,
      };
    });
    expect(live.announced.length, 'something is announced').toBeGreaterThan(0);
    expect(new Set(live.announced).size, 'a text is in two regions').toBe(live.announced.length);
    expect(live.nested, 'a live region inside a live region').toBe(0);
  });
}

test('the quantity is operated by the keyboard alone: typing sends nothing, Tab commits once', async ({ page }) => {
  await mount(page, 'filled');
  const field = page.screen.getByRole('spinbutton', { name: /Množství/u }).first();
  await field.focus();
  await expect(field).toBeFocused();
  await page.browser.keyboard.press('ControlOrMeta+a');
  await page.browser.keyboard.type('5');
  expect(await sent(page)).toBe('');
  await page.browser.keyboard.press('Tab');
  expect(await sent(page)).toBe(JSON.stringify([['change', 'line-1', '5', '7']]));
});

test('Remove is reachable by the keyboard and sends one intent for its own line', async ({ page }) => {
  await mount(page, 'filled');
  await page.screen
    .getByRole('button', { name: /Odebrat z košíku/u })
    .first()
    .focus();
  await page.browser.keyboard.press('Enter');
  expect(await sent(page)).toBe(JSON.stringify([['remove', 'line-1', '7']]));
});

test('a zero quantity sends nothing, says so on the field and restores the quantity', async ({ page }) => {
  await mount(page, 'filled');
  const field = page.screen.getByRole('spinbutton', { name: /Množství/u }).first();
  await field.focus();
  await page.browser.keyboard.press('ControlOrMeta+a');
  await page.browser.keyboard.type('0');
  await page.browser.keyboard.press('Tab');
  expect(await sent(page)).toBe('');
  await expect(page.screen.getByText(/větší než nula/u)).toBeVisible();
  await expect(field).toHaveValue('3');
});

test('while a write is pending every control that writes is disabled and the screen is busy', async ({ page }) => {
  await mount(page, 'outage', true);
  await expect(page.browser.locator('section[aria-busy="true"]')).toHaveCount(1);
  const enabled = await page.browser.locator('button:enabled, input:enabled').count();
  expect(enabled, 'controls still enabled while pending').toBe(0);
  expect(await sent(page)).toBe('');
});
