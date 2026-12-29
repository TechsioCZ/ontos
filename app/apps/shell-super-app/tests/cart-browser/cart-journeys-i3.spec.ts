import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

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
import {
  expectedReply,
  unknownVoucherCode,
  voucherCode,
  voucherReply,
  voucherScreen,
} from '../support/storefront-acceptance/cart/browser-voucher.ts';
import type { VoucherStep } from '../support/storefront-acceptance/cart/browser-voucher.ts';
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

// factsOfRun reports this journal even if Chromium never reaches record(). Only closed diagnostics go here.
const voucherProgress = (
  step: VoucherStep,
  phase:
    | 'visitor'
    | 'product'
    | 'cart'
    | 'field'
    | 'quantity'
    | 'request'
    | 'body'
    | 'reply'
    | 'settle'
    | 'totals'
    | 'money'
    | 'controls'
    | 'state',
  facts?:
    | ReturnType<typeof voucherReply>
    | ReturnType<typeof voucherScreen>
    | { readonly status: number }
    | Readonly<Record<'cleared' | 'echoed' | 'enabled' | 'ready' | 'refused', boolean>>,
) => {
  mkdirSync(output, { recursive: true });
  appendFileSync(`${output}/${test.info().title}.steps`, `${JSON.stringify({ phase, step, ...facts })}\n`);
};

const voucherAction = async (
  page: Page,
  step: VoucherStep,
  matches: (response: Response) => boolean,
  act: () => Promise<void>,
) => {
  voucherProgress(step, 'request');
  const [response] = await Promise.all([page.waitForResponse(matches, SETTLE), act()]);
  voucherProgress(step, 'body', { status: response.status() });
  const reply = voucherReply(response.status(), await response.text());
  voucherProgress(step, 'reply', reply);
  expect(reply).toEqual(expectedReply(step));
};

const isChoice = (response: Response) =>
  new URL(response.url()).pathname === '/_bff/carts/current/choices' && response.request().method() === 'POST';
const isRead = (response: Response) =>
  new URL(response.url()).pathname === '/_bff/carts/current' && response.request().method() === 'GET';

/** Each price must belong to its own visible label. An error notice, a hidden old price or another line cannot stand in. */
const voucherView = async (page: Page, step: VoucherStep) => {
  voucherProgress(step, 'settle');
  const cart = page.getByRole('region', { exact: true, name: 'Váš košík' });
  await cart.and(page.locator('[aria-busy="false"]')).waitFor(SETTLE);
  voucherProgress(step, 'totals');
  const proof = voucherScreen(
    step,
    await cart.locator('dl dt:visible').allInnerTexts(),
    await cart.locator('dl dt:visible + dd:visible').allInnerTexts(),
    await cart.locator('[data-part="price"]:visible').allInnerTexts(),
    await cart.getByRole('spinbutton', QUANTITY).inputValue(SETTLE),
  );
  voucherProgress(step, 'money', proof);
  expect(proof.mismatch).toEqual([]);
  voucherProgress(step, 'controls');
  const field = page.getByLabel('Kód voucheru');
  await field.waitFor(SETTLE);
  const refused = cart.getByText('Kód se nepodařilo přijmout. Zkontrolujte ho; košík zůstal, jak byl.', {
    exact: true,
  });
  const shown = (await page.getByRole('main').textContent(SETTLE)) ?? '';
  const controls = {
    cleared: (await field.inputValue()) === '',
    echoed: [voucherCode, unknownVoucherCode].some((code) => shown.includes(code) || page.url().includes(code)),
    enabled: await cart.getByRole('button', CONTINUE).isEnabled(SETTLE),
    ready: await cart.getByText(WORDS.ready).isVisible(),
    refused: await refused.isVisible(),
  };
  voucherProgress(step, 'state', controls);
  expect(controls).toEqual({ cleared: true, echoed: false, enabled: true, ready: true, refused: step === 'refuse' });
  return JSON.stringify(proof.money);
};

const enterVoucher = async (page: Page, step: 'apply' | 'refuse') => {
  voucherProgress(step, 'field');
  await page.getByLabel('Kód voucheru').fill(step === 'apply' ? voucherCode : unknownVoucherCode);
  await voucherAction(page, step, isChoice, () =>
    page.getByRole('button', { exact: true, name: 'Použít voucher' }).click(),
  );
  return await voucherView(page, step);
};

const changeVoucherQuantity = async (page: Page, step: 'double' | 'restore') => {
  voucherProgress(step, 'quantity');
  await page.getByRole('spinbutton', QUANTITY).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(step === 'double' ? '2' : '1');
  await voucherAction(page, step, isQuantityChange, () => page.keyboard.press('Tab'));
  return await voucherView(page, step);
};

/** One real Guest and one Cart: a refused replacement must not erase the saving, nor can a reload apply it twice. */
test('voucher.code', async ({ browser }) => {
  voucherProgress('before', 'visitor');
  const { context, page } = await visitor(browser);
  const steps: Record<string, string> = {};
  voucherProgress('before', 'product');
  await page.goto(`${ORIGIN}${input.purchasable.path}?variant=${input.purchasable.variant}`);
  await voucherAction(page, 'before', isAddPost, () => page.getByRole('button', { name: 'Přidat do košíku' }).click());
  voucherProgress('before', 'cart');
  await page.goto(`${ORIGIN}/cart`);
  steps['before'] = await voucherView(page, 'before');
  steps['apply'] = await enterVoucher(page, 'apply');
  steps['refuse'] = await enterVoucher(page, 'refuse');
  await voucherAction(page, 'reload', isRead, async () => {
    await page.reload();
  });
  steps['reload'] = await voucherView(page, 'reload');
  await context.storageState({ path: STATE('voucher.code') });
  record('voucher.code', steps);
  await context.close();
});

/** Return in a fresh browser with the Guest's stored session, not the first page's in-memory Cart. */
test('voucher.return', async ({ browser }) => {
  voucherProgress('resume', 'visitor');
  const context = await browser.newContext({
    storageState: STATE('voucher.code'),
    viewport: { height: 900, width: 1280 },
  });
  const page = await context.newPage();
  const steps: Record<string, string> = {};
  await voucherAction(page, 'resume', isRead, async () => {
    await page.goto(`${ORIGIN}/cart`);
  });
  steps['resume'] = await voucherView(page, 'resume');
  steps['double'] = await changeVoucherQuantity(page, 'double');
  steps['restore'] = await changeVoucherQuantity(page, 'restore');
  await voucherAction(page, 'remove', isChoice, () =>
    page.getByRole('button', { exact: true, name: 'Odebrat voucher z košíku' }).click(),
  );
  steps['remove'] = await voucherView(page, 'remove');
  await voucherAction(page, 'reopen', isRead, async () => {
    await page.reload();
  });
  steps['reopen'] = await voucherView(page, 'reopen');
  record('voucher.return', steps);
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
