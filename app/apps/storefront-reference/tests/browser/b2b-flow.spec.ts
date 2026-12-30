import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { expect } from 'e2e';
import { backendRequest, browserAnswer } from '../support/backend-route.ts';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
import { Option } from 'effect';
import { build } from 'esbuild';

import { answerB2bBff } from '../../src/bff/b2b-bff.ts';
import { answerCartBff } from '../../src/bff/cart-bff.ts';
import { B2B_HIDDEN_PRODUCT, B2B_PRODUCT, B2B_UNIT, B2B_VARIANT } from '../support/b2b-api.ts';
import { cartWorld, HOST, MARKET, newOwner, ORIGIN, SELLER, SUBJECT } from './cart-flow-world.ts';
import type { Owner } from './cart-flow-world.ts';

/*
 * The B2B Buyer's journey in a real browser (E29 #1998, #2004): the B2B product page of a B2B deployment, then the Cart.
 * The pages are the application's own: the real B2B product route and the real Cart page, in the real ui-kit styles. What
 * answers the browser at `/_bff/...` is the application's own backend code (`answerB2bBff`, `answerCartBff`, the
 * foundation's reader, relay, token provider and limits), run in this process over a scripted Storefront API whose B2B
 * Channel knows only the three B2B product reads (`tests/support/b2b-api.ts`). So these tests prove what the browser and
 * the backend do with the owners' answers, and nothing about an owner deciding well.
 */
const require = createRequire(import.meta.url);
const CUSTOMER_COOKIE = '__Host-ontos-session';
const CUSTOMER_SESSION = 'customer-session-value-1234';

const client = await build({
  bundle: true,
  entryPoints: [fileURLToPath(new URL('b2b-flow-client.tsx', import.meta.url))],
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

const SCRIPT_END = '</script>';
const documentOf = (screen: 'cart' | 'product') =>
  [
    '<!doctype html><html lang="cs"><head><meta charset="utf-8"/><title>b2b</title>',
    '<link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/></head>',
    `<body data-screen="${screen}"><div id="root"></div>`,
    `<script src="/client.js">${SCRIPT_END}</body></html>`,
  ].join('');

/** A B2B deployment of the storefront: its pages, and its backend over the scripted API. */
const serveB2b = async (page: ShopPage, owner: Owner) => {
  const world = cartWorld(owner, 'B2B');
  await page.browser.setCookies([
    { domain: HOST, name: 'ontos-market', path: '/', value: `${MARKET}:${SELLER}` },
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
  await page.browser.route(`${ORIGIN}/**`, async (route) => {
    const { request } = route;
    const url = new URL(request.url);
    const file = files.get(url.pathname);
    if (file !== undefined) {
      await route.fulfill({ body: file.body, contentType: file.type });
      return;
    }
    if (!url.pathname.startsWith('/_bff/')) {
      await route.fulfill({
        body: documentOf(url.pathname === '/cart' ? 'cart' : 'product'),
        contentType: 'text/html; charset=utf-8',
      });
      return;
    }
    const asked = backendRequest(request);
    const cart = await world.runtime.runPromise(answerCartBff(asked.clone()));
    const answered = Option.isSome(cart) ? cart : await world.runtime.runPromise(answerB2bBff(asked));
    if (Option.isNone(answered)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const response = answered.value;
    await route.fulfill(browserAnswer(response, await response.arrayBuffer()));
  });
  return { apiCalls: world.apiCalls };
};

const callsOf = (calls: ReturnType<Awaited<ReturnType<typeof serveB2b>>['apiCalls']>) =>
  calls.map(({ method, url }) => `${method} ${url.pathname.replace(/^.*\/storefront\/v1/u, '')}`);

test('a Buyer sees the public price labelled as public, adds the Product, and the Cart shows it without VAT', async ({
  page,
}) => {
  const owner = newOwner();
  owner.displayMode = 'NET';
  const world = await serveB2b(page, owner);
  await page.browser.goto(`${ORIGIN}/b2b/product/${B2B_PRODUCT}`);
  await expect(page.screen.getByRole('heading', { name: 'Vrtačka' })).toBeVisible();
  // The PUBLIC price including Tax, labelled so, and said not to be the buyer's own.
  await expect(page.screen.getByText('Veřejná cena s DPH')).toBeVisible();
  await expect(page.screen.getByText(/121/u)).toBeVisible();
  await expect(page.screen.getByText(/ne cena pro vás jako odběratele/u)).toBeVisible();
  await expect(page.screen.getByText('Dostupné', { exact: true })).toBeVisible();

  await page.screen.getByRole('button', { name: 'Přidat do košíku' }).click();
  await expect(page.screen.getByText('Přidáno do košíku.')).toBeVisible();
  await page.screen.getByRole('link', { name: 'Zobrazit košík' }).click();

  // The Cart states the Buyer's amounts in the owners' own display mode: net, "without VAT", the Tax shown beside it.
  await expect(page.screen.getByText(/Cena bez DPH/u)).toBeVisible();
  await expect(page.screen.getByText('DPH (připočte se)')).toBeVisible();
  const [detail, ...rest] = callsOf(world.apiCalls());
  expect(detail).toBe(`GET /b2b-products/${B2B_PRODUCT}`);
  expect(rest.slice(0, 2).toSorted()).toEqual([
    `GET /b2b-products/${B2B_PRODUCT}/variants/${B2B_VARIANT}/availability`,
    `GET /b2b-products/${B2B_PRODUCT}/variants/${B2B_VARIANT}/price`,
  ]);
  expect(rest.slice(2)).toEqual(['POST /carts/current/lines', 'GET /carts/current']);
  expect(owner.lines).toHaveLength(1);
});

test('a Buyer who holds several Counterparties chooses one in the Cart, and the Cart is read for that one only', async ({
  page,
}) => {
  const owner = newOwner();
  owner.displayMode = 'NET';
  owner.cartOpened = true;
  owner.revision = 3;
  owner.lines = [
    {
      amount: '3',
      lineId: '0198c000-0000-7000-8000-0000000000e1',
      productId: B2B_PRODUCT,
      unitId: B2B_UNIT,
      variantId: B2B_VARIANT,
    },
  ];
  owner.requireSubject = true;
  const world = await serveB2b(page, owner);
  await page.browser.goto(`${ORIGIN}/cart`);
  await expect(page.screen.getByText(/Máte více nákupních subjektů/u).first()).toBeVisible();
  await page.screen.getByRole('button', { name: /Nakupovat jako/u }).click();
  await expect(page.screen.getByText(/Cena bez DPH/u)).toBeVisible();
  expect(world.apiCalls().at(-1)?.url.searchParams.get('subject')).toBe(SUBJECT);
});

test('a Product the owners do not disclose is not shown, and cannot be added', async ({ page }) => {
  await serveB2b(page, newOwner());
  await page.browser.goto(`${ORIGIN}/b2b/product/${B2B_HIDDEN_PRODUCT}`);
  await expect(page.screen.getByText('Tento produkt tu není k dispozici.')).toBeVisible();
  await expect(page.screen.getByRole('button', { exact: false, name: 'Přidat do košíku' })).toHaveCount(0);
});
