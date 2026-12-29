import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Response } from '@playwright/test';
import { Result, Schema } from 'effect';

import {
  CartBrowserInputJson,
  FactsJson,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import { BROWSER_ORIGIN } from '../support/storefront-acceptance/cart/browser-origin.ts';
import type { Facts } from '../support/storefront-acceptance/cart/browser-facts.ts';

/*
 * The Guest journeys of the recalculation and concurrency scenarios (E29 #1906, #2000, #2001): a price that changes while
 * the Cart is held, a Voucher Code, a quantity the owner normalizes, a Guest whose session ends and a Cart that ages. Like
 * the other specs, these only watch the pages of the reference Storefront and write down what a visitor saw; the Effect
 * side that started them changes the owners' facts between the steps (a spec waits for it at a handshake) and judges what
 * was written.
 */

const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const ORIGIN = BROWSER_ORIGIN;
const SETTLE = { timeout: 20_000 };
const CONTINUE = { exact: true, name: 'Pokračovat' } as const;
const QUANTITY = { name: /Množství/u } as const;

const record = (id: string, steps: Readonly<Record<string, string>>): void => {
  const facts: Facts = { steps };
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${id}.json`, Schema.encodeSync(FactsJson)(facts));
};

/** Tells the Effect side the page waits, and waits until it has changed what the scenario changes. */
const handshake = async (name: string): Promise<void> => {
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${name}.ready`, '');
  await expect
    .poll(() => existsSync(`${output}/${name}.go`), {
      intervals: [250],
      message: `no answer to ${name}`,
      timeout: 240_000,
    })
    .toBe(true);
};

const text = async (page: Page): Promise<string> => {
  const content = await page.locator('main, body').first().textContent();
  return (content ?? '')
    .replaceAll(/\s+/gu, ' ')
    .replaceAll(/[\u00A0\u202F]/gu, ' ')
    .trim();
};

/** Waits until the Cart screen has settled on a state the way a visitor sees it: lines, empty, forbidden or unavailable. */
const settled = async (page: Page): Promise<void> => {
  const markers = [
    page.getByText(WORDS.cartEmpty),
    page.getByText(WORDS.cartExpired),
    page.getByText(WORDS.cartForbidden),
    page.getByText(WORDS.cartUnavailable),
    page.getByRole('spinbutton', QUANTITY).first(),
  ];
  await Promise.any(markers.map(async (marker) => await marker.waitFor(SETTLE)));
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
};

const openCart = async (page: Page): Promise<string> => {
  await page.goto(`${ORIGIN}/cart`);
  await settled(page);
  return await text(page);
};

const visitor = async (browser: Browser): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  return { context, page: await context.newPage() };
};

const isAddPost = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines') && response.request().method() === 'POST';

/** A Guest who adds the purchasable Product and lands on the Cart screen with its line. */
const guestWithLine = async (browser: Browser) => {
  const guest = await visitor(browser);
  await guest.page.goto(`${ORIGIN}${input.purchasable.path}?variant=${input.purchasable.variant}`);
  const added = guest.page.waitForResponse(isAddPost, SETTLE);
  await guest.page.getByRole('button', { name: 'Přidat do košíku' }).click();
  const answer = await added;
  await openCart(guest.page);
  return { answer: answer.status(), ...guest };
};

const STATE = (name: string) => `${output}/${name}-state.json`;

/** What the Cart screen offers now: the confirmation of a price, the way on, and the READY notice. */
const flagsOf = async (page: Page, prefix: string): Promise<Record<string, string>> => {
  const forward = page.getByRole('button', CONTINUE);
  return {
    [`${prefix}confirm`]: String((await page.getByRole('button', { name: /Přijmout cenu/u }).count()) > 0),
    [`${prefix}continueEnabled`]: String((await forward.count()) > 0 && (await forward.isEnabled())),
    [`${prefix}ready`]: String(await page.getByText(WORDS.ready).isVisible()),
  };
};

/** One look at the Cart after its price changed at the owner: asked again, read, and the confirmation pressed. */
const priceStage = async (page: Page, direction: 'down' | 'up'): Promise<Record<string, string>> => {
  await handshake(`price-${direction}`);
  // A new look at the Cart, as a customer coming back to it has.
  await page.reload();
  await settled(page);
  const shown = await text(page);
  const offered = await flagsOf(page, `${direction}.`);
  const confirm = page.getByRole('button', { name: /Přijmout cenu/u }).first();
  const confirmed = (await confirm.count()) > 0;
  const answered = page.waitForResponse((response) => response.url().includes('/price-confirmation'), SETTLE);
  if (confirmed) {
    await confirm.click();
    await answered;
    await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  }
  const after = await text(page);
  return {
    ...offered,
    ...(await flagsOf(page, `${direction}.confirmed.`)),
    [`${direction}.confirmed`]: after,
    [`${direction}.shown`]: shown,
  };
};

/**
 * One Guest holds a READY Cart; its price changes at its owner, up and then down, with the Cart open. Every notice the page
 * gave is written down: the new price named, Continue held back, the confirmation offered and what it came to.
 */
test('price.revision', async ({ browser }) => {
  const { context, page } = await guestWithLine(browser);
  const start = await text(page);
  const startFlags = await flagsOf(page, 'start.');
  // The customer presses Continue on the held Cart before it changes: the way on is the Cart's own entry.
  const up = await priceStage(page, 'up');
  const down = await priceStage(page, 'down');
  record('price.revision', { ...startFlags, ...up, ...down, start });
  await context.close();
});

const isQuantityChange = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines/') && response.request().method() === 'PATCH';

/**
 * One Guest holds a READY Cart; its price rises at its owner and the page names it and holds Continue back. The customer
 * then changes the quantity of the line, which the Cart is not forbidden: the answer, and what the page says after it,
 * are written down, and so is the confirmation the page offers then.
 */
test('price.held-change', async ({ browser }) => {
  const { context, page } = await guestWithLine(browser);
  const start = await text(page);
  await handshake('price-held');
  await page.reload();
  await settled(page);
  const held = await text(page);
  const heldFlags = await flagsOf(page, 'held.');
  const field = page.getByRole('spinbutton', QUANTITY).first();
  await field.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('2');
  const saved = page.waitForResponse(isQuantityChange, SETTLE);
  await page.keyboard.press('Tab');
  const response = await saved;
  await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  const changed = await text(page);
  const changedFlags = await flagsOf(page, 'changed.');
  const confirm = page.getByRole('button', { name: /Přijmout cenu/u }).first();
  const offered = (await confirm.count()) > 0;
  if (offered) {
    const answered = page.waitForResponse((reply) => reply.url().includes('/price-confirmation'), SETTLE);
    await confirm.click();
    await answered;
    await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  }
  record('price.held-change', {
    ...heldFlags,
    ...changedFlags,
    ...(await flagsOf(page, 'confirmed.')),
    changed,
    changeStatus: String(response.status()),
    confirmed: await text(page),
    held,
    start,
  });
  await context.close();
});

/** A Guest types a Voucher Code into the Cart: what the page says of it, with the owners as they are. */
test('voucher.code', async ({ browser }) => {
  const { context, page } = await guestWithLine(browser);
  const field = page.getByLabel('Kód voucheru');
  const before = await text(page);
  if ((await field.count()) === 0) {
    record('voucher.code', { after: 'NO VOUCHER FIELD', before });
    await context.close();
    return;
  }
  await field.fill('JARO-2027');
  const sent = page.waitForResponse((response) => response.url().includes('/choices'), SETTLE);
  await page.getByRole('button', { name: 'Použít voucher' }).click();
  const response = await sent;
  await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  record('voucher.code', {
    after: await text(page),
    before,
    fieldKept: await field.inputValue(),
    status: String(response.status()),
  });
  await context.close();
});

/** A Guest holding a Cart; its cookies are kept under the name of the journey that will read it later. */
const holdAs = (id: string) => {
  test(id, async ({ browser }) => {
    const { answer, context, page } = await guestWithLine(browser);
    mkdirSync(output, { recursive: true });
    await context.storageState({ path: STATE(id) });
    record(id, { addStatus: String(answer), screen: await text(page), ...(await flagsOf(page, '')) });
    await context.close();
  });
};

holdAs('hold.expiry');
holdAs('hold.session');

/** The held Cart read again by a later visit of the same Guest. */
const readAs = (id: string, held: string) => {
  test(id, async ({ browser }) => {
    const context = await browser.newContext({ storageState: STATE(held), viewport: { height: 900, width: 1280 } });
    const page = await context.newPage();
    const screen = await openCart(page);
    record(id, {
      lines: String(await page.getByRole('spinbutton', QUANTITY).count()),
      screen,
      ...(await flagsOf(page, '')),
    });
    await context.close();
  });
};

readAs('read.expiry', 'hold.expiry');
readAs('read.session', 'hold.session');

/** A new visitor with no cookie opens the Cart: what it shows is the visitor's own, never another Guest's. */
test('read.stranger', async ({ browser }) => {
  const { context, page } = await visitor(browser);
  const screen = await openCart(page);
  record('read.stranger', { lines: String(await page.getByRole('spinbutton', QUANTITY).count()), screen });
  await context.close();
});

/** A Guest asks for 1,3 of a Product the owner sells in steps of 0,5: the page names both quantities, and keeps 1,5. */
test('quantity.normalize', async ({ browser }) => {
  const { answer, context, page } = await guestWithLine(browser);
  const field = page.getByRole('spinbutton', QUANTITY).first();
  await field.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('1,3');
  const saved = page.waitForResponse(isQuantityChange, SETTLE);
  await page.keyboard.press('Tab');
  const response = await saved;
  await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  mkdirSync(output, { recursive: true });
  await context.storageState({ path: STATE('hold.quantity') });
  record('quantity.normalize', {
    addStatus: String(answer),
    afterChange: await text(page),
    changeStatus: String(response.status()),
    field: await field.inputValue(),
  });
  await context.close();
});

readAs('read.quantity', 'hold.quantity');
