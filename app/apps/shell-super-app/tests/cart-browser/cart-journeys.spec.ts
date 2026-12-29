import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page, Response } from '@playwright/test';
import { Result, Schema } from 'effect';

import {
  CartBrowserInputJson,
  CUSTOMER_COOKIE,
  FactsJson,
  GUEST_COOKIE,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import { BROWSER_HOST, BROWSER_ORIGIN } from '../support/storefront-acceptance/cart/browser-origin.ts';
import type { Facts, AddFactsSchema } from '../support/storefront-acceptance/cart/browser-facts.ts';

/*
 * The Cart journeys as a visitor sees them (E29 #1906, #1915). Chromium opens the pages of the reference Storefront, whose
 * backend (its real BFF) asks the real D24 of the composed world. A spec only watches and writes down what the pages say
 * (`Facts`); it decides nothing about an owner. The Effect side that started it places the faults before a spec runs and
 * judges the facts against what D24 and the owners answered (`commerce-storefront-cart-browser.test.ts`).
 */

const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const ORIGIN = BROWSER_ORIGIN;
const SETTLE = { timeout: 20_000 };

const record = (id: string, facts: Facts): void => {
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${id}.json`, Schema.encodeSync(FactsJson)(facts));
};

const visitor = async (browser: Browser, session?: string): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  if (session !== undefined) {
    await context.addCookies([
      { domain: BROWSER_HOST, name: CUSTOMER_COOKIE, path: '/', secure: true, value: session },
    ]);
  }
  return { context, page: await context.newPage() };
};

const bodyText = async (page: Page): Promise<string> =>
  await page
    .locator('body')
    .textContent()
    .then((text) => text ?? '');

const screenText = async (page: Page): Promise<string> => {
  const content = await page.locator('main, body').first().textContent();
  return (content ?? '').replaceAll(/\s+/gu, ' ').trim().slice(0, 1200);
};

/** Whether the locator became visible within the run's patience. */
const appears = async (locator: Locator): Promise<boolean> => {
  try {
    await locator.waitFor(SETTLE);
    return true;
  } catch {
    return false;
  }
};

const addRegion = (page: Page) => page.getByRole('region', { name: 'Přidat do košíku' });

const cartState = async (page: Page) => {
  const document = await page.goto(`${ORIGIN}/cart`);
  expect(document?.status(), 'Cart document before its client read').toBe(200);
  const markers = [
    ['EMPTY', page.getByText(WORDS.cartEmpty)],
    ['FORBIDDEN', page.getByText(WORDS.cartForbidden)],
    ['UNAVAILABLE', page.getByText(WORDS.cartUnavailable)],
    ['LINES', page.getByRole('spinbutton', { name: /Množství/u }).first()],
  ] as const;
  await Promise.any(markers.map(async ([, marker]) => await marker.waitFor(SETTLE)));
  // The screen has settled when no write or read is pending: a notice may follow the first thing that was shown.
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  const shown = await Promise.all(
    markers.map(async ([state, marker]) => ({ state, visible: await marker.isVisible() })),
  );
  const visible = shown.find((marker) => marker.visible);
  if (visible === undefined) {
    throw new Error('The settled Cart has no visible state');
  }
  const text = await bodyText(page);
  return {
    state: visible.state,
    text: text.replaceAll(/\s+/gu, ' ').trim(),
  };
};

const openProduct = async (page: Page, product: { readonly path: string; readonly variant: string }) => {
  const response = await page.goto(`${ORIGIN}${product.path}?variant=${product.variant}`);
  const status = response?.status() ?? 0;
  try {
    await page.getByRole('button', { name: 'Přidat do košíku' }).waitFor(SETTLE);
  } catch (error) {
    throw new Error(`the product page (${String(status)}) offered no add; it says: ${await screenText(page)}`, {
      cause: error,
    });
  }
  return status;
};

const OUTCOMES = [
  ['ADDED', WORDS.added],
  ['FORBIDDEN', WORDS.cartForbidden],
  ['REJECTED', WORDS.rejected],
  ['REJECTED', WORDS.notPurchasable],
  ['UNAVAILABLE', WORDS.unavailable],
  ['UNCERTAIN', WORDS.uncertain],
] as const;

type Outcomes = readonly (readonly [(typeof AddFactsSchema.Type)['state'], string])[];

const settledOn = async (page: Page, states: Outcomes) => {
  const marker = addRegion(page).getByText(new RegExp(states.map(([, words]) => words.slice(0, 20)).join('|'), 'u'));
  await marker.first().waitFor(SETTLE);
  const region = await addRegion(page).textContent();
  const text = (region ?? '').replace('Přidat do košíku', '').replaceAll(/\s+/gu, ' ').trim();
  const outcome = states.find(([, words]) => text.includes(words));
  if (outcome === undefined) {
    throw new Error('The Add region has no recognised outcome');
  }
  return { state: outcome[0], text };
};

const isAddPost = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines') && response.request().method() === 'POST';

/** One press of Add: the answer the browser got, then the words the region settled on. */
const pressAdd = async (page: Page, states: Outcomes = OUTCOMES) => {
  const posted = page.waitForResponse(isAddPost, SETTLE);
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  const response = await posted;
  const { state, text } = await settledOn(page, states);
  return { operation: response.request().headers()['idempotency-key'] ?? '', state, status: response.status(), text };
};

const addGuest = async (browser: Browser, product: typeof input.purchasable) => {
  const guest = await visitor(browser);
  const pdp = await openProduct(guest.page, product);
  const add = await pressAdd(guest.page);
  const cart = await cartState(guest.page);
  return { add, cart, guest, pdp };
};

test('i1.browse', async ({ browser }) => {
  const { context, page } = await visitor(browser);
  const response = await page.goto(`${ORIGIN}${input.purchasable.path}`);
  const body = await bodyText(page);
  const named = body.includes(input.purchasable.name);
  const cart = await cartState(page);
  record('i1.browse', { cart, steps: { named: String(named), pdpStatus: String(response?.status() ?? 0) } });
  await context.close();
});

test('add.guest.purchasable', async ({ browser }) => {
  const { add, cart, guest, pdp } = await addGuest(browser, input.purchasable);
  const cookies = await guest.context.cookies(ORIGIN);
  record('add.guest.purchasable', {
    add,
    cart,
    steps: { guestCookie: String(cookies.some(({ name }) => name === GUEST_COOKIE)), pdpStatus: String(pdp) },
  });
  await guest.context.close();
});

/** The Variant whose PURCHASE Assortment denies is shown and offered, so its refusal is the one the page says. */
test('add.guest.denied', async ({ browser }) => {
  const { add, cart, guest, pdp } = await addGuest(browser, input.denied);
  record('add.guest.denied', { add, cart, steps: { pdpStatus: String(pdp) } });
  await guest.context.close();
});

const addSignedIn = async (browser: Browser, id: string, session: string) => {
  const { context, page } = await visitor(browser, session);
  const pdp = await openProduct(page, input.purchasable);
  const add = await pressAdd(page);
  const cart = await cartState(page);
  record(id, { add, cart, steps: { pdpStatus: String(pdp) } });
  await context.close();
};

test('add.retail.purchasable', async ({ browser }) => {
  await addSignedIn(browser, 'add.retail.purchasable', input.session);
});

test('retail.cart', async ({ browser }) => {
  const { context, page } = await visitor(browser, input.session);
  const cart = await cartState(page);
  record('retail.cart', { cart, steps: {} });
  await context.close();
});

test('cart.guest', async ({ browser }) => {
  const { context, page } = await visitor(browser);
  const cart = await cartState(page);
  record('cart.guest', { cart, steps: {} });
  await context.close();
});

test('outage.add', async ({ browser }) => {
  const { add, cart, guest, pdp } = await addGuest(browser, input.purchasable);
  record('outage.add', { add, cart, steps: { pdpStatus: String(pdp) } });
  await guest.context.close();
});

test('outage.cart', async ({ browser }) => {
  const { context, page } = await visitor(browser, input.session);
  const cart = await cartState(page);
  record('outage.cart', { cart, steps: {} });
  await context.close();
});

test('lost-reply', async ({ browser }) => {
  const { context, page } = await visitor(browser);
  await openProduct(page, input.purchasable);
  const add = await pressAdd(page);
  if (add.state !== 'UNCERTAIN') {
    record('lost-reply', { add, steps: {} });
    await context.close();
    return;
  }
  const posted = page.waitForResponse(isAddPost, SETTLE);
  await page.getByRole('button', { name: WORDS.retry }).click();
  const response = await posted;
  const { state, text } = await settledOn(
    page,
    OUTCOMES.filter(([candidate]) => candidate !== 'UNCERTAIN'),
  );
  const cart = await cartState(page);
  const lines = await page.getByRole('spinbutton', { name: /Množství/u }).count();
  record('lost-reply', {
    add,
    cart,
    retry: { operation: response.request().headers()['idempotency-key'] ?? '', state, status: response.status(), text },
    steps: { lines: String(lines) },
  });
  await context.close();
});

const isChange = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines/') && ['DELETE', 'PATCH'].includes(response.request().method());

/** Types a quantity and leaves the field; returns what the field shows once the owner answered the change. */
const changeQuantity = async (page: Page, quantity: string) => {
  const field = page.getByRole('spinbutton', { name: /Množství/u });
  await field.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(quantity);
  const saved = page.waitForResponse(isChange, SETTLE);
  await page.keyboard.press('Tab');
  await saved;
  await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  await expect(field).toHaveValue(quantity, SETTLE);
  return await field.inputValue();
};

/** The Cart of a Guest whose first add was acknowledged: change, reload, a second session, a lost cookie, a removal. */
test('guest.lifecycle', async ({ browser }) => {
  const { add, cart, guest, pdp } = await addGuest(browser, input.purchasable);
  const steps = new Map([['pdpStatus', String(pdp)]]);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    const { page } = guest;
    steps.set('quantityChanged', await changeQuantity(page, '3'));
    await page.reload();
    const field = page.getByRole('spinbutton', { name: /Množství/u });
    await field.waitFor(SETTLE);
    steps.set('quantityAfterReload', await field.inputValue());
    const second = await visitor(browser);
    const secondCart = await cartState(second.page);
    steps.set('secondSession', secondCart.state);
    await second.context.close();
    const kept = await guest.context.cookies(ORIGIN);
    await guest.context.clearCookies({ name: GUEST_COOKIE });
    const lost = await cartState(page);
    steps.set('cookieLost', lost.state);
    await guest.context.addCookies(kept);
    await cartState(page);
    await page
      .getByRole('button', { name: /Odebrat z košíku/u })
      .first()
      .click();
    await expect(page.getByText(WORDS.cartEmpty)).toBeVisible(SETTLE);
    steps.set('afterRemoval', 'EMPTY');
    const returned = await cartState(page);
    steps.set('afterReturn', returned.state);
  }
  record('guest.lifecycle', { add, cart, steps: Object.fromEntries(steps) });
  await guest.context.close();
});

/** Two tabs of one Guest: the second changes the quantity, the first then changes it at a revision that is no longer current. */
test('guest.stale', async ({ browser }) => {
  const { add, cart, guest } = await addGuest(browser, input.purchasable);
  const steps = new Map<string, string>();
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    // The older tab is opened first. Every tab of one visitor holds the same anti-forgery token (#2002), so the older
    // tab's first change reaches the owner and is what meets the stale revision.
    const stale = await guest.context.newPage();
    await cartState(stale);
    await cartState(guest.page);
    const sent: string[] = [];
    for (const [name, page] of [
      ['stale', stale],
      ['newest', guest.page],
    ] as const) {
      page.on('response', (response) => {
        if (isChange(response)) {
          const line = `${name} ${response.request().method()} ${String(response.status())}`;
          void response.text().then((text) => sent.push(`${line} ${text.slice(0, 120)}`));
        }
      });
    }
    steps.set('newestQuantity', await changeQuantity(guest.page, '4'));
    const field = stale.getByRole('spinbutton', { name: /Množství/u });
    const conflict = stale.getByText(WORDS.conflict, { exact: false });
    const attemptChange = async () => {
      await field.fill('5');
      const answered = stale.waitForResponse(isChange, SETTLE);
      await stale.keyboard.press('Tab');
      await answered;
      return await appears(conflict);
    };
    const first = await attemptChange();
    const shown = first || (await attemptChange());
    steps.set('attempts', first ? '1' : '2');
    steps.set('conflict', shown ? 'shown' : 'not shown');
    steps.set('changes', sent.join(' | '));
    steps.set('screen', await screenText(stale));
  }
  record('guest.stale', { add, cart, steps: Object.fromEntries(steps) });
  await guest.context.close();
});

const CONTINUE = { exact: true, name: 'Pokračovat' } as const;

/** Presses Continue and waits for the one notice the screen gives: the Cart may go on, or what stands in the way. */
const pressContinue = async (page: Page) => {
  await page.getByRole('button', CONTINUE).click();
  const marker = page.getByText(new RegExp(`${WORDS.checkoutAllowed}|${WORDS.checkoutNotAllowed}`, 'u')).first();
  const shown = await appears(marker);
  const text = await screenText(page);
  return shown ? text : `NO CHECKOUT NOTICE: ${text}`;
};

/**
 * The whole Guest path as one visitor lives it: add, the Cart's price, tax and readiness, a change of the quantity, the
 * removal of the last line, the same product again, and the way on to Checkout while the Cart stays open.
 */
test('guest.path', async ({ browser }) => {
  const { add, cart, guest, pdp } = await addGuest(browser, input.purchasable);
  const steps = new Map([
    ['pdpStatus', String(pdp)],
    ['afterAdd', cart.text],
  ]);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    const { page } = guest;
    steps.set('readyAfterAdd', String(await page.getByText(WORDS.ready).isVisible()));
    steps.set('quantityChanged', await changeQuantity(page, '3'));
    steps.set('afterChange', await screenText(page));
    const removed = page.waitForResponse(isChange, SETTLE);
    await page
      .getByRole('button', { name: /Odebrat z košíku/u })
      .first()
      .click();
    await removed;
    await expect(page.getByText(WORDS.cartEmpty)).toBeVisible(SETTLE);
    steps.set('afterRemoval', await screenText(page));
    await openProduct(page, input.purchasable);
    const again = await pressAdd(page);
    steps.set('readdState', again.state);
    const back = await cartState(page);
    steps.set('afterReadd', back.text);
    steps.set('readyAfterReadd', String(await page.getByText(WORDS.ready).isVisible()));
    steps.set('continueEnabled', String(await page.getByRole('button', CONTINUE).isEnabled()));
    if (await page.getByRole('button', CONTINUE).isEnabled()) {
      steps.set('afterContinue', await pressContinue(page));
      const stays = await cartState(page);
      steps.set('cartAfterContinue', stays.state);
    }
  }
  record('guest.path', { add, cart, steps: Object.fromEntries(steps) });
  await guest.context.close();
});

const STATE = (directory: string) => `${directory}/guest-state.json`;

/** A Guest who holds a Cart (READY); its cookies are kept for a later visit of this journey's own. */
test('guest.hold', async ({ browser }) => {
  const { add, cart, guest, pdp } = await addGuest(browser, input.purchasable);
  mkdirSync(output, { recursive: true });
  await guest.context.storageState({ path: STATE(output) });
  record('guest.hold', {
    add,
    cart,
    steps: { pdpStatus: String(pdp), ready: String(await guest.page.getByText(WORDS.ready).isVisible()) },
  });
  await guest.context.close();
});

/** The held Cart of that Guest, read again by a later visit: what stays, what the screen says, and whether it may go on. */
test('guest.held-read', async ({ browser }) => {
  const context = await browser.newContext({ storageState: STATE(output), viewport: { height: 900, width: 1280 } });
  const page = await context.newPage();
  const cart = await cartState(page);
  const reverify = page.getByRole('button', { exact: true, name: WORDS.reverify });
  const proceed = page.getByRole('button', CONTINUE);
  record('guest.held-read', {
    cart,
    steps: {
      continueEnabled: String((await proceed.count()) > 0 && (await proceed.isEnabled())),
      ready: String(await page.getByText(WORDS.ready).isVisible()),
      reverifyOffered: String((await reverify.count()) > 0),
      screen: await screenText(page),
    },
  });
  await context.close();
});

/** Two visits of the same Guest press Add at the same moment: the owner takes exactly one effect per intent. */
test('guest.parallel', async ({ browser }) => {
  const guest = await visitor(browser);
  const other = await guest.context.newPage();
  await Promise.all([openProduct(guest.page, input.purchasable), openProduct(other, input.purchasable)]);
  const [first, second] = await Promise.all([pressAdd(guest.page), pressAdd(other)]);
  const cart = await cartState(guest.page);
  const lines = await guest.page.getByRole('spinbutton', { name: /Množství/u }).count();
  record('guest.parallel', {
    add: first,
    cart,
    retry: second,
    steps: {
      lines: String(lines),
      quantity: await guest.page
        .getByRole('spinbutton', { name: /Množství/u })
        .first()
        .inputValue()
        .catch(() => ''),
    },
  });
  await guest.context.close();
});

/**
 * The Cart of a signed-in Retail customer: change the quantity, reload, open the Cart on a second device with the same
 * session (the own Cart restores by authority), remove the line and return.
 */
test('retail.lifecycle', async ({ browser }) => {
  const { context, page } = await visitor(browser, input.session);
  const seen: string[] = [];
  context.on('response', (response) => {
    if (response.url().includes('/_bff/carts')) {
      seen.push(
        `${response.request().method()} ${response.status()} etag=${response.headers()['etag'] ?? ''} if-match=${response.request().headers()['if-match'] ?? ''}`,
      );
    }
  });
  const pdp = await openProduct(page, input.purchasable);
  const add = await pressAdd(page);
  const cart = await cartState(page);
  const steps = new Map([['pdpStatus', String(pdp)]]);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    steps.set('quantityChanged', await changeQuantity(page, '3'));
    await page.reload();
    const field = page.getByRole('spinbutton', { name: /Množství/u });
    await field.waitFor(SETTLE);
    steps.set('quantityAfterReload', await field.inputValue());
    const device = await visitor(browser, input.session);
    const restored = await cartState(device.page);
    steps.set('secondDevice', restored.state);
    steps.set(
      'secondDeviceQuantity',
      restored.state === 'LINES' ? await device.page.getByRole('spinbutton', { name: /Množství/u }).inputValue() : '',
    );
    await device.context.close();
    await page
      .getByRole('button', { name: /Odebrat z košíku/u })
      .first()
      .click();
    const emptied = await page
      .getByText(WORDS.cartEmpty)
      .waitFor(SETTLE)
      .then(() => 'EMPTY')
      .catch(() => 'NOT_EMPTY');
    steps.set('afterRemoval', emptied);
    const returned = await cartState(page);
    steps.set('afterReturn', returned.state);
  }
  steps.set('seen', seen.join(' | '));
  record('retail.lifecycle', { add, cart, steps: Object.fromEntries(steps) });
  await context.close();
});
