import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Response } from '@playwright/test';
import { Result, Schema } from 'effect';

import {
  CUSTOMER_COOKIE,
  FactsJson,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import type { Facts } from '../support/storefront-acceptance/cart/browser-facts.ts';
import { BuyerInputJson } from '../support/storefront-acceptance/cart/browser-buyer-facts.ts';
import type { BuyerName } from '../support/storefront-acceptance/cart/browser-buyer-facts.ts';
import { BROWSER_HOST, BROWSER_ORIGIN } from '../support/storefront-acceptance/cart/browser-origin.ts';

/*
 * The Counterparty Buyer's journeys as the Buyer sees them (E29 #1906, #1998): Chromium opens the B2B product page
 * `/b2b/product/<id>` of the reference Storefront's B2B deployment, adds, and reads the Cart screen. A spec only watches and
 * writes down what the pages say; the Effect side (`browser-journeys-buyer.ts`) judges it against what D24 and the owners
 * answered. The Buyer's session is set as the cookie of the deployment in `visitor`, the one place a real sign-in replaces.
 */

const nodeProcess = process.getBuiltinModule('node:process');
/**
 * The input is read when a test of this file runs, not when the file loads: every other journey of the project loads this
 * file too, with its own input, and only the Buyer journeys have the Buyers' sessions.
 */
const loadInput = () =>
  Result.getOrThrow(
    Schema.decodeUnknownResult(BuyerInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
  );
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const ORIGIN = BROWSER_ORIGIN;
const SETTLE = { timeout: 20_000 };
const QUANTITY = { name: /Množství/u } as const;
const CONTINUE = { exact: true, name: 'Pokračovat' } as const;
const ADD = { name: 'Přidat do košíku' } as const;

const record = (id: string, facts: Facts): void => {
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${id}.json`, Schema.encodeSync(FactsJson)(facts));
};

/** Names the step the running test starts, so that a run that ends early says how far it came without quoting a page. */
const reach = (step: string): void => {
  mkdirSync(output, { recursive: true });
  appendFileSync(`${output}/${test.info().title}.steps`, `${step}\n`);
};

/** Tells the Effect side the page waits, and waits until it has changed what the scenario changes. */
const handshake = async (name: string): Promise<void> => {
  reach(`revocation ${name}`);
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

/** One browser context of the Buyer `who`: the session the world gave it, as the cookie of this deployment. */
const visitor = async (browser: Browser, who: BuyerName): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  await context.addCookies([
    { domain: BROWSER_HOST, name: CUSTOMER_COOKIE, path: '/', secure: true, value: loadInput().sessions[who] },
  ]);
  return { context, page: await context.newPage() };
};

const plain = (value: string): string =>
  value
    .replaceAll(/[\u00A0\u202F]/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();

const screen = async (page: Page): Promise<string> =>
  plain((await page.locator('main, body').first().textContent()) ?? '').slice(0, 900);

const OUTCOMES = [
  ['ADDED', WORDS.added],
  ['FORBIDDEN', WORDS.cartForbidden],
  ['REJECTED', WORDS.rejected],
  ['REJECTED', WORDS.notPurchasable],
  ['UNAVAILABLE', WORDS.unavailable],
  ['UNCERTAIN', WORDS.uncertain],
] as const;

/** The B2B product page of the one Product, with its Variant chosen: what the page said and the status of the document. */
const openB2bProduct = async (page: Page) => {
  reach('product page');
  const response = await page.goto(`${ORIGIN}/b2b/product/${loadInput().product.product}`);
  const variant = page.getByRole('button', { exact: true, name: loadInput().product.variant });
  const shown = await variant
    .waitFor(SETTLE)
    .then(() => true)
    .catch(() => false);
  if (shown && (await variant.getAttribute('aria-pressed')) !== 'true') {
    await variant.click();
  }
  const add = await page
    .getByRole('button', ADD)
    .waitFor(SETTLE)
    .then(() => true)
    .catch(() => false);
  return { add, pageStatus: response?.status() ?? 0, text: await screen(page) };
};

const isAddPost = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines') && response.request().method() === 'POST';

/** One press of Add: the answer the browser got, then the words the region settled on. */
const pressAdd = async (page: Page) => {
  reach('add');
  const posted = page.waitForResponse(isAddPost, SETTLE);
  await page.getByRole('button', ADD).click();
  const response = await posted;
  const region = page.getByRole('region', { name: 'Přidat do košíku' });
  await region
    .getByText(new RegExp(OUTCOMES.map(([, words]) => words.slice(0, 20)).join('|'), 'u'))
    .first()
    .waitFor(SETTLE);
  const text = plain(((await region.textContent()) ?? '').replace('Přidat do košíku', ''));
  const state = OUTCOMES.find(([, words]) => text.includes(words))?.[0] ?? 'UNAVAILABLE';
  return { operation: response.request().headers()['idempotency-key'] ?? '', state, status: response.status(), text };
};

const cartState = async (page: Page) => {
  reach('Cart screen');
  await page.goto(`${ORIGIN}/cart`);
  const markers = [
    ['EMPTY', page.getByText(WORDS.cartEmpty)],
    ['FORBIDDEN', page.getByText(WORDS.cartForbidden)],
    ['UNAVAILABLE', page.getByText(WORDS.cartUnavailable)],
    ['LINES', page.getByRole('spinbutton', QUANTITY).first()],
  ] as const;
  await Promise.any(markers.map(async ([, marker]) => await marker.waitFor(SETTLE)));
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  const shown = await Promise.all(
    markers.map(async ([state, marker]) => ({ state, visible: await marker.isVisible() })),
  );
  return { state: shown.find(({ visible }) => visible)?.state ?? 'UNAVAILABLE', text: await screen(page) };
};

const isChange = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines/') && ['DELETE', 'PATCH'].includes(response.request().method());

/** Types a quantity and leaves the field; returns what the field shows once the owner answered the change. */
const changeQuantity = async (page: Page, quantity: string) => {
  reach('quantity change');
  const field = page.getByRole('spinbutton', QUANTITY);
  await field.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(quantity);
  const saved = page.waitForResponse(isChange, SETTLE);
  await page.keyboard.press('Tab');
  const answer = await saved;
  await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  return { quantity: await field.inputValue(), status: answer.status() };
};

const quantityOf = async (page: Page): Promise<string> =>
  await page.getByRole('spinbutton', QUANTITY).first().inputValue();

const quantityAfterReload = async (page: Page): Promise<string> => {
  reach('reload');
  await page.reload();
  await page.getByRole('spinbutton', QUANTITY).first().waitFor(SETTLE);
  return await quantityOf(page);
};

/** A Buyer adds through the B2B product page and reads the Cart: the one first step of every journey. */
const addAs = async (browser: Browser, who: BuyerName) => {
  const { context, page } = await visitor(browser, who);
  const product = await openB2bProduct(page);
  const steps = new Map([
    ['pageAdd', String(product.add)],
    ['pageStatus', String(product.pageStatus)],
    ['productPage', product.text],
  ]);
  if (!product.add) {
    return { context, facts: { steps: Object.fromEntries(steps) } satisfies Facts, page };
  }
  const add = await pressAdd(page);
  const cart = await cartState(page);
  return { context, facts: { add, cart, steps: Object.fromEntries(steps) } satisfies Facts, page };
};

/** A Buyer who holds both Cart rights: add, the Cart's NET price, change, a second device, removal, again, Checkout entry. */
test('buyer.path', async ({ browser }) => {
  const { context, facts, page } = await addAs(browser, 'first');
  const steps = new Map([...Object.entries(facts.steps), ['afterAdd', facts.cart?.text ?? '']]);
  if (facts.add?.state === 'ADDED' && facts.cart?.state === 'LINES') {
    steps.set('readyAfterAdd', String(await page.getByText(WORDS.ready).isVisible()));
    const changed = await changeQuantity(page, '3');
    steps.set('quantityChanged', changed.quantity);
    steps.set('changeStatus', String(changed.status));
    // Both devices independently read the saved revision. Neither may rely on the other reading it first.
    const device = await visitor(browser, 'first');
    const [reloaded, restored] = await Promise.all([quantityAfterReload(page), cartState(device.page)]);
    steps.set('quantityAfterReload', reloaded);
    steps.set('secondDevice', restored.state);
    steps.set('secondDeviceQuantity', restored.state === 'LINES' ? await quantityOf(device.page) : '');
    await device.context.close();
    reach('removal');
    const removed = page.waitForResponse(isChange, SETTLE);
    await page
      .getByRole('button', { name: /Odebrat z košíku/u })
      .first()
      .click();
    const removedAnswer = await removed;
    steps.set('removeStatus', String(removedAnswer.status()));
    await expect(page.getByText(WORDS.cartEmpty)).toBeVisible(SETTLE);
    steps.set('afterRemoval', 'EMPTY');
    await openB2bProduct(page);
    const readd = await pressAdd(page);
    steps.set('readdState', readd.state);
    const back = await cartState(page);
    steps.set('afterReadd', back.text);
    steps.set('continueEnabled', String(await page.getByRole('button', CONTINUE).isEnabled()));
    if (await page.getByRole('button', CONTINUE).isEnabled()) {
      reach('Continue');
      await page.getByRole('button', CONTINUE).click();
      const notice = page.getByText(new RegExp(`${WORDS.checkoutAllowed}|${WORDS.checkoutNotAllowed}`, 'u')).first();
      await notice.waitFor(SETTLE);
      steps.set('afterContinue', await screen(page));
      const afterContinue = await cartState(page);
      steps.set('cartAfterContinue', afterContinue.state);
    }
  }
  record('buyer.path', { ...facts, steps: Object.fromEntries(steps) });
  await context.close();
});

/** Two Buyers of one firm in two browsers: each Cart is its own. */
test('buyer.pair', async ({ browser }) => {
  const first = await addAs(browser, 'second');
  const second = await visitor(browser, 'third');
  const secondBefore = await cartState(second.page);
  const secondProduct = await openB2bProduct(second.page);
  const secondAdd = secondProduct.add ? await pressAdd(second.page) : undefined;
  const secondCart = await cartState(second.page);
  const steps = new Map(
    Object.entries({
      firstAddState: first.facts.add?.state ?? 'NONE',
      firstCartState: first.facts.cart?.state ?? 'NONE',
      firstQuantity: first.facts.cart?.state === 'LINES' ? await quantityOf(first.page) : '',
      secondAddState: secondAdd?.state ?? 'NONE',
      secondBeforeAdd: secondBefore.state,
      secondCartState: secondCart.state,
    }),
  );
  if (secondCart.state === 'LINES') {
    const secondChanged = await changeQuantity(second.page, '4');
    steps.set('secondChange', String(secondChanged.status));
    steps.set('secondQuantity', await quantityOf(second.page));
    const reread = await cartState(first.page);
    steps.set('firstAfterSecondChange', reread.state === 'LINES' ? await quantityOf(first.page) : reread.state);
  }
  record('buyer.pair', { steps: Object.fromEntries(steps) });
  await first.context.close();
  await second.context.close();
});

/** A Buyer of another firm of the same Tenant, and the Retail customer, on the B2B deployment. */
for (const who of ['otherFirm', 'retail'] as const) {
  test(`buyer.foreign.${who}`, async ({ browser }) => {
    const { context, facts } = await addAs(browser, who);
    record(`buyer.foreign.${who}`, facts);
    await context.close();
  });
}

/** The rights matrix: only read, only prepare, neither (both is `buyer.path`). */
for (const [name, who] of [
  ['read-only', 'readOnly'],
  ['prepare-only', 'prepareOnly'],
  ['neither', 'neither'],
] as const) {
  test(`buyer.right.${name}`, async ({ browser }) => {
    const { context, facts } = await addAs(browser, who);
    record(`buyer.right.${name}`, facts);
    await context.close();
  });
}

/** The grant to prepare is revoked after the page was opened and before the add reaches the Cart. */
test('buyer.revoke-add', async ({ browser }) => {
  const { context, page } = await visitor(browser, 'revokeAdd');
  const product = await openB2bProduct(page);
  await handshake('revoke-add');
  const add = product.add ? await pressAdd(page) : undefined;
  const cart = await cartState(page);
  const facts: Facts = { cart, steps: { pageAdd: String(product.add) } };
  record('buyer.revoke-add', add === undefined ? facts : { ...facts, add });
  await context.close();
});

/** A line is added, the page stays open, the prepare grant is revoked: the old tab cannot change it, and still reads it. */
test('buyer.revoke-change', async ({ browser }) => {
  const { context, facts, page } = await addAs(browser, 'revokeChange');
  const steps = new Map([...Object.entries(facts.steps), ['addState', facts.add?.state ?? 'NONE']]);
  if (facts.cart?.state === 'LINES') {
    steps.set('before', await quantityOf(page));
    await handshake('revoke-change');
    reach('quantity change after the revocation');
    const field = page.getByRole('spinbutton', QUANTITY);
    await field.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('5');
    const saved = page.waitForResponse(isChange, SETTLE);
    await page.keyboard.press('Tab');
    const savedAnswer = await saved;
    steps.set('changeStatus', String(savedAnswer.status()));
    steps.set('notice', await screen(page));
    const reread = await cartState(page);
    steps.set('afterState', reread.state);
    steps.set('afterQuantity', reread.state === 'LINES' ? await quantityOf(page) : '');
  }
  record('buyer.revoke-change', { ...facts, steps: Object.fromEntries(steps) });
  await context.close();
});

/** The grant to read is revoked: the old tab no longer shows the Cart. */
test('buyer.revoke-read', async ({ browser }) => {
  const { context, facts, page } = await addAs(browser, 'revokeRead');
  const steps = new Map([...Object.entries(facts.steps), ['addState', facts.add?.state ?? 'NONE']]);
  if (facts.cart?.state === 'LINES') {
    await handshake('revoke-read');
    const reread = await cartState(page);
    steps.set('afterRevokeState', reread.state);
    steps.set('afterRevokeText', reread.text);
    await page.goto(`${ORIGIN}/b2b/product/${loadInput().product.product}`);
    steps.set(
      'stillSignedIn',
      String(
        await page
          .getByText('Odhlásit')
          .first()
          .waitFor(SETTLE)
          .then(() => true)
          .catch(() => false),
      ),
    );
    steps.set('productPage', await screen(page));
  }
  record('buyer.revoke-read', { ...facts, steps: Object.fromEntries(steps) });
  await context.close();
});
