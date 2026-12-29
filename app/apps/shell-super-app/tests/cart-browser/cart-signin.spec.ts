import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page, Response } from '@playwright/test';
import { Clock, Result, Schema } from 'effect';

import {
  CartBrowserInputJson,
  CUSTOMER_COOKIE,
  FactsJson,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import type { Facts } from '../support/storefront-acceptance/cart/browser-facts.ts';
import { BROWSER_ORIGIN } from '../support/storefront-acceptance/cart/browser-origin.ts';

/*
 * The Retail customer who signs in through the sign-in page of the reference Storefront (E29 #1906, #1998; lane w85). Chromium
 * fills the real form with the e-mail and the password of the customer's portal account, the storefront's own backend
 * keeps the session cookie the portal answers, and nothing is written into the browser. A spec only watches and writes down
 * what the pages say (`Facts`); the Effect side that started it places the owner changes between the phases (a right
 * revoked through the owner's Action) and judges the facts against what D24 and the owners answered
 * (`commerce-storefront-cart-signin-browser.test.ts`).
 */
const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const ORIGIN = BROWSER_ORIGIN;
const SETTLE = { timeout: 20_000 };
const QUANTITY = { name: /Množství/u } as const;
const PRODUCT = `${input.purchasable.path}?variant=${input.purchasable.variant}`;
const ADD_REGION = 'Přidat do košíku';
const BUSY_OVER = 'section[aria-busy="false"]';
const ENDED = 'Byli jste odhlášeni';
const FIXTURE = 'Fixture product';

/** Which account signs in: the customer of the world, or the account that holds no role. */
const credentialsOf = (who: string) => ({
  email: nodeProcess.env[`ONTOS_CART_SIGNIN_${who.toUpperCase()}_EMAIL`] ?? '',
  password: nodeProcess.env[`ONTOS_CART_SIGNIN_${who.toUpperCase()}_PASSWORD`] ?? '',
});
const WHO = nodeProcess.env['ONTOS_CART_SIGNIN_WHO'] ?? 'customer';
const KEEP = nodeProcess.env['ONTOS_CART_SIGNIN_KEEP'] === '1';

let lastSignInAt: number | null = null;
const record = (id: string, facts: Facts): void => {
  if (lastSignInAt === null) {
    throw new Error(`No completed sign-in for ${id}`);
  }
  mkdirSync(output, { recursive: true });
  writeFileSync(
    `${output}/${id}.json`,
    Schema.encodeSync(FactsJson)({ ...facts, steps: { ...facts.steps, lastSignInAt: String(lastSignInAt) } }),
  );
};

/*
 * Signs in and out through the pages the way a person does: the real form, its real fields (found by their labels, as
 * `apps/storefront-reference/tests/support/sign-in-through-page.ts` does: this project may not load that application by path)
 * and its real button. The page the visitor lands on is up to the caller to prove.
 */
const SIGN_IN_PATH = '/sign-in';
const signInThroughPage = async (page: Page, credentials: { email: string; password: string }, returnTo: string) => {
  await page.goto(`${ORIGIN}${SIGN_IN_PATH}?return=${encodeURIComponent(returnTo)}`);
  await page.getByLabel(/e-?mail/iu).fill(credentials.email);
  await page.getByLabel(/heslo|password/iu).fill(credentials.password);
  await page.getByRole('button', { name: /^(?:přihlásit|sign in)$/iu }).click();
  await expect(page).not.toHaveURL(new RegExp(`${SIGN_IN_PATH}(?:\\?|$)`, 'u'));
};
const signOutThroughPage = async (page: Page) => {
  await page.getByRole('button', { name: /^(?:odhlásit|sign out)$/iu }).click();
};

const plain = (text: string | null): string => (text ?? '').replaceAll(/\s+/gu, ' ').trim();
const textOf = async (locator: Locator): Promise<string> => {
  const text = await locator.textContent();
  return plain(text);
};
const screenText = async (page: Page): Promise<string> => {
  const text = await page.locator('main, body').first().textContent();
  return plain(text).slice(0, 700);
};

/** Every browser of the run, so that a spec that stopped half-way still ends the sessions it opened (the account holds five). */
const opened: BrowserContext[] = [];

const visitor = async (browser: Browser, storageState?: Awaited<ReturnType<BrowserContext['storageState']>>) => {
  const viewport = { height: 900, width: 1280 };
  const context = await browser.newContext(storageState === undefined ? { viewport } : { storageState, viewport });
  opened.push(context);
  return { context, page: await context.newPage() };
};

/** Signs in through the page; a refusal says what the page told the visitor. */
const signIn = async (page: Page, who: string, returnTo: string) => {
  try {
    await signInThroughPage(page, credentialsOf(who), returnTo);
    lastSignInAt = Clock.Clock.defaultValue().currentTimeMillisUnsafe();
  } catch (error) {
    const said = await screenText(page);
    throw new Error(`the sign-in of ${who} was not accepted; the page says: ${said}`, { cause: error });
  }
};

const signedOut = async (page: Page) => {
  await signOutThroughPage(page);
  await page.getByText(WORDS.cartEmpty).or(page.getByText(ENDED)).first().waitFor(SETTLE);
};

const isCartRead = (response: Response) =>
  /\/_bff\/carts\/current(?:\?|$)/u.test(response.url()) && response.request().method() === 'GET';

const isTransfer = (response: Response) =>
  new URL(response.url()).pathname === '/_bff/carts/current/transfer' && response.request().method() === 'POST';

const transferAnswer = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      outcome: Schema.Literals(['TRANSFERRED', 'KEPT_TARGET', 'NOTHING_TO_TRANSFER', 'CHOICE_REQUIRED']),
    }),
  ),
);

/** Observe the decision before any subsequent navigation can trigger another transfer probe. */
const expectDecision = async (page: Page, expected: 'KEPT_TARGET' | 'TRANSFERRED') => {
  const response = await page.waitForResponse(isTransfer, SETTLE);
  const decoded = transferAnswer(await response.text());
  const outcome = Result.isSuccess(decoded) ? decoded.success.outcome : 'INVALID';
  if (response.status() !== 200 || outcome !== expected) {
    throw new Error(`expected transfer ${expected}, received ${String(response.status())} ${outcome}`);
  }
};

/** Ends the session of the page the way a person does, so that the account keeps no session of a finished journey. */
const endSession = async (page: Page) => {
  const read = page.waitForResponse(isCartRead, SETTLE).catch(() => null);
  await page.goto(`${ORIGIN}/cart`);
  await read;
  const button = page.getByRole('button', { name: /^(?:odhlásit|sign out)$/iu });
  if (await button.isVisible()) {
    await signedOut(page);
  }
};

const finish = async (context: BrowserContext) => {
  try {
    const [page] = context.pages();
    if (page !== undefined) {
      await endSession(page);
    }
  } catch {
    // The context is already closed or its session already over.
  }
  await context.close().catch(() => {});
};

test.afterEach(async () => {
  lastSignInAt = null;
  await Promise.all(opened.splice(0).map(finish));
});

const isBffCart = (response: Response) => response.url().includes('/_bff/carts/current');
const isAddPost = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines') &&
  !/lines\/[^/?]+/u.test(response.url()) &&
  response.request().method() === 'POST';
const isChange = (response: Response) =>
  /\/_bff\/carts\/current\/lines\/[^/?]+/u.test(response.url()) &&
  ['PATCH', 'DELETE'].includes(response.request().method());

/** Every Cart request the page makes, as `METHOD path status`, and the answers of the writes. */
const watched = (page: Page) => {
  const calls: string[] = [];
  const bodies: string[] = [];
  page.on('response', (response) => {
    if (isBffCart(response)) {
      const path = new URL(response.url()).pathname.replace('/_bff', '');
      calls.push(`${response.request().method()} ${path} ${String(response.status())}`);
      if (response.request().method() !== 'GET') {
        void (async () => {
          try {
            bodies.push(await response.text());
          } catch {
            bodies.push('');
          }
        })();
      }
    }
  });
  return { bodies, calls };
};

const cartMarkers = (page: Page) =>
  [
    ['EMPTY', page.getByText(WORDS.cartEmpty)],
    ['FORBIDDEN', page.getByText(WORDS.cartForbidden)],
    ['UNAVAILABLE', page.getByText(WORDS.cartUnavailable)],
    ['LINES', page.getByRole('spinbutton', QUANTITY).first()],
  ] as const;

/** The Cart screen shows what its read answered: wait for that read (armed before the navigation that causes it). */
const settledCart = async (page: Page, read?: Promise<unknown>) => {
  await read;
  const markers = cartMarkers(page);
  await Promise.any(markers.map(async ([, marker]) => await marker.waitFor(SETTLE)));
  await page.locator(BUSY_OVER).first().waitFor(SETTLE);
  const shown = await Promise.all(
    markers.map(async ([state, marker]) => ({ state, visible: await marker.isVisible() })),
  );
  return { state: shown.find(({ visible }) => visible)?.state ?? 'UNAVAILABLE', text: await screenText(page) };
};

const cartState = async (page: Page) => {
  const read = page.waitForResponse(isCartRead, SETTLE);
  await page.goto(`${ORIGIN}/cart`);
  return await settledCart(page, read);
};

/** Signs in and lands on the Cart screen, whose read is the one waited for. */
const signedInToCart = async (page: Page, who = WHO) => {
  const read = page.waitForResponse(isCartRead, SETTLE);
  await signIn(page, who, '/cart');
  return await settledCart(page, read);
};

const OUTCOMES = [
  ['ADDED', WORDS.added],
  ['FORBIDDEN', WORDS.cartForbidden],
  ['REJECTED', WORDS.rejected],
  ['REJECTED', WORDS.notPurchasable],
  ['UNAVAILABLE', WORDS.unavailable],
  ['UNCERTAIN', WORDS.uncertain],
] as const;

/** The words the Add region settles on, as an outcome. */
const settledAdd = async (page: Page) => {
  const region = page.getByRole('region', { name: ADD_REGION });
  const marker = region.getByText(new RegExp(OUTCOMES.map(([, words]) => words.slice(0, 20)).join('|'), 'u'));
  await marker.first().waitFor(SETTLE);
  const shown = await textOf(region);
  const text = shown.replace(ADD_REGION, '').trim();
  return { state: OUTCOMES.find(([, words]) => text.includes(words))?.[0] ?? 'UNAVAILABLE', text };
};

/** One press of Add on the Product page: the answer the browser got, then the words the region settled on. */
const pressAdd = async (page: Page) => {
  const posted = page.waitForResponse(isAddPost, SETTLE);
  await page.getByRole('button', { name: ADD_REGION }).click();
  const response = await posted;
  const { state, text } = await settledAdd(page);
  return {
    operation: response.request().headers()['idempotency-key'] ?? '',
    state,
    status: response.status(),
    text,
  } as const;
};

const openProduct = async (page: Page) => {
  const response = await page.goto(`${ORIGIN}${PRODUCT}`);
  const status = response?.status() ?? 0;
  try {
    await page.getByRole('button', { name: ADD_REGION }).waitFor(SETTLE);
  } catch (error) {
    throw new Error(`the product page (${String(status)}) offered no add; it says: ${await screenText(page)}`, {
      cause: error,
    });
  }
  return String(status);
};

/** Signs in through the page, the way a person does, and lands on `returnTo`. */
const signedIn = async (browser: Browser, returnTo = '/', who = WHO) => {
  const seen = await visitor(browser);
  await signIn(seen.page, who, returnTo);
  if (returnTo === PRODUCT) {
    await openProduct(seen.page);
  }
  return seen;
};

/** Types a quantity into the first line's field and leaves it; the page's own answer to the change. */
const changeQuantity = async (page: Page, wanted: string) => {
  const field = page.getByRole('spinbutton', QUANTITY).first();
  // A field left at the value it holds sends nothing: ask for another one then.
  const held = await field.inputValue();
  const quantity = held === wanted ? String(Number(wanted) + 1) : wanted;
  await field.fill(quantity);
  const answered = page.waitForResponse(isChange, SETTLE);
  await page.keyboard.press('Tab');
  const response = await answered;
  await page.locator(BUSY_OVER).first().waitFor(SETTLE);
  // A refused change can leave the Cart screen without its field: that is what the visitor is told.
  const shown = await field.inputValue({ timeout: 3000 }).catch(() => 'gone');
  return { shown, status: String(response.status()) };
};

const removeFirstLine = async (page: Page) => {
  const answered = page.waitForResponse(isChange, SETTLE);
  await page
    .getByRole('button', { name: /Odebrat z košíku/u })
    .first()
    .click();
  const response = await answered;
  return String(response.status());
};

const customerCookie = async (context: BrowserContext) => {
  const cookies = await context.cookies(ORIGIN);
  const found = cookies.find(({ name }) => name === CUSTOMER_COOKIE);
  return found === undefined
    ? 'none'
    : `${found.httpOnly ? 'HttpOnly' : 'script-readable'} ${found.secure ? 'Secure' : 'not-Secure'} ${found.sameSite}`;
};

const quantityOf = async (page: Page) => await page.getByRole('spinbutton', QUANTITY).first().inputValue();

/** Sign in through the page, add the Product, read, change, reload, sign out, sign in again, return, remove. */
test('signin.lifecycle', async ({ browser }) => {
  const { context, page } = await visitor(browser);
  const s = new Map<string, string>();
  const seen = watched(page);
  s.set('signInCookieBefore', await customerCookie(context));
  await signIn(page, WHO, PRODUCT);
  const landed = new URL(page.url());
  s.set('landed', `${landed.pathname}${landed.search}`);
  s.set('signInCookie', await customerCookie(context));
  s.set('scriptSeesSession', String(await page.evaluate(() => document.cookie.includes('session'))));
  const html = await page.content();
  s.set('pageHasPassword', String(html.includes(credentialsOf(WHO).password)));
  s.set('pdpStatus', await openProduct(page));
  const add = await pressAdd(page);
  const cart = await cartState(page);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    s.set('afterAdd', cart.text);
    s.set('ready', String(await page.getByText(WORDS.ready).isVisible()));
    const proceed = page.getByRole('button', { exact: true, name: 'Pokračovat' });
    s.set('continueEnabled', String(await proceed.isEnabled()));
    await proceed.click();
    await page
      .getByText(new RegExp(`${WORDS.checkoutAllowed}|${WORDS.checkoutNotAllowed}`, 'u'))
      .first()
      .waitFor(SETTLE);
    s.set('afterContinue', await screenText(page));
    const changed = await changeQuantity(page, '3');
    s.set('quantityChanged', changed.shown);
    s.set('changeStatus', changed.status);
    await page.reload();
    await page.getByRole('spinbutton', QUANTITY).first().waitFor(SETTLE);
    s.set('quantityAfterReload', await quantityOf(page));
    await signedOut(page);
    s.set('cookieAfterSignOut', await customerCookie(context));
    const outCart = await cartState(page);
    s.set('cartSignedOut', outCart.state);
    s.set('cartSignedOutShowsLine', String(outCart.text.includes(FIXTURE)));
    const back = await signedInToCart(page);
    s.set('cartAfterSignInAgain', back.state);
    s.set('quantityAfterSignInAgain', back.state === 'LINES' ? await quantityOf(page) : '');
    s.set('removeStatus', await removeFirstLine(page));
    await page.getByText(WORDS.cartEmpty).waitFor(SETTLE);
    s.set('afterRemoval', 'EMPTY');
  }
  s.set('calls', seen.calls.join(' | '));
  s.set('writeBodies', seen.bodies.join(' | ').slice(0, 1500));
  await endSession(page);
  record('signin.lifecycle', { add, cart, steps: Object.fromEntries(s) });
  await context.close();
});

/** Two devices of one customer: both sign in through the page; the second restores the own Cart, a change shows on the first. */
test('signin.second-device', async ({ browser }) => {
  const s = new Map<string, string>();
  const first = await signedIn(browser, PRODUCT);
  const add = await pressAdd(first.page);
  const cart = await cartState(first.page);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    // Observe the redirect's own Cart read. Navigating to /cart again can cancel it mid-flight.
    const second = await visitor(browser);
    const there = await signedInToCart(second.page);
    s.set('secondDevice', there.state);
    s.set('secondShowsLine', String(there.text.includes('Částka')));
    s.set('secondScreen', there.text);
    const changed = await changeQuantity(second.page, '2');
    s.set('secondChange', changed.shown);
    await first.page.reload();
    await first.page.getByRole('spinbutton', QUANTITY).first().waitFor(SETTLE);
    s.set('firstSeesChange', await quantityOf(first.page));
    await signedOut(first.page);
    const stillThere = await cartState(second.page);
    s.set('secondAfterFirstSignedOut', stillThere.state);
    s.set('secondQuantityAfter', stillThere.state === 'LINES' ? await quantityOf(second.page) : '');
    await endSession(second.page);
    await second.context.close();
  }
  record('signin.second-device', { add, cart, steps: Object.fromEntries(s) });
  await first.context.close();
});

/** The same session on a second device (copied state), then the first device signs out: the session is over at the owner. */
test('signin.old-session', async ({ browser }) => {
  const s = new Map<string, string>();
  const first = await signedIn(browser, PRODUCT);
  const add = await pressAdd(first.page);
  const cart = await cartState(first.page);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    const state = await first.context.storageState();
    const copy = await visitor(browser, state);
    const before = await cartState(copy.page);
    s.set('copyBefore', before.state);
    await signedOut(first.page);
    // The first thing the copy does with its old session is a write, so that nothing forgets the session before it.
    const seen = watched(copy.page);
    await openProduct(copy.page);
    const retried = await pressAdd(copy.page);
    s.set('copyAdd', `${retried.state} ${String(retried.status)}`);
    s.set('copyAddText', retried.text);
    s.set('copyCookieAfterAdd', await customerCookie(copy.context));
    const after = await cartState(copy.page);
    s.set('copyAfter', after.state);
    s.set('copyAfterShowsLine', String(after.text.includes(FIXTURE)));
    s.set('copyScreen', after.text);
    s.set('copyCalls', seen.calls.join(' | '));
    await copy.context.close();
  }
  record('signin.old-session', { add, cart, steps: Object.fromEntries(s) });
  await first.context.close();
});

/** An old tab of the same browser keeps its page while another tab signs out: its next change is refused, nothing is written. */
test('signin.old-tab', async ({ browser }) => {
  const s = new Map<string, string>();
  const first = await signedIn(browser, PRODUCT);
  const add = await pressAdd(first.page);
  const cart = await cartState(first.page);
  if (add.state === 'ADDED' && cart.state === 'LINES') {
    const tab = await first.context.newPage();
    await tab.goto(`${ORIGIN}/cart`);
    await signedOut(tab);
    const seen = watched(first.page);
    await first.page.getByRole('spinbutton', QUANTITY).first().fill('99');
    const answered = first.page.waitForResponse(isChange, { timeout: 8000 }).catch(() => null);
    await first.page.keyboard.press('Tab');
    const response = await answered;
    s.set('oldTabChangeStatus', response === null ? 'none' : String(response.status()));
    await first.page.locator(BUSY_OVER).first().waitFor(SETTLE);
    s.set('oldTabScreen', await screenText(first.page));
    s.set('oldTabCalls', seen.calls.join(' | '));
    s.set('oldTabBodies', seen.bodies.join(' | ').slice(0, 600));
    await endSession(first.page);
  }
  record('signin.old-tab', { add, cart, steps: Object.fromEntries(s) });
  await first.context.close();
});

/** Reads only: sign in, read the Cart, reload, sign out, sign in again, read: nothing is written. */
test('signin.reads-only', async ({ browser }) => {
  const s = new Map<string, string>();
  const { context, page } = await visitor(browser);
  const first = await signedInToCart(page);
  s.set('first', first.state);
  await page.reload();
  const reloaded = await settledCart(page);
  s.set('reloaded', reloaded.state);
  await signedOut(page);
  const again = await signedInToCart(page);
  s.set('again', again.state);
  await endSession(page);
  record('signin.reads-only', { steps: Object.fromEntries(s) });
  await context.close();
});

/**
 * What the signed-in customer can do with the rights it holds now (one phase of the rights matrix): read the Cart, add,
 * change and remove; every request the page made and what the answers to the writes said. `ONTOS_CART_SIGNIN_WHO` names the account.
 */
test('retail.exercise', async ({ browser }) => {
  const s = new Map<string, string>();
  const { context, page } = await visitor(browser);
  const seen = watched(page);
  await signIn(page, WHO, '/');
  s.set('signedIn', String((await customerCookie(context)) !== 'none'));
  const before = await cartState(page);
  s.set('read', before.state);
  s.set('readScreen', before.text);
  await openProduct(page);
  const add = await pressAdd(page);
  s.set('addBodies', seen.bodies.join(' | ').slice(0, 800));
  const after = await cartState(page);
  s.set('readAfterAdd', after.state);
  s.set('readAfterAddScreen', after.text);
  if (after.state === 'LINES') {
    const current = Number(await quantityOf(page));
    const changed = await changeQuantity(page, String(current + 1));
    s.set('change', changed.status);
    if (!KEEP) {
      s.set('removeStatus', await removeFirstLine(page));
    }
  }
  s.set('calls', seen.calls.join(' | '));
  s.set('bodies', seen.bodies.join(' | ').slice(0, 1500));
  await endSession(page);
  record('retail.exercise', { add, cart: after, steps: Object.fromEntries(s) });
  await context.close();
});

/**
 * The revocation between a write and its reply: the add is applied and its reply is lost, the Effect side removes the
 * right through the owner's Action just before the repeat reaches D24, and the page presses “Zopakovat přidání”.
 */
test('retail.lost-reply-revoked', async ({ browser }) => {
  const s = new Map<string, string>();
  const { context, page } = await visitor(browser);
  const seen = watched(page);
  await signIn(page, WHO, PRODUCT);
  await page.getByRole('button', { name: ADD_REGION }).waitFor(SETTLE);
  const add = await pressAdd(page);
  const facts: Facts = { add, steps: {} };
  let retry: Awaited<ReturnType<typeof pressAdd>> | null = null;
  if (add.state === 'UNCERTAIN') {
    const posted = page.waitForResponse(isAddPost, SETTLE);
    await page.getByRole('button', { name: WORDS.retry }).click();
    const response = await posted;
    const settled = await settledAdd(page);
    retry = {
      operation: response.request().headers()['idempotency-key'] ?? '',
      state: settled.state,
      status: response.status(),
      text: settled.text,
    };
  }
  s.set('calls', seen.calls.join(' | '));
  s.set('bodies', seen.bodies.join(' | ').slice(0, 900));
  await endSession(page);
  const steps = Object.fromEntries(s);
  record('retail.lost-reply-revoked', retry === null ? { ...facts, steps } : { ...facts, retry, steps });
  await context.close();
});

/** A Guest adds, signs in with an account and returns to the Cart: the Cart's own states of the choice. */
test('retail.guest-to-retail', async ({ browser }) => {
  const s = new Map<string, string>();
  const { context, page } = await visitor(browser);
  const seen = watched(page);
  await openProduct(page);
  const add = await pressAdd(page);
  const guestCart = await cartState(page);
  s.set('guestCart', guestCart.text);
  s.set('guestState', guestCart.state);
  const transferAsked = page.waitForResponse(isTransfer, SETTLE);
  const cartOpened = page.waitForResponse(isCartRead, SETTLE);
  await signIn(page, WHO, '/cart');
  await cartOpened;
  await transferAsked.catch(() => null);
  const title = page.getByText('Váš košík z doby před přihlášením');
  const useGuest = page.getByRole('button', { name: /Použít košík z doby před přihlášením/u });
  const keepRetail = page.getByRole('button', { name: /Ponechat košík na mém účtu/u });
  const choice = nodeProcess.env['ONTOS_CART_SIGNIN_CHOICE'] ?? '';
  const transferred = page.getByText('Košík z doby před přihlášením je nyní váš košík.', { exact: true });
  await (choice === '' ? transferred : title).waitFor(SETTLE);
  s.set('afterSignIn', await screenText(page));
  s.set('choiceOffered', String((await useGuest.isVisible()) && (await keepRetail.isVisible())));
  if (choice !== '') {
    const guest = choice === 'guest';
    const kept = page.getByText('Váš košík na účtu zůstal zachován.', { exact: true });
    await Promise.all([
      expectDecision(page, guest ? 'TRANSFERRED' : 'KEPT_TARGET'),
      (guest ? transferred : kept).waitFor(SETTLE),
      (guest ? useGuest : keepRetail).click(),
    ]);
    s.set('afterChoice', await screenText(page));
  }
  // The notice acknowledges the write. Let the independent read finish before testing a fresh navigation.
  await page.locator(BUSY_OVER).first().waitFor(SETTLE);
  await expect(page.getByRole('spinbutton', QUANTITY).first()).toBeVisible();
  const final = await cartState(page);
  s.set('finalState', final.state);
  s.set('finalScreen', final.text);
  s.set('calls', seen.calls.join(' | '));
  s.set('bodies', seen.bodies.join(' | ').slice(0, 1200));
  await endSession(page);
  record('retail.guest-to-retail', { add, cart: final, steps: Object.fromEntries(s) });
  await context.close();
});

/** A visitor who signs in with an account that holds no Cart role (or lost it): the sign-in works, the Cart does not. */
test('retail.empty-account', async ({ browser }) => {
  const s = new Map<string, string>();
  const { context, page } = await visitor(browser);
  const seen = watched(page);
  await signIn(page, WHO, PRODUCT);
  s.set('signedIn', String((await customerCookie(context)) !== 'none'));
  await page.getByRole('button', { name: ADD_REGION }).waitFor(SETTLE);
  const add = await pressAdd(page);
  const cart = await cartState(page);
  s.set('calls', seen.calls.join(' | '));
  s.set('bodies', seen.bodies.join(' | ').slice(0, 900));
  await endSession(page);
  record('retail.empty-account', { add, cart, steps: Object.fromEntries(s) });
  await context.close();
});
