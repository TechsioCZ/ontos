import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { PageView } from '@app/storefront-foundation/render/view';
import { Effect, Option } from 'effect';
import { build } from 'esbuild';

import { answerCartBff } from '../../src/bff/cart-bff.ts';
import { answerSessionBff } from '../../src/bff/session-bff.ts';

import { productView } from '../support/page-fixtures.ts';
import { signInThroughPage, signOutThroughPage, steps } from '../support/sign-in-through-page.ts';
import { cartWorld, HOST, MARKET, newOwner, ORIGIN, PORTAL_EMAIL, PORTAL_PASSWORD, SELLER } from './cart-flow-world.ts';
import type { Owner } from './cart-flow-world.ts';

/*
 * Signing in and out in a real browser (E29 #1998, S3). The pages are the application's own: the real sign-in page, the real
 * Product page and the real Cart page, in the real ui-kit styles. What answers the browser at `/_bff/...` is the
 * application's own backend code (`answerCartBff`, `answerSessionBff`, the foundation's relays) run in this process over a
 * scripted Storefront API and a scripted account service (`cart-flow-world.ts`). So these tests prove what the browser
 * and the backend do with the answers: the session is an HttpOnly cookie the backend set from the portal's answer, and
 * nothing is injected into the browser. They prove nothing about the real portal deciding well; the composed acceptance
 * reuses `signInThroughPage` against the real world.
 */
const require = createRequire(import.meta.url);
const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
const VARIANT = '0198c000-0000-7000-8000-0000000000f2';
const UNIT = '0198c000-0000-7000-8000-0000000000f3';
const GUEST_COOKIE = '__Host-ontos-guest';
const CUSTOMER_COOKIE = '__Host-ontos-session';
const GUEST_REFERENCE = 'ccc:guest-session:0198c000-0000-7000-8000-0000000000c1';
const CREDENTIALS = { email: PORTAL_EMAIL, password: PORTAL_PASSWORD };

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
const documentOf = (screen: 'cart' | 'product' | 'sign-in') => {
  const view = JSON.stringify(product()).replaceAll('<', String.raw`\u003c`);
  return [
    '<!doctype html><html lang="cs"><head><meta charset="utf-8"/><title>session</title>',
    '<link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/></head>',
    `<body data-screen="${screen}"><div id="root"></div>`,
    `<script id="view" type="application/json">${view}${SCRIPT_END}`,
    `<script src="/client.js">${SCRIPT_END}</body></html>`,
  ].join('');
};

/** The cookie a `Set-Cookie` of the backend states, as the browser would keep it for the rest of the test. */
const kept = (setCookie: string) => {
  const [pair = '', ...attributes] = setCookie.split(';').map((part) => part.trim());
  const flags = new Map(attributes.map((attribute) => [attribute.toLowerCase().split('=')[0] ?? '', attribute]));
  const separator = pair.indexOf('=');
  const maxAge = flags.get('max-age');
  const expired = maxAge !== undefined && Number(maxAge.split('=')[1]) <= 0;
  return {
    domain: HOST,
    expires: expired ? 1 : -1,
    httpOnly: flags.has('httponly'),
    name: pair.slice(0, separator),
    path: '/',
    sameSite: 'Lax' as const,
    secure: flags.has('secure'),
    value: pair.slice(separator + 1),
  };
};

const screenOf = (pathname: string) => {
  if (pathname === '/cart') {
    return 'cart';
  }
  return pathname === '/sign-in' ? 'sign-in' : 'product';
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
      return;
    }
    if (!url.pathname.startsWith('/_bff/')) {
      await route.fulfill({ body: documentOf(screenOf(url.pathname)), contentType: 'text/html; charset=utf-8' });
      return;
    }
    const cookies = await context.cookies(ORIGIN);
    const headers = new Headers(request.headers());
    headers.set('cookie', cookies.map(({ name, value }) => `${name}=${value}`).join('; '));
    headers.set('host', HOST);
    const asked = new Request(request.url(), { body: request.postData(), headers, method: request.method() });
    const answered = await world.runtime.runPromise(
      answerCartBff(asked.clone()).pipe(
        Effect.flatMap((cart) => (Option.isSome(cart) ? Effect.succeed(cart) : answerSessionBff(asked))),
      ),
    );
    if (Option.isNone(answered)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const response = answered.value;
    await context.addCookies(response.headers.getSetCookie().map(kept));
    const sent = Object.fromEntries([...response.headers].filter(([name]) => name !== 'set-cookie'));
    await route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: sent, status: response.status });
  });
  return { apiCalls: world.apiCalls, owner, portalCalls: world.portalCalls, transferCalls: world.transferCalls };
};

const cookieNamed = async (page: Page, name: string) => {
  const cookies = await page.context().cookies(ORIGIN);
  return cookies.find((cookie) => cookie.name === name);
};

test.skip(
  () => test.info().project.name === 'no-javascript',
  'the sign-in page is a client island: it needs JavaScript',
);

// Finish in-flight requests while the browser cookie jar is still available.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

test('a visitor signs in on the sign-in page, adds to the cart as the customer, and signs out; the session never reaches a script', async ({
  page,
}) => {
  const world = await serve(page);
  await page.goto(`${ORIGIN}/`);
  // A Guest sees the way in, not the way out.
  await expect(page.getByRole('link', { name: 'Přihlásit' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Odhlásit' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Přihlásit' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/sign-in?return=%2F`);
  await steps.runPromise(signInThroughPage(page, CREDENTIALS, { origin: ORIGIN, returnTo: '/' }));
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(page.getByRole('button', { name: 'Odhlásit' })).toBeVisible();
  // One call of the account service signed the visitor in, with what they typed.
  expect(world.portalCalls().filter(({ url }) => url.pathname.endsWith('/sign-in/email'))).toHaveLength(1);
  expect(world.owner.portal.signIns.at(-1)).toEqual(CREDENTIALS);
  // The session is the backend's cookie: HttpOnly, Secure, Lax, host-only; no script or markup of the page holds it.
  const session = await cookieNamed(page, CUSTOMER_COOKIE);
  expect(session).toMatchObject({ domain: HOST, httpOnly: true, path: '/', sameSite: 'Lax', secure: true });
  const visible = JSON.stringify([await page.evaluate(() => document.cookie), await page.content()]);
  expect(visible).not.toContain('session_token');
  expect(visible).not.toContain(PORTAL_PASSWORD);
  // Adding to the cart now is the customer's own request: the session goes to the API, no Guest session is made.
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  await expect(page.getByText('Přidáno do košíku.')).toBeVisible();
  const [added] = world.apiCalls();
  expect(added?.method).toBe('POST');
  expect(added?.headers['ontos-customer-session']).toMatch(/^commerce-portal\.session_token=.+/u);
  expect(added?.headers['ontos-guest-session']).toBeUndefined();
  expect(await cookieNamed(page, GUEST_COOKIE)).toBeUndefined();
  // Signing out ends it at the account service and in the browser, and the page shows the way in again.
  await steps.runPromise(signOutThroughPage(page));
  await expect(page.getByRole('link', { name: 'Přihlásit' })).toBeVisible();
  expect(world.owner.portal.revoked).toBe(1);
  expect(await cookieNamed(page, CUSTOMER_COOKIE)).toBeUndefined();
});

test('a wrong password is said in an alert on the page, nothing is kept, and the same form tries again', async ({
  page,
}) => {
  const world = await serve(page);
  await page.goto(`${ORIGIN}/sign-in`);
  await page.getByLabel(/E-mail/u).fill(PORTAL_EMAIL);
  await page.getByLabel(/Heslo/u).fill('not the password');
  await page.getByRole('button', { name: 'Přihlásit' }).click();
  await expect(page.getByRole('alert')).toContainText('E-mail nebo heslo není správně.');
  await expect(page).toHaveURL(`${ORIGIN}/sign-in`);
  expect(await cookieNamed(page, CUSTOMER_COOKIE)).toBeUndefined();
  await page.getByLabel(/Heslo/u).fill(PORTAL_PASSWORD);
  await page.getByRole('button', { name: 'Přihlásit' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  expect(world.owner.portal.signIns.map(({ password }) => password)).toEqual(['not the password', PORTAL_PASSWORD]);
});

test('the form is reachable and operable with the keyboard alone, and names what is missing on its fields', async ({
  page,
}) => {
  await serve(page);
  await page.goto(`${ORIGIN}/sign-in`);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel(/E-mail/u)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel(/Heslo/u)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Přihlásit' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Zadejte e-mail.')).toBeVisible();
  await expect(page.getByText('Zadejte heslo.')).toBeVisible();
  await expect(page.getByLabel(/E-mail/u)).toHaveAttribute('aria-invalid', 'true');
});

test('a throttled sign-in says how long to wait', async ({ page }) => {
  const world = await serve(page);
  world.owner.portal.throttleNext = 30;
  await page.goto(`${ORIGIN}/sign-in`);
  await page.getByLabel(/E-mail/u).fill(PORTAL_EMAIL);
  await page.getByLabel(/Heslo/u).fill(PORTAL_PASSWORD);
  await page.getByRole('button', { name: 'Přihlásit' }).click();
  await expect(page.getByRole('alert')).toContainText('za 30 s');
  expect(await cookieNamed(page, CUSTOMER_COOKIE)).toBeUndefined();
});

test('an account service that is down is an outage, never a wrong password', async ({ page }) => {
  const world = await serve(page);
  world.owner.portal.down = true;
  await page.goto(`${ORIGIN}/sign-in`);
  await page.getByLabel(/E-mail/u).fill(PORTAL_EMAIL);
  await page.getByLabel(/Heslo/u).fill(PORTAL_PASSWORD);
  await page.getByRole('button', { name: 'Přihlásit' }).click();
  await expect(page.getByRole('alert')).toContainText('Přihlášení teď není dostupné');
});

for (const hostile of ['https://evil.example.test/steal', '//evil.example.test', String.raw`/\evil.example.test`]) {
  test(`an address that would leave the storefront (${hostile}) is never followed after signing in`, async ({
    page,
  }) => {
    await serve(page);
    await page.goto(`${ORIGIN}/sign-in?return=${encodeURIComponent(hostile)}`);
    await page.getByLabel(/E-mail/u).fill(PORTAL_EMAIL);
    await page.getByLabel(/Heslo/u).fill(PORTAL_PASSWORD);
    await page.getByRole('button', { name: 'Přihlásit' }).click();
    await expect(page).toHaveURL(`${ORIGIN}/`);
  });
}

test('an ended session on the Cart is the sign-in prompt, and signing in returns to the Cart with the intent kept', async ({
  page,
}) => {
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
  const world = await serve(page, owner);
  await steps.runPromise(signInThroughPage(page, CREDENTIALS, { origin: ORIGIN, returnTo: '/cart' }));
  await expect(page).toHaveURL(`${ORIGIN}/cart`);
  await expect(page.getByRole('spinbutton')).toHaveCount(1);
  // The account service ends the session (an expiry, a revocation elsewhere): the next read of the Cart is refused.
  world.owner.portal.sessions.clear();
  world.owner.portal.revoked += 1;
  await page.reload();
  await expect(page.getByText('Platnost přihlášení vypršela.')).toBeVisible();
  await expect(page.getByRole('spinbutton')).toHaveCount(0);
  // The browser forgot the dead session; the way back to this page is the prompt's own link.
  expect(await cookieNamed(page, CUSTOMER_COOKIE)).toBeUndefined();
  const prompt = page.getByRole('link', { name: 'Přihlásit' }).last();
  await expect(prompt).toHaveAttribute('href', '/sign-in?return=%2Fcart&reason=expired');
  await prompt.click();
  await expect(page.getByText('Platnost přihlášení vypršela. Přihlaste se znovu.')).toBeVisible();
  await page.getByLabel(/E-mail/u).fill(PORTAL_EMAIL);
  await page.getByLabel(/Heslo/u).fill(PORTAL_PASSWORD);
  await page.getByRole('button', { name: 'Přihlásit' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/cart`);
  await expect(page.getByRole('spinbutton')).toHaveCount(1);
});

test('the Guest cart continues to exist: after signing in the Cart offers the choice between the two, and nothing is merged', async ({
  page,
}) => {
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
  owner.transfer.guestLines = [
    {
      amount: '2',
      lineId: '0198c000-0000-7000-8000-0000000000e2',
      productId: PRODUCT,
      unitId: UNIT,
      variantId: VARIANT,
    },
  ];
  const world = await serve(page, owner);
  // The visitor holds a Guest session (HttpOnly) from before signing in; signing in leaves it where it was.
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
  await steps.runPromise(signInThroughPage(page, CREDENTIALS, { origin: ORIGIN, returnTo: '/cart' }));
  await expect(page.getByRole('heading', { name: 'Váš košík z doby před přihlášením' })).toBeVisible();
  expect(await cookieNamed(page, GUEST_COOKIE)).toBeDefined();
  expect(world.transferCalls()[0]?.headers['ontos-guest-session']).toBe(GUEST_REFERENCE);
  expect(world.transferCalls()[0]?.headers['ontos-customer-session']).toMatch(/^commerce-portal\.session_token=/u);
  expect(owner.lines).toHaveLength(1);
});
