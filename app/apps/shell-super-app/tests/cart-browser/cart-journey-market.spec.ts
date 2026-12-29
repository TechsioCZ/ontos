import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Locator, Page, Response } from '@playwright/test';
import { Result, Schema } from 'effect';

import {
  CartBrowserInputJson,
  FactsJson,
  HOST,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import type { Facts } from '../support/storefront-acceptance/cart/browser-facts.ts';

/*
 * The Market choice journey of the Cart as a visitor sees it (E29 #1930, #1931, #1975; IC-01): a Guest at a Storefront whose
 * deployment states no Market meets the Market choice page, chooses with the keyboard, adds, chooses the other Market and
 * finds another Cart, returns to the first and finds it untouched, and, with the choice lost, presses Add. Like the other
 * specs it only watches and writes down what the pages said (`Facts`); the Effect side that started it judges them against
 * what D24 and the owners answered (`commerce-storefront-cart-browser-market.test.ts`).
 */

const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const MARKET_A = nodeProcess.env['ONTOS_MARKET_A'] ?? '';
const MARKET_B = nodeProcess.env['ONTOS_MARKET_B'] ?? '';
const ORIGIN = `http://${HOST}`;
const SETTLE = { timeout: 20_000 };
const ADD = 'Přidat do košíku';
const MARKET_COOKIE = 'ontos-market';

const plain = (text: string | null | undefined): string => (text ?? '').replaceAll(/\s+/gu, ' ').trim();

const steps: Record<string, string> = {};
const note = (key: string, value: string | number | boolean): void => {
  steps[key] = String(value);
};

const record = (id: string): void => {
  const facts: Facts = { steps };
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${id}.json`, Schema.encodeSync(FactsJson)(facts));
};

const isAddPost = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines') && response.request().method() === 'POST';

const textOf = async (locator: Locator): Promise<string> => {
  const text = await locator.textContent();
  return plain(text);
};

const attributeOf = async (locator: Locator, name: string): Promise<string> => {
  const value = await locator.getAttribute(name);
  return value ?? '';
};

const buttonNames = async (page: Page): Promise<string[]> => {
  const names = await page.getByRole('button').allTextContents();
  return names.map((name) => plain(name));
};

const pressTimes = async (page: Page, key: string, times: number): Promise<void> => {
  if (times > 0) {
    await page.keyboard.press(key);
    await pressTimes(page, key, times - 1);
  }
};

/** What the choice page offers a visitor, and that it asks before it shows anything of the address. */
const noteChoicePage = async (page: Page, prefix: string, status: number): Promise<void> => {
  note(`${prefix}.status`, status);
  note(`${prefix}.title`, await textOf(page.getByRole('heading', { level: 1 })));
  note(`${prefix}.group`, await page.getByRole('group', { name: 'Trh' }).count());
  const buttons = await buttonNames(page);
  note(`${prefix}.buttons`, buttons.join(' | '));
  note(`${prefix}.robots`, await attributeOf(page.locator('meta[name="robots"]'), 'content'));
  note(`${prefix}.lang`, await attributeOf(page.locator('html'), 'lang'));
  note(`${prefix}.script`, await page.locator('script').count());
  note(`${prefix}.addOffered`, await page.getByRole('button', { name: ADD }).count());
  // Nothing is chosen or focused before the visitor acts.
  note(`${prefix}.focused`, await page.evaluate(() => document.activeElement?.tagName ?? ''));
};

/** Moves focus with Tab alone to the button of the Market, in the order the page lists them, and presses Enter on it. */
const chooseWithKeyboard = async (page: Page, label: string, prefix: string): Promise<void> => {
  const names = await buttonNames(page);
  const position = names.indexOf(label) + 1;
  note(`${prefix}.tabOrder`, names.join(' > '));
  expect(position, `${label} is not among ${names.join(', ')}`).toBeGreaterThan(0);
  await pressTimes(page, 'Tab', position);
  const focused = await page.evaluate(() =>
    (document.activeElement?.textContent ?? '').replaceAll(/\s+/gu, ' ').trim(),
  );
  expect(focused).toBe(label);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: ADD }).waitFor(SETTLE);
};

const openProduct = async (page: Page): Promise<number> => {
  const response = await page.goto(`${ORIGIN}${input.purchasable.path}?variant=${input.purchasable.variant}`);
  return response?.status() ?? 0;
};

const ADD_OUTCOMES = [
  ['ADDED', WORDS.added],
  ['UNAVAILABLE', WORDS.unavailable],
  ['REJECTED', WORDS.rejected],
  ['REJECTED', WORDS.notPurchasable],
  ['UNCERTAIN', WORDS.uncertain],
] as const;

/** One press of Add: the answer the browser got and the words the region settled on. */
const pressAdd = async (page: Page, prefix: string): Promise<void> => {
  const posted = page.waitForResponse(isAddPost, SETTLE);
  await page.getByRole('button', { name: ADD }).click();
  const response = await posted;
  const region = page.getByRole('region', { name: ADD });
  await region
    .getByText(new RegExp(ADD_OUTCOMES.map(([, words]) => words.slice(0, 20)).join('|'), 'u'))
    .first()
    .waitFor(SETTLE);
  const regionText = await textOf(region);
  const text = regionText.replace(ADD, '').trim();
  note(`${prefix}.status`, response.status());
  note(`${prefix}.code`, /"code"\s*:\s*"(?<code>[A-Z_]+)"/u.exec(await response.text())?.groups?.['code'] ?? '');
  note(`${prefix}.state`, ADD_OUTCOMES.find(([, words]) => text.includes(words))?.[0] ?? 'OTHER');
  note(`${prefix}.text`, text);
};

const cartScreen = async (page: Page, prefix: string): Promise<void> => {
  await page.goto(`${ORIGIN}/cart`);
  const markers: readonly (readonly [string, Locator])[] = [
    ['EMPTY', page.getByText(WORDS.cartEmpty)],
    ['UNAVAILABLE', page.getByText(WORDS.cartUnavailable)],
    ['LINES', page.getByRole('spinbutton', { name: /Množství/u }).first()],
  ];
  await Promise.any(markers.map(async ([, marker]) => await marker.waitFor(SETTLE)));
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  const shown = await Promise.all(markers.map(async ([name, marker]) => ({ name, visible: await marker.isVisible() })));
  const state = shown.find(({ visible }) => visible)?.name ?? 'UNAVAILABLE';
  note(`${prefix}.state`, state);
  note(`${prefix}.lines`, await page.getByRole('spinbutton', { name: /Množství/u }).count());
  note(
    `${prefix}.quantity`,
    state === 'LINES'
      ? await page
          .getByRole('spinbutton', { name: /Množství/u })
          .first()
          .inputValue()
      : '',
  );
  const screen = await textOf(page.locator('main, body').first());
  note(`${prefix}.text`, screen.slice(0, 600));
};

test('market.choice', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  const page = await context.newPage();

  // 1. No Market chosen: the address asks first, with the choices and nothing of the Product.
  const first = await openProduct(page);
  await noteChoicePage(page, 'choice1', first);
  const named = await textOf(page.locator('body'));
  note('choice1.namesProduct', named.includes(input.purchasable.name));

  // 2. Market A by keyboard; the Product page follows and Add holds a Cart for A.
  await chooseWithKeyboard(page, MARKET_A, 'chooseA');
  const cookies = await context.cookies(ORIGIN);
  note(
    'pdpA.cookie',
    cookies.some(({ name }) => name === MARKET_COOKIE),
  );
  const pdpText = await textOf(page.locator('body'));
  note('pdpA.named', pdpText.includes(input.purchasable.name));
  await pressAdd(page, 'addA');
  await cartScreen(page, 'cartA');

  // 3. Market B: the visitor clears the choice and is asked again; the Cart of B is another, empty one.
  await context.clearCookies({ name: MARKET_COOKIE });
  const second = await openProduct(page);
  await noteChoicePage(page, 'choice2', second);
  await chooseWithKeyboard(page, MARKET_B, 'chooseB');
  await cartScreen(page, 'cartB0');
  await openProduct(page);
  await pressAdd(page, 'addB');
  await cartScreen(page, 'cartB');

  // 4. Back to A: its Cart is as it was left.
  await context.clearCookies({ name: MARKET_COOKIE });
  await openProduct(page);
  await chooseWithKeyboard(page, MARKET_A, 'chooseA2');
  await cartScreen(page, 'cartA2');

  // 5. The choice is lost while the Product page is open: Add is refused at the boundary and nothing is added.
  await openProduct(page);
  await context.clearCookies({ name: MARKET_COOKIE });
  await pressAdd(page, 'addLost');
  const reload = await openProduct(page);
  await noteChoicePage(page, 'choice3', reload);
  record('market.choice');
  await context.close();
});
