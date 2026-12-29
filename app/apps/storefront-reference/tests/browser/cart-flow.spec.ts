import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { PageView } from '@app/storefront-foundation/render/view';
import { Option } from 'effect';
import { build } from 'esbuild';

import { answerCartBff } from '../../src/bff/cart-bff.ts';

import { productView } from '../support/page-fixtures.ts';
import {
  ACCEPTED_VOUCHER_CODE,
  APP_TOKEN,
  cartWorld,
  HOST,
  MARKET,
  newOwner,
  ORIGIN,
  SCRIPTED_VOUCHER_ID,
  SELLER,
  SUBJECT,
} from './cart-flow-world.ts';
import type { Owner } from './cart-flow-world.ts';

/*
 * The Cart flows in a real browser (#1975, #1974). The page is the application's own: the real Cart page and the real
 * Product page, in the real ui-kit styles. What answers the browser at `/_bff/...` is the application's own backend code
 * (`answerCartBff`, the foundation's relay, token provider and limits), run in this process over a scripted Storefront API
 * (`cart-flow-world.ts`). So these tests prove what the browser and the backend do with the owners' answers, one request
 * per decision, and nothing about an owner deciding well. A screen reader is not run: what is checked of announcements is
 * the live regions in the DOM.
 */
const require = createRequire(import.meta.url);
const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
const VARIANT = '0198c000-0000-7000-8000-0000000000f2';
const UNIT = '0198c000-0000-7000-8000-0000000000f3';
const GUEST_COOKIE = '__Host-ontos-guest';
const CUSTOMER_COOKIE = '__Host-ontos-session';
const GUEST_REFERENCE = 'ccc:guest-session:0198c000-0000-7000-8000-0000000000c1';
const CUSTOMER_SESSION = 'customer-session-value-1234';

const client = await build({
  bundle: true,
  entryPoints: [fileURLToPath(new URL('cart-flow-client.tsx', import.meta.url))],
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

const product = (): PageView => {
  const base = productView();
  const { product: shown } = base;
  return {
    ...base,
    product:
      shown === undefined
        ? undefined
        : {
            ...shown,
            preselectedVariantId: VARIANT,
            productId: PRODUCT,
            purchase: {
              availability: { kind: 'INDETERMINATE' },
              price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' },
              quantity: '1',
              scope: shown.purchaseScope,
              unitId: UNIT,
              variantId: VARIANT,
            },
            variants: [{ id: VARIANT, label: 'Velké', unitId: UNIT, unitLabel: 'ks' }],
          },
  };
};

const SCRIPT_END = '</script>';

const documentOf = (screen: 'cart' | 'product') => {
  const view = JSON.stringify(product()).replaceAll('<', String.raw`\u003c`);
  return [
    '<!doctype html><html lang="cs"><head><meta charset="utf-8"/><title>cart</title>',
    '<link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/></head>',
    `<body data-screen="${screen}"><div id="root"></div>`,
    `<script id="view" type="application/json">${view}${SCRIPT_END}`,
    `<script src="/client.js">${SCRIPT_END}</body></html>`,
  ].join('');
};

/** The cookie a `Set-Cookie` of the backend states, as the browser would keep it for the rest of the test. */
const kept = (setCookie: string) => {
  const [pair = '', ...attributes] = setCookie.split(';').map((part) => part.trim());
  const flags = new Set(attributes.map((attribute) => attribute.toLowerCase()));
  const separator = pair.indexOf('=');
  return {
    domain: HOST,
    httpOnly: flags.has('httponly'),
    name: pair.slice(0, separator),
    path: '/',
    sameSite: 'Lax' as const,
    secure: flags.has('secure'),
    value: pair.slice(separator + 1),
  };
};

const serve = async (page: Page, owner: Owner = newOwner()) => {
  const world = cartWorld(owner);
  const context = page.context();
  await context.addCookies([{ domain: HOST, name: 'ontos-market', path: '/', value: `${MARKET}:${SELLER}` }]);
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const file = files.get(url.pathname);
    if (file !== undefined) {
      await route.fulfill({ body: file.body, contentType: file.type });
    } else if (url.pathname.startsWith('/_bff/')) {
      const cookies = await context.cookies(ORIGIN);
      const headers = new Headers(request.headers());
      headers.set('cookie', cookies.map(({ name, value }) => `${name}=${value}`).join('; '));
      headers.set('host', HOST);
      const answered = await world.runtime.runPromise(
        answerCartBff(new Request(request.url(), { body: request.postData(), headers, method: request.method() })),
      );
      if (Option.isNone(answered)) {
        await route.fulfill({ status: 404 });
        return;
      }
      const response = answered.value;
      const stored = response.headers.getSetCookie();
      // An answer that comes after the test ended has no browser left to keep a cookie in or to be told anything.
      if (page.isClosed()) {
        return;
      }
      await context.addCookies(stored.map(kept)).catch(() => {});
      const sent = Object.fromEntries([...response.headers].filter(([name]) => name !== 'set-cookie'));
      await route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: sent, status: response.status });
    } else {
      await route.fulfill({
        body: documentOf(url.pathname === '/cart' ? 'cart' : 'product'),
        contentType: 'text/html; charset=utf-8',
      });
    }
  });
  return { apiCalls: world.apiCalls, owner, transferCalls: world.transferCalls };
};

/** A Cart the scripted owner already holds: one line of 3 pieces at the owner's unit price. */
const seeded = (): Owner => {
  const owner = newOwner();
  owner.cartOpened = true;
  owner.revision = 3;
  owner.lines = [
    {
      amount: '3',
      lineId: '0198c000-0000-7000-8000-0000000000e1',
      productId: PRODUCT,
      unitId: UNIT,
      variantId: VARIANT,
    },
  ];
  return owner;
};

/** A signed-in customer with no Guest session. */
const signedIn = async (page: Page) => {
  await page.context().addCookies([
    {
      domain: HOST,
      httpOnly: true,
      name: CUSTOMER_COOKIE,
      path: '/',
      sameSite: 'Lax',
      secure: true,
      value: CUSTOMER_SESSION,
    },
  ]);
};

test.beforeEach(({ browserName: _browser }, testInfo) => {
  test.skip(testInfo.project.name === 'no-javascript', 'the Cart is a client island: it needs JavaScript');
});

test('a Guest adds from the Product page with the keyboard: one request to the API, the Guest reference stays with the backend', async ({
  page,
}) => {
  const world = await serve(page);
  await page.goto(`${ORIGIN}/`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Přidáno do košíku.')).toBeVisible();
  const calls = world.apiCalls();
  expect(calls.map(({ method, url }) => `${method} ${url.pathname.replace(/^.*\/storefront\/v1/u, '')}`)).toEqual([
    'POST /carts/current/lines',
  ]);
  expect(calls[0]?.headers['idempotency-key']).toMatch(/^[\da-f]{32}$/u);
  expect(calls[0]?.url.searchParams.get('marketId')).toBe(MARKET);
  const cookies = await page.context().cookies(ORIGIN);
  expect(cookies.find(({ name }) => name === GUEST_COOKIE)?.httpOnly).toBe(true);
  // Nothing the page's script or its markup can read holds the Guest reference or the application's token.
  const visible = JSON.stringify([
    await page.evaluate(() => document.cookie),
    await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage))),
    await page.content(),
  ]);
  expect(visible).not.toContain(world.owner.guestRef ?? 'no-guest-reference');
  expect(visible).not.toContain(APP_TOKEN);
  expect(visible).not.toContain('guest-session');
  // The Cart then opens as that Guest, named from what the Product page remembered.
  await page.getByRole('link', { name: 'Zobrazit košík' }).click();
  await expect(page.getByText('Kladivo').first()).toBeVisible();
  expect(world.apiCalls().at(-1)?.headers['ontos-guest-session']).toBe(world.owner.guestRef);
});

test('a refused addition is said in its own words and creates nothing; the first refusal makes no Cart', async ({
  page,
}) => {
  const owner = newOwner();
  owner.rejectAdd = true;
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  await expect(page.getByText('Produkt se nepodařilo přidat. Košík zůstal, jak byl.')).toBeVisible();
  expect(owner.cartOpened).toBe(false);
  const stored = await page.context().cookies(ORIGIN);
  expect(stored.some(({ name }) => name === GUEST_COOKIE)).toBe(false);
  expect(world.apiCalls()).toHaveLength(1);
});

const NOT_PURCHASABLE = 'Produkt nelze ve vašem nákupním kontextu koupit, proto nebyl přidán.';

test('a Variant the owner refuses for this purchase is said to be unbuyable, for a Guest: no Cart, no repeat, never "cannot be changed now"', async ({
  page,
}) => {
  const owner = newOwner();
  owner.rejectAddNotPurchasable = true;
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  await expect(page.getByText(NOT_PURCHASABLE)).toBeVisible();
  await expect(page.getByText('Košík teď nelze změnit.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Zopakovat přidání' })).toHaveCount(0);
  expect(owner.cartOpened).toBe(false);
  expect(world.apiCalls()).toHaveLength(1);
  const stored = await page.context().cookies(ORIGIN);
  expect(stored.some(({ name }) => name === GUEST_COOKIE)).toBe(false);
});

test('a Variant the owner refuses for this purchase is said to be unbuyable, for a signed-in customer too', async ({
  page,
}) => {
  const owner = newOwner();
  owner.rejectAddNotPurchasable = true;
  const world = await serve(page, owner);
  await signedIn(page);
  await page.goto(`${ORIGIN}/`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  await expect(page.getByText(NOT_PURCHASABLE)).toBeVisible();
  expect(owner.cartOpened).toBe(false);
  expect(world.apiCalls()[0]?.headers['ontos-customer-session']).toBe(CUSTOMER_SESSION);
});

test('an add whose answer was lost is repeated with the very same key and applied once', async ({ page }) => {
  const owner = newOwner();
  owner.loseNextWrite = true;
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  await expect(page.getByText(/Nepodařilo se potvrdit, zda se produkt přidal/u)).toBeVisible();
  await page.getByRole('button', { name: 'Zopakovat přidání' }).click();
  await expect(page.getByText('Přidáno do košíku.')).toBeVisible();
  const adds = world.apiCalls().filter(({ method }) => method === 'POST');
  expect(adds).toHaveLength(2);
  expect(adds[0]?.headers['idempotency-key']).toBe(adds[1]?.headers['idempotency-key']);
  expect(owner.applied).toBe(1);
});

test('the Cart of a pure Guest asks the API for no transfer: there is nothing to move and no 401 to ignore', async ({
  page,
}) => {
  const owner = seeded();
  const world = await serve(page, owner);
  await page.context().addCookies([
    {
      domain: HOST,
      httpOnly: true,
      name: GUEST_COOKIE,
      path: '/',
      sameSite: 'Lax',
      secure: true,
      value: encodeURIComponent(GUEST_REFERENCE),
    },
  ]);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeEnabled();
  expect(world.transferCalls()).toHaveLength(0);
});

test('an owner that does not answer is never an empty Cart: the Cart says it cannot be changed now and shows no line', async ({
  page,
}) => {
  const owner = seeded();
  owner.outage = true;
  await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByText('Košík teď nelze načíst ani změnit. Nic se nezměnilo.')).toBeVisible();
  await expect(page.getByText('Košík je prázdný. Přidejte produkt.')).toHaveCount(0);
  await expect(page.getByRole('spinbutton')).toHaveCount(0);
});

test('a quantity is committed from the keyboard as one change at the shown revision, then read as a request of its own', async ({
  page,
}) => {
  const world = await serve(page, seeded());
  await page.goto(`${ORIGIN}/cart`);
  const field = page.getByRole('spinbutton', { name: /Množství/u });
  await expect(field).toHaveValue('3');
  await field.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('5');
  expect(world.apiCalls()).toHaveLength(1);
  await page.keyboard.press('Tab');
  await expect.poll(() => world.apiCalls().map(({ method }) => method)).toEqual(['GET', 'PATCH', 'GET']);
  await expect(field).toHaveValue('5');
  const [, patch] = world.apiCalls();
  expect(patch?.headers['if-match']).toBe('"3"');
  expect(patch?.headers['idempotency-key']).toMatch(/^[\da-f]{32}$/u);
  expect(world.owner.applied).toBe(1);
});

test('Remove empties the Cart on a 204 and the Cart that is then shown is the owner’s, empty', async ({ page }) => {
  const world = await serve(page, seeded());
  await page.goto(`${ORIGIN}/cart`);
  await page
    .getByRole('button', { name: /Odebrat z košíku/u })
    .first()
    .click();
  await expect(page.getByText('Košík je prázdný. Přidejte produkt.')).toBeVisible();
  expect(world.apiCalls().map(({ method }) => method)).toEqual(['GET', 'DELETE', 'GET']);
});

for (const [price, said] of [
  [90, /Cena klesla z .* na .*/u],
  [110, /Cena vzrostla z .* na .*/u],
] as const) {
  test(`a price that went ${price < 100 ? 'down' : 'up'} is told in its direction and accepted only by the customer, then the Cart may go on`, async ({
    page,
  }) => {
    const owner = seeded();
    const world = await serve(page, owner);
    await page.goto(`${ORIGIN}/cart`);
    await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeEnabled();
    // The owners propose a new price between what is shown and the next read.
    owner.price = price;
    await page.getByRole('button', { name: 'Odebrat voucher z košíku' }).click();
    await expect(page.getByText(said)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeDisabled();
    expect(world.apiCalls().filter(({ url }) => url.pathname.endsWith('/price-confirmation'))).toHaveLength(0);
    await page.getByRole('button', { name: /Přijmout cenu/u }).click();
    await expect(page.getByText('Košík je připraven k pokračování.')).toBeVisible();
    const confirmation = world.apiCalls().find(({ url }) => url.pathname.endsWith('/price-confirmation'));
    expect(JSON.parse(confirmation?.body ?? '{}')).toEqual({ termsRef: `terms-${price}` });
    await page.getByRole('button', { name: 'Pokračovat' }).click();
    await expect(page.getByText('Košík je připravený k dokončení nákupu.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Pokračovat k dokončení nákupu' })).toHaveAttribute(
      'href',
      '/checkout',
    );
  });
}

test('a price that changed again before it was accepted is not accepted: the old confirmation does not cover it', async ({
  page,
}) => {
  const owner = seeded();
  await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeEnabled();
  owner.price = 90;
  await page.getByRole('button', { name: 'Odebrat voucher z košíku' }).click();
  await expect(page.getByRole('button', { name: /Přijmout cenu/u })).toBeVisible();
  owner.price = 95;
  await page.getByRole('button', { name: /Přijmout cenu/u }).click();
  await expect(page.getByText(/nepřijal/u).first()).toBeVisible();
  expect(owner.confirmedPrice).toBe(100);
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeDisabled();
});

test('a change whose answer was lost is repeated with the very same key and applied once', async ({ page }) => {
  const owner = seeded();
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeEnabled();
  owner.loseNextWrite = true;
  await page
    .getByRole('button', { name: /Odebrat z košíku/u })
    .first()
    .click();
  await expect(page.getByText(/Nepodařilo se potvrdit, zda se poslední změna uložila/u).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeDisabled();
  await page.getByRole('button', { name: 'Zopakovat změnu' }).click();
  await expect(page.getByText('Košík je prázdný. Přidejte produkt.')).toBeVisible();
  const removals = world.apiCalls().filter(({ method }) => method === 'DELETE');
  expect(removals).toHaveLength(2);
  expect(removals[0]?.headers['idempotency-key']).toBe(removals[1]?.headers['idempotency-key']);
  expect(owner.applied).toBe(1);
});

test('a stale revision changes nothing: the page reads the current Cart itself, says it changed and keeps the intent visible', async ({
  page,
}) => {
  const owner = seeded();
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeEnabled();
  // Another tab changed the Cart.
  owner.revision += 1;
  await page
    .getByRole('button', { name: /Odebrat z košíku/u })
    .first()
    .click();
  // The page reads the current Cart itself, says it changed and keeps what the visitor meant to do on screen.
  await expect(page.getByText(/Košík se mezitím změnil jinde a byl znovu načten/u)).toBeVisible();
  await expect(page.getByText(/Chtěli jste odebrat: Položka košíku/u)).toBeVisible();
  await expect(page.getByRole('button', { name: /Odebrat z košíku/u }).first()).toBeVisible();
  expect(owner.applied).toBe(0);
  expect(world.apiCalls().map(({ method }) => method)).toEqual(['GET', 'DELETE', 'GET']);
  // Each message sits in one live region and none sits in another.
  const live = await page.evaluate(() => {
    const selector = '[role="alert"], [role="status"], [aria-live]';
    const regions = [...document.querySelectorAll(selector)];
    return {
      announced: regions.map((region) => (region.textContent ?? '').trim()).filter((text) => text !== ''),
      nested: regions.filter((region) => region.parentElement?.closest(selector) !== null).length,
    };
  });
  expect(new Set(live.announced).size).toBe(live.announced.length);
  expect(live.nested).toBe(0);
  expect(live.announced.some((text) => text.includes('byl znovu načten'))).toBe(true);
});

test('a person who holds several subjects chooses one from the keyboard, and the Cart is read for that subject only', async ({
  page,
}) => {
  const owner = seeded();
  owner.requireSubject = true;
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByText(/Máte více nákupních subjektů/u).first()).toBeVisible();
  expect(world.apiCalls().every(({ url }) => !url.searchParams.has('subject') || url.pathname.endsWith('/me'))).toBe(
    true,
  );
  const choice = page.getByRole('button', { name: /Nakupovat jako/u });
  await choice.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /Odebrat z košíku/u }).first()).toBeVisible();
  expect(world.apiCalls().at(-1)?.url.searchParams.get('subject')).toBe(SUBJECT);
});

test('a visitor types a voucher code once, it reaches the API as one request of one intent, and a refused code says one thing', async ({
  page,
}) => {
  const owner = seeded();
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  const field = page.getByLabel('Kód voucheru');
  const apply = page.getByRole('button', { name: 'Použít voucher' });
  await expect(apply).toBeDisabled();
  // A code the owner does not take, whatever the reason: one answer, the Cart as it was, and no code on the page.
  await field.fill('NEZNAMY-KOD');
  await apply.click();
  await expect(page.getByText(/Kód se nepodařilo přijmout/u)).toBeVisible();
  await expect(page.getByRole('button', { name: /Odebrat z košíku/u }).first()).toBeVisible();
  expect(owner.heldVoucher).toBeNull();
  await expect(page.getByText('NEZNAMY-KOD')).toHaveCount(0);
  // The code the owner identifies is held as an identity, and the field is empty again.
  await field.fill(` ${ACCEPTED_VOUCHER_CODE} `);
  await apply.click();
  await expect.poll(() => owner.heldVoucher).toBe(SCRIPTED_VOUCHER_ID);
  await expect(field).toHaveValue('');
  await expect(page.getByText(/Kód se nepodařilo přijmout/u)).toHaveCount(0);
  // One request per decision: the typed code left in the body of those two requests and in no address or later request.
  const typed = world.apiCalls().filter(({ body }) => body.includes('ENTER_VOUCHER_CODE'));
  expect(typed.map(({ method, url }) => `${method} ${url.pathname.replace(/^.*\/storefront\/v1/u, '')}`)).toStrictEqual(
    ['POST /carts/current/choices', 'POST /carts/current/choices'],
  );
  expect(JSON.parse(typed[1]?.body ?? '{}')).toStrictEqual({
    kind: 'ENTER_VOUCHER_CODE',
    target: { kind: 'CART' },
    voucherCode: ACCEPTED_VOUCHER_CODE,
  });
  expect(world.apiCalls().filter(({ url }) => url.href.includes(ACCEPTED_VOUCHER_CODE))).toHaveLength(0);
  expect(world.apiCalls().filter(({ body }) => body.includes(ACCEPTED_VOUCHER_CODE))).toHaveLength(1);
  // The page keeps it nowhere: not in its address, its storage or its markup.
  expect(page.url()).not.toContain(ACCEPTED_VOUCHER_CODE);
  const holding = await page.evaluate(
    () => JSON.stringify([localStorage, sessionStorage, document.cookie]) + document.documentElement.outerHTML,
  );
  expect(holding).not.toContain('JARO-2027');
});

test('a repeated order is offered only for an Order the page was opened for, and no Order can be typed', async ({
  page,
}) => {
  const world = await serve(page, seeded());
  await page.goto(`${ORIGIN}/cart`);
  // No Order is offered by this address: there is nothing to repeat, and no field to type one into but the voucher's.
  await expect(page.getByRole('button', { name: /Opakovat|Nahradit/u })).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toHaveCount(1);
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByLabel('Kód voucheru')).toBeVisible();
  await expect(
    page.getByText('Objednávku, kterou chcete opakovat, otevřete z historie svých objednávek.'),
  ).toBeVisible();
  // The page's own first asks have been answered before the test ends, so none is answered into a closed context.
  await expect.poll(() => world.apiCalls().length).toBeGreaterThan(0);
});

test('each message of the Cart sits in exactly one live region, and no live region sits in another', async ({
  page,
}) => {
  const owner = seeded();
  await serve(page, owner);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('button', { name: 'Pokračovat' })).toBeEnabled();
  owner.price = 90;
  await page.getByRole('button', { name: 'Odebrat voucher z košíku' }).click();
  await expect(page.getByRole('button', { name: /Přijmout cenu/u })).toBeVisible();
  const live = await page.evaluate(() => {
    const selector = '[role="alert"], [role="status"], [aria-live]';
    const regions = [...document.querySelectorAll(selector)];
    return {
      announced: regions.map((region) => (region.textContent ?? '').trim()).filter((text) => text !== ''),
      nested: regions.filter((region) => region.parentElement?.closest(selector) !== null).length,
    };
  });
  expect(new Set(live.announced).size, 'a text is in two regions').toBe(live.announced.length);
  expect(live.nested, 'a live region inside a live region').toBe(0);
});

/** A visitor who signed in while holding a Guest Cart: the customer's session and the Guest reference, both HttpOnly. */
const signedInWithGuest = async (page: Page) => {
  await page.context().addCookies([
    {
      domain: HOST,
      httpOnly: true,
      name: CUSTOMER_COOKIE,
      path: '/',
      sameSite: 'Lax',
      secure: true,
      value: CUSTOMER_SESSION,
    },
    {
      domain: HOST,
      httpOnly: true,
      name: GUEST_COOKIE,
      path: '/',
      sameSite: 'Lax',
      secure: true,
      value: encodeURIComponent(GUEST_REFERENCE),
    },
  ]);
};

const guestLine = {
  amount: '2',
  lineId: '0198c000-0000-7000-8000-0000000000e2',
  productId: PRODUCT,
  unitId: UNIT,
  variantId: VARIANT,
};

test('two Carts that both hold content are named and the customer chooses from the keyboard; nothing is merged (#1934, #1975)', async ({
  page,
}) => {
  const owner = seeded();
  owner.transfer.guestLines = [guestLine];
  const world = await serve(page, owner);
  await signedInWithGuest(page);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('heading', { name: 'Váš košík z doby před přihlášením' })).toBeVisible();
  // Asking moved nothing: the customer's own Cart is still the one on screen, and one ask reached the API with both authorities.
  await expect(page.getByRole('spinbutton')).toHaveCount(1);
  expect(world.transferCalls()).toHaveLength(1);
  expect(world.transferCalls()[0]?.headers['ontos-customer-session']).toBe(CUSTOMER_SESSION);
  expect(world.transferCalls()[0]?.headers['ontos-guest-session']).toBe(GUEST_REFERENCE);
  expect(owner.transfer.asked).toEqual([{ choice: null, customerHeld: true, guestHeld: true }]);
  expect(owner.lines).toHaveLength(1);
  // Nothing the page's script or its markup can read holds either session.
  const visible = JSON.stringify([await page.evaluate(() => document.cookie), await page.content()]);
  expect(visible).not.toContain(CUSTOMER_SESSION);
  expect(visible).not.toContain('guest-session:');
  // The choice is one request with its own key, made from the keyboard, and the Cart it leaves is read as a request of its own.
  await page.getByRole('button', { name: 'Použít košík z doby před přihlášením' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Košík z doby před přihlášením je nyní váš košík.')).toBeVisible();
  await expect(page.getByRole('region', { exact: true, name: 'Váš košík' })).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('spinbutton')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Váš košík z doby před přihlášením' })).toHaveCount(0);
  const asks = world.transferCalls();
  expect(asks).toHaveLength(2);
  expect(JSON.parse(asks[1]?.body ?? '')).toEqual({ choice: 'USE_GUEST' });
  expect(asks[1]?.headers['idempotency-key']).toMatch(/^[\da-f]{32}$/u);
  expect(asks[1]?.headers['idempotency-key']).not.toBe(asks[0]?.headers['idempotency-key']);
  expect(owner.lines.map(({ lineId }) => lineId)).toEqual([guestLine.lineId]);
  expect(world.apiCalls().map(({ method }) => method)).toEqual(['GET', 'GET']);
});

test('keeping the customer Cart is its own choice, and a lost answer of the choice is repeated with the same key, applied once', async ({
  page,
}) => {
  const owner = seeded();
  owner.transfer.guestLines = [guestLine];
  const world = await serve(page, owner);
  await signedInWithGuest(page);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByRole('button', { name: 'Ponechat košík na mém účtu' })).toBeVisible();
  owner.loseNextTransferChoice = true;
  await page.getByRole('button', { name: 'Ponechat košík na mém účtu' }).click();
  await page.getByRole('button', { name: 'Zopakovat změnu' }).click();
  await expect(page.getByText('Váš košík na účtu zůstal zachován.')).toBeVisible();
  const asks = world.transferCalls().filter(({ body }) => body.includes('KEEP_RETAIL'));
  expect(asks).toHaveLength(2);
  expect(asks[0]?.headers['idempotency-key']).toBe(asks[1]?.headers['idempotency-key']);
  // The customer's Cart is the one that stayed, and the owner kept it as it was.
  expect(owner.lines).toHaveLength(1);
  expect(owner.lines[0]?.lineId).not.toBe(guestLine.lineId);
});

test('a Guest Cart is moved without a question when the customer has no content, and says so', async ({ page }) => {
  const owner = newOwner();
  owner.transfer.guestLines = [guestLine];
  await serve(page, owner);
  await signedInWithGuest(page);
  await page.goto(`${ORIGIN}/cart`);
  await expect(page.getByText('Košík z doby před přihlášením je nyní váš košík.')).toBeVisible();
  await expect(page.getByRole('spinbutton')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Váš košík z doby před přihlášením' })).toHaveCount(0);
});

const repeatButton = (page: Page) => page.getByRole('button', { name: 'Nahradit můj košík tímto opakováním' });
const callsOf = (world: Awaited<ReturnType<typeof serve>>) =>
  world.apiCalls().map(({ method, url }) => `${method} ${url.pathname.replace(/^.*\/storefront\/v1/u, '')}`);

test('a customer repeats an Order from the Cart screen: pressing the button that says it replaces the Cart is the confirmation, then one request and one result per line', async ({
  page,
}) => {
  const owner = seeded();
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart?repeat=order-1`);
  // The customer holds a Cart with lines: the button itself says it replaces that Cart, and pressing it confirms exactly it.
  await repeatButton(page).click();
  await expect(page.getByText('Z vaší objednávky vznikl nový košík.')).toBeVisible();
  await expect(page.getByText('Přidáno do košíku.')).toBeVisible();
  await expect(page.getByText(/Nepřidáno: jeho konfigurace už není stejná/u)).toBeVisible();
  expect(callsOf(world)).toEqual([
    'GET /carts/current',
    'GET /me',
    'GET /carts/current',
    'POST /carts/current/repeat-order',
    'GET /carts/current',
  ]);
  const post = world.apiCalls().find(({ method }) => method === 'POST');
  expect(JSON.parse(post?.body ?? '')).toMatchObject({
    orderId: 'order-1',
    profileId: SUBJECT,
    replaceOpenCart: { revision: 3 },
  });
  expect(post?.headers['idempotency-key']).toMatch(/^[\da-f]{32}$/u);
  expect(owner.applied).toBe(1);
});

test('an Order the owner does not show this customer is refused in its own words and the Cart stays as it was', async ({
  page,
}) => {
  const owner = seeded();
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart?repeat=order-of-someone-else`);
  await repeatButton(page).click();
  await expect(page.getByText('Tuto objednávku nelze opakovat.')).toBeVisible();
  expect(owner.applied).toBe(0);
  expect(owner.revision).toBe(3);
  expect(callsOf(world).filter((call) => call.startsWith('POST'))).toHaveLength(1);
});

test('a repeat whose answer was lost is sent again with the same key and applied once', async ({ page }) => {
  const owner = seeded();
  owner.loseNextWrite = true;
  const world = await serve(page, owner);
  await page.goto(`${ORIGIN}/cart?repeat=order-1`);
  await repeatButton(page).click();
  await expect(page.getByText('Nepodařilo se potvrdit, zda se objednávka zopakovala.')).toBeVisible();
  await page.getByRole('button', { name: 'Zopakovat objednávku znovu' }).click();
  await expect(page.getByText('Tato objednávka už byla opakována; je to tentýž košík.')).toBeVisible();
  const keys = world
    .apiCalls()
    .filter(({ method }) => method === 'POST')
    .map(({ headers }) => headers['idempotency-key']);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  expect(owner.applied).toBe(1);
});
