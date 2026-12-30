import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { expect } from 'e2e';
import { backendRequest, browserAnswer } from '../support/backend-route.ts';
import { test } from '../support/shop-page.ts';
import type { ShopPage } from '../support/shop-page.ts';
import { Effect, Option } from 'effect';
import { build } from 'esbuild';

import { answerCartBff } from '../../src/bff/cart-bff.ts';
import { answerCheckoutBff } from '../../src/bff/checkout-bff.ts';
import { HOST, MARKET, ORIGIN, SELLER } from './cart-flow-world.ts';
import {
  CART,
  changePrice,
  checkoutWorld,
  newCheckoutOwner,
  pathOf,
  reviewIdOf,
  VARIANT,
} from './checkout-flow-world.ts';
import type { CheckoutOwner } from './checkout-flow-world.ts';

/*
 * Checkout in a real browser (E33 #2173–#2176). The page is the application's own Checkout page in the real ui-kit
 * styles; what answers the browser at `/_bff/...` is the application's own backend code (`answerCheckoutBff`, the real
 * `CheckoutRelay`, token provider, CSRF tokens and limits) run in this process over a scripted Storefront API
 * (`checkout-flow-world.ts`). These tests prove what the browser and the backend do with the owners' answers, one request
 * per decision; they prove nothing about an owner deciding well, and they are no run against the real D24 or owners.
 */
const require = createRequire(import.meta.url);
const GUEST_COOKIE = '__Host-ontos-guest';
const GUEST_REFERENCE = 'ccc:guest-session:0198c000-0000-7000-8000-0000000000c1';
const CUSTOMER_COOKIE = '__Host-ontos-session';
const CUSTOMER_SESSION = 'customer-session-value-1234';
const SCRIPT_END = '</script>';

const client = await build({
  bundle: true,
  entryPoints: [fileURLToPath(new URL('checkout-flow-client.tsx', import.meta.url))],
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

const DOCUMENT = [
  '<!doctype html><html lang="cs"><head><meta charset="utf-8"/><title>checkout</title>',
  '<link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/></head>',
  `<body><div id="root"></div><script src="/client.js">${SCRIPT_END}</body></html>`,
].join('');

const serve = async (page: ShopPage, owner: CheckoutOwner, identity: 'customer' | 'guest' = 'guest') => {
  const world = checkoutWorld(owner);
  await page.browser.setCookies([
    { domain: HOST, name: 'ontos-market', path: '/', value: `${MARKET}:${SELLER}` },
    identity === 'guest'
      ? {
          domain: HOST,
          httpOnly: true,
          name: GUEST_COOKIE,
          path: '/',
          sameSite: 'Lax',
          secure: true,
          value: encodeURIComponent(GUEST_REFERENCE),
        }
      : {
          domain: HOST,
          httpOnly: true,
          name: CUSTOMER_COOKIE,
          path: '/',
          sameSite: 'Lax',
          secure: true,
          value: CUSTOMER_SESSION,
        },
  ]);
  // What the storefront named the Variant when it was added: display text only, kept by the tab.
  await page.browser.addInitScript(
    ([variant]) => {
      // The blank page before the first navigation has no storage.
      if (globalThis.origin === 'null') {
        return;
      }
      globalThis.sessionStorage.setItem(
        'ontos-cart-line-labels',
        JSON.stringify({ [variant ?? '']: { title: 'Zahradní lavice', unitLabel: 'ks', variantLabel: 'Dub' } }),
      );
    },
    [VARIANT],
  );
  await page.browser.route(`${ORIGIN}/**`, async (route) => {
    const { request } = route;
    const url = new URL(request.url);
    const file = files.get(url.pathname);
    if (file !== undefined) {
      await route.fulfill({ body: file.body, contentType: file.type });
      return;
    }
    if (!url.pathname.startsWith('/_bff/')) {
      await route.fulfill({ body: DOCUMENT, contentType: 'text/html; charset=utf-8' });
      return;
    }
    const asked = () => backendRequest(request);
    const answered = await world.runtime.runPromise(
      answerCheckoutBff(asked()).pipe(
        Effect.flatMap((checkout) => (Option.isSome(checkout) ? Effect.succeed(checkout) : answerCartBff(asked()))),
      ),
    );
    if (Option.isNone(answered)) {
      await route.fulfill({ status: 404 });
      return;
    }
    const response = answered.value;
    await route.fulfill(browserAnswer(response, await response.arrayBuffer()));
  });
  return world;
};

/** A review whose choices are complete: the customer can submit it. */
const complete = (owner: CheckoutOwner): CheckoutOwner => {
  owner.choices = {
    contact: { email: 'jana@example.test', name: 'Jana Nováková' },
    deliveryOfferId: 'courier',
    destination: {
      addressLine1: 'Dlouhá 1',
      city: 'Praha',
      countryCode: 'CZ',
      postalCode: '11000',
      recipientName: 'Jana',
    },
    invoice: { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000', recipientName: 'Jana' },
    paymentMethodId: 'transfer',
  };
  return owner;
};

const fillAddress = async (page: ShopPage) => {
  await page.screen.getByLabel('Jméno nebo firma (povinné)').fill('Jana');
  await page.screen.getByLabel('Ulice a číslo (povinné)').fill('Dlouhá 1');
  await page.screen.getByLabel('Město (povinné)').fill('Praha');
  await page.screen.getByLabel('PSČ (povinné)').fill('11000');
  await page.screen.getByLabel('Země (povinné)').fill('cz');
};

const submissions = (world: ReturnType<typeof checkoutWorld>) =>
  world.checkoutCalls().filter(({ method, url }) => method === 'POST' && url.pathname.endsWith('/submissions'));

const reviewButton = (page: ShopPage) => page.screen.getByRole('button', { name: 'Ověřit údaje a přepočítat' });
const submitButton = (page: ShopPage) => page.screen.getByRole('button', { name: 'Odeslat objednávku' });

test('#2173 a Guest completes the form, sees 1210 + 99 = 1309 and a double click submits once', async ({ page }) => {
  const owner = newCheckoutOwner();
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByRole('heading', { name: 'Dokončení nákupu' })).toBeVisible();
  // The line amount is the owners' amount before tax, said so; the storefront's own name of the Variant is shown.
  await expect(page.screen.getByText('Zahradní lavice').first()).toBeVisible();
  await expect(page.screen.getByText(/Celkem před daní: 1\s000,00\sKč/u)).toBeVisible();
  // A fresh form is not an error: a missing part is said only once the customer tried to go on.
  await expect(page.screen.getByText('Doplňte jméno a e-mail.', { exact: false })).toHaveCount(0);

  await page.screen.getByLabel('Jméno a příjmení (povinné)').fill('Jana Nováková');
  await page.screen.getByLabel('E-mail (povinné)').fill('jana@example.test');
  await fillAddress(page);
  await page.screen.getByText(/^Kurýr/u).click();
  await page.screen.getByText('Bankovní převod').click();
  await reviewButton(page).click();

  await expect(page.screen.getByText(/1\s309,00\sKč/u)).toBeVisible();
  await expect(page.screen.getByText('Zboží s DPH')).toBeVisible();
  await expect(page.screen.getByText(/1\s210,00\sKč/u)).toBeVisible();
  const review = world.checkoutCalls().find(({ method }) => method === 'PUT');
  expect(review?.headers['ontos-guest-session']).toBe(GUEST_REFERENCE);
  expect(review?.headers['ontos-customer-session']).toBeUndefined();
  expect(JSON.parse(review?.body ?? '{}')).toMatchObject({
    contact: { email: 'jana@example.test', name: 'Jana Nováková' },
    deliveryOfferId: 'courier',
    invoice: { countryCode: 'CZ' },
    paymentMethodId: 'transfer',
  });

  await submitButton(page).dblclick();
  await expect(page.screen.getByText(/Objednávka byla odeslána a čeká na přijetí/u)).toBeVisible();
  expect(submissions(world)).toHaveLength(1);
  expect(owner.submissions).toBe(1);
  expect(JSON.parse(submissions(world)[0]?.body ?? '{}')).toEqual({ cartId: CART, reviewId: expect.any(String) });
});

test('#2173 a lost submission answer returns after a refresh to the same submission, never a new one', async ({
  page,
}) => {
  const owner = complete(newCheckoutOwner());
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByText(/1\s309,00\sKč/u)).toBeVisible();
  owner.loseNextWrite = true;
  await submitButton(page).click();
  await expect(page.screen.getByText(/Nepodařilo se potvrdit, zda byla objednávka odeslána/u)).toBeVisible();
  expect(owner.submissions).toBe(1);

  await page.browser.reload();
  await expect(page.screen.getByText(/Objednávka byla odeslána a čeká na přijetí/u)).toBeVisible();
  const sent = submissions(world);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
  expect(owner.submissions).toBe(1);

  // Reading the outcome again never submits: the owner now states the Order and its number as it holds it.
  owner.outcome = { orderNumber: '000123', outcome: 'ACCEPTED' };
  await page.screen.getByRole('button', { name: 'Ověřit stav objednávky' }).click();
  await expect(page.screen.getByText('000123')).toBeVisible();
  expect(submissions(world)).toHaveLength(2);
});

test('#2170 a recorded submission without a reply stays unknown until its original outcome is read', async ({
  page,
}) => {
  const owner = complete(newCheckoutOwner());
  owner.committedWithoutReply = true;
  owner.outcome = { outcome: 'UNKNOWN' };
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  const reviewId = reviewIdOf(owner);
  const revision = String(owner.revision);
  const unknown = page.screen.getByText(/Výsledek objednávky teď nelze potvrdit/u);
  const check = page.screen.getByRole('button', { name: 'Ověřit stav objednávky' });
  const expectUnknown = async () => {
    await expect(unknown).toBeVisible();
    await expect(check).toBeEnabled();
    await expect(submitButton(page)).toHaveCount(0);
    await expect(page.screen.getByText(/Objednávka byla (?:odeslána|přijata)/u)).toHaveCount(0);
  };
  await submitButton(page).click();
  await expectUnknown();
  const [post] = submissions(world);
  expect(JSON.parse(post?.body ?? '{}')).toEqual({ cartId: CART, reviewId });
  expect(post?.headers['if-match']).toBe(`"${revision}"`);
  const recovery = () =>
    world
      .checkoutCalls()
      .slice(2)
      .map((call) => ({
        method: call.method,
        path: pathOf(call),
        revision: call.url.searchParams.get('revision'),
      }));
  const read = {
    method: 'GET',
    path: `/checkouts/${CART}/submissions/${reviewId}`,
    revision,
  };
  expect(recovery()).toEqual([]);

  await page.browser.reload();
  await expectUnknown();
  expect(recovery()).toEqual([read]);

  owner.outcome = { orderNumber: '000123', outcome: 'ACCEPTED' };
  await check.click();
  await expect(page.screen.getByText('000123')).toBeVisible();
  expect(recovery()).toEqual([read, read]);
  expect(submissions(world)).toHaveLength(1);
});

test('#2170 a recorded review change without a reply reads the review without repeating the change', async ({
  page,
}) => {
  const owner = complete(newCheckoutOwner());
  owner.committedWithoutReply = true;
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await page.screen.getByLabel('Telefon').fill('+420 600 000 000');
  await reviewButton(page).click();
  await expect(page.screen.getByText(/Košík se mezitím změnil jinde/u)).toBeVisible();
  expect(world.checkoutCalls().map(({ method }) => method)).toEqual(['GET', 'PUT', 'GET']);
});

test('#2173 a missing email keeps every other choice and sends no submission', async ({ page }) => {
  const owner = newCheckoutOwner();
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await page.screen.getByLabel('Jméno a příjmení (povinné)').fill('Jana Nováková');
  await fillAddress(page);
  await page.screen.getByText(/^Kurýr/u).click();
  await page.screen.getByText('Bankovní převod').click();
  await reviewButton(page).click();

  await expect.poll(() => world.checkoutCalls().filter(({ method }) => method === 'PUT').length).toBe(1);
  await expect(page.screen.getByText('Doplňte jméno a e-mail.').first()).toBeVisible();
  const review = world.checkoutCalls().find(({ method }) => method === 'PUT');
  const sent = JSON.parse(review?.body ?? '{}');
  expect(sent.contact).toBeUndefined();
  expect(sent).toMatchObject({ deliveryOfferId: 'courier', paymentMethodId: 'transfer' });
  await expect(page.screen.getByLabel('Jméno a příjmení (povinné)')).toHaveValue('Jana Nováková');
  await expect(page.screen.getByLabel('Ulice a číslo (povinné)')).toHaveValue('Dlouhá 1');

  await submitButton(page).click();
  await expect(page.screen.getByText('Objednávku zatím nelze odeslat.')).toBeVisible();
  expect(submissions(world)).toHaveLength(0);
});

test('#2174 Checkout reports a session another component cleared before trying the Guest Cart', async ({ page }) => {
  const owner = complete(newCheckoutOwner());
  const world = await serve(page, owner);
  await page.browser.setCookies([
    { domain: HOST, httpOnly: true, name: '__Host-ontos-session-ended', path: '/', secure: true, value: '1' },
  ]);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByText('Tento nákup pro vás není dostupný.')).toBeVisible();
  expect(world.checkoutCalls()).toHaveLength(0);
  expect(owner.submissions).toBe(0);
});

test('#2174 a signed-in customer checks out as themselves; an ended session is never downgraded to Guest', async ({
  page,
}) => {
  const owner = complete(newCheckoutOwner());
  const world = await serve(page, owner, 'customer');
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByText(/1\s309,00\sKč/u)).toBeVisible();
  const [read] = world.checkoutCalls();
  expect(read?.headers['ontos-customer-session']).toBe(CUSTOMER_SESSION);
  expect(read?.headers['ontos-guest-session']).toBeUndefined();

  owner.endedSession = CUSTOMER_SESSION;
  await page.browser.reload();
  await expect(page.screen.getByText('Tento nákup pro vás není dostupný.')).toBeVisible();
  expect(world.checkoutCalls().every(({ headers }) => headers['ontos-guest-session'] === undefined)).toBe(true);
  const cookies = await page.browser.cookies(ORIGIN);
  expect(cookies.some(({ name }) => name === GUEST_COOKIE)).toBe(false);
  expect(owner.submissions).toBe(0);
});

test('#2175 NET terms are labelled as amounts without VAT, with the VAT beside them', async ({ page }) => {
  const owner = complete(newCheckoutOwner());
  owner.displayMode = 'NET';
  owner.prices = { goods: '1000', line: '1000', shipping: '81.82', tax: '227.18' };
  await serve(page, owner, 'customer');
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByText('Zboží bez DPH')).toBeVisible();
  await expect(page.screen.getByText('Doprava bez DPH')).toBeVisible();
  await expect(page.screen.getByText('DPH', { exact: true })).toBeVisible();
  await expect(page.screen.getByText(/227,18\sKč/u)).toBeVisible();
  await expect(page.screen.getByText('Zboží s DPH', { exact: false })).toHaveCount(0);
});

test('#2176 a changed price is shown in one dialog; consent is its own request and does not submit', async ({
  page,
}) => {
  const owner = complete(newCheckoutOwner());
  changePrice(owner, { goods: '1200', line: '991.74', shipping: '109', tax: '227.18' });
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);

  const dialog = page.screen.getByRole('alertdialog', { name: 'Cena se změnila' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/původně 1\s210,00\sKč, nyní 1\s200,00\sKč/u)).toBeVisible();
  await expect(dialog.getByText(/původně 99,00\sKč, nyní 109,00\sKč/u)).toBeVisible();
  await expect(dialog.getByText(/1\s309,00\sKč, beze změny/u)).toBeVisible();

  // Closing is not consent, and Submit only opens the dialog again.
  await dialog.getByRole('button', { name: 'Zatím nepřijímat' }).first().click();
  await expect(dialog).toBeHidden();
  await submitButton(page).click();
  await expect(dialog).toBeVisible();
  expect(submissions(world)).toHaveLength(0);

  await dialog.getByRole('button', { name: 'Přijmout nové ceny' }).click();
  await expect(page.screen.getByText('Nové ceny jste přijali. Objednávku teď můžete odeslat.')).toBeVisible();
  const consents = world.checkoutCalls().filter(({ url }) => url.pathname.endsWith('/price-consent'));
  expect(consents).toHaveLength(1);
  expect(submissions(world)).toHaveLength(0);

  await submitButton(page).click();
  await expect(page.screen.getByText(/Objednávka byla odeslána a čeká na přijetí/u)).toBeVisible();
  expect(owner.submissions).toBe(1);
});

test('#2176 a submission that finds a changed price answers the fresh review and asks for fresh actions', async ({
  page,
}) => {
  const owner = complete(newCheckoutOwner());
  const world = await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByText(/1\s309,00\sKč/u)).toBeVisible();
  owner.changeAtSubmit = { goods: '1200', line: '991.74', shipping: '109', tax: '227.18' };
  await submitButton(page).click();

  await expect(page.screen.getByText(/Objednávka nebyla odeslána/u)).toBeVisible();
  const dialog = page.screen.getByRole('alertdialog', { name: 'Cena se změnila' });
  await expect(dialog).toBeVisible();
  expect(owner.submissions).toBe(0);

  await dialog.getByRole('button', { name: 'Přijmout nové ceny' }).click();
  await expect(page.screen.getByText('Nové ceny jste přijali. Objednávku teď můžete odeslat.')).toBeVisible();
  expect(owner.submissions).toBe(0);
  await submitButton(page).click();
  await expect(page.screen.getByText(/Objednávka byla odeslána a čeká na přijetí/u)).toBeVisible();
  const sent = submissions(world).map(({ body }) => JSON.parse(body ?? '{}').reviewId);
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toBe(sent[0]);
  expect(owner.submissions).toBe(1);
});

test('#2176 a change made in another tab refuses this one and reads the review again', async ({ page }) => {
  const owner = complete(newCheckoutOwner());
  await serve(page, owner);
  await page.browser.goto(`${ORIGIN}/checkout`);
  await expect(page.screen.getByText(/1\s309,00\sKč/u)).toBeVisible();
  owner.revision += 1;
  await page.screen.getByLabel('Telefon').fill('+420 600 000 000');
  await reviewButton(page).click();
  await expect(page.screen.getByText(/Košík se mezitím změnil jinde/u)).toBeVisible();
  expect(owner.submissions).toBe(0);
});
