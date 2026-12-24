import { launch } from '@e2e-dev/core';
import { type Browser, web } from '@e2e-dev/web';

import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { required, shopUrl, STABLE_SHOP_URL } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';
import { Shop } from '../lib/shop.ts';

test('a new customer registers, and cannot sign in until the e-mail is verified', async ({ shop, browser, me }) => {
  await shop.register({
    firstName: `AKROS-E2E-${me.token}`,
    lastName: 'Registrace',
    email: me.email,
    phone: me.billing.phone,
    password: me.password,
  });
  await expect(browser.locator('form:has(#register-email) output')).toBeVisible({ timeout: 30_000 });

  // The account exists but its e-mail is unconfirmed: the sign-in is refused and says why.
  const refused = await shop.signIn(me.email, me.password);
  expect({ status: refused.status, code: refused.body.code }, 'sign-in before verification').toEqual({
    status: 403,
    code: 'verification_required',
  });
});

test('an unknown customer is refused at sign-in', async ({ shop, me }) => {
  const refused = await shop.signIn(me.email, me.password);
  expect(refused.status, 'sign-in of an unknown customer').toBeGreaterThanOrEqual(400);
  expect(refused.body.outcome, 'no session for an unknown customer').not.toBe('SESSION_CREATED');
});

/** Only touch our own draft. The active choice is shared by all sessions of the test account. */
async function withDraft(shop: Shop, browser: Browser, token: string, run: (name: string) => Promise<void>) {
  const name = `AKROS-E2E-${token}`;
  // Observe the actual snapshot used to hydrate the selector, not a second, possibly newer revision.
  const [snapshot] = await Promise.all([
    browser.waitForResponse({ method: 'GET', url: /\/api\/ontos\/carts$/u }, { timeout: 30_000 }),
    shop.open('/cs/kosik'),
  ]);
  expect(snapshot.status, 'read the original account cart').toBe(200);
  const { collection } = JSON.parse(await snapshot.text()) as { collection?: { activeCartId: string } };
  const original = collection?.activeCartId ?? 'default';
  const selector = browser.locator('body').getByRole('region', 'Vaše košíky');
  await selector.waitFor({ timeout: 30_000 });
  await selector.getByRole('button', 'Přidat košík').click();
  const field = browser.locator('#new-cart-name');
  await field.fill(name);
  const saved = browser.waitForResponse({ method: 'POST', url: /\/api\/ontos\/carts$/u }, { timeout: 30_000 });
  const failures: unknown[] = [];
  try {
    await field.press('Enter');
    expect((await saved).status, 'create the test cart').toBe(200);
    const active = await browser.evaluate(async (name: string) => {
      const response = await fetch('/api/ontos/carts', { headers: { 'x-akros-market-locale': 'cs' } });
      if (!response.ok) throw new Error(`Cannot verify the test cart: HTTP ${response.status}`);
      const { collection } = await response.json();
      return collection?.carts.some(
        (cart: { id: string; name: string }) => cart.id === collection.activeCartId && cart.name === name,
      );
    }, name);
    expect(active, 'only exercise the named draft after the server selected it').toBe(true);
    await run(name);
  } catch (error) {
    failures.push(error);
  }
  try {
    const removed = await browser.evaluate(
      async ({ name, original }: { name: string; original: string }) => {
        const headers = { 'content-type': 'application/json', 'x-akros-market-locale': 'cs' };
        const current = await fetch('/api/ontos/carts', { headers });
        if (!current.ok) return current.status;
        const { collection, customerAccountId, marketId, revision } = await current.json();
        const draft = collection.carts.find((entry: { name: string }) => entry.name === name);
        if (!draft) throw new Error('The saved test cart is absent from the account');
        collection.carts = collection.carts.filter((entry: { id: string }) => entry.id !== draft.id);
        if (collection.activeCartId === draft.id) collection.activeCartId = original;
        return (
          await fetch('/api/ontos/carts', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              command: { _tag: 'SaveCustomerCarts', collection, customerAccountId, marketId },
              expectedRevision: revision,
            }),
          })
        ).status;
      },
      { name, original },
    );
    expect(removed, 'remove only the test cart').toBe(200);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join('\nCleanup: '));
}

async function createVerifiedSession(shop: Shop, options?: { transferGuestCart?: boolean }) {
  const signedIn = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'), options);
  expect({ status: signedIn.status, outcome: signedIn.body.outcome }, 'sign-in of a verified customer').toEqual({
    status: 200,
    outcome: 'SESSION_CREATED',
  });
}

// Only the verified stage-edge fixture exercises explicit recovery. Returning-account and cart tests never repair.
if (process.env.STAGE_DELIVERY_SCOPE && process.env.AKROS_URL === STABLE_SHOP_URL) {
  test('the verified STABLE shopper can finish enrollment and read the account', async ({ shop, browser }) => {
    await createVerifiedSession(shop);
    const recovery = '[data-sf-enrollment-restart], [data-sf-enrollment-reconcile]';
    await browser.locator(`[data-sf-account-body], ${recovery}`).first().waitFor({ timeout: 30_000 });
    // Both targets share one account. Resume an uncertain attempt; only a terminal refusal can start a new one.
    if ((await browser.locator(recovery).count()) === 1 && (await browser.evaluate(() => innerWidth >= 768))) {
      const restart = (await browser.locator('[data-sf-enrollment-restart]').count()) === 1;
      const response = browser.waitForResponse(
        { method: restart ? 'PUT' : 'POST', url: /\/api\/ontos\/enrollment$/u },
        { timeout: 30_000 },
      );
      await browser.locator(restart ? '[data-sf-enrollment-restart]' : '[data-sf-enrollment-reconcile]').click();
      expect((await response).status, 'the shop accepts explicit recovery for the verified fixture').toBe(200);
    }
    await shop.waitForReturningAccount();
  });
}

async function signInVerified(shop: Shop, options?: { transferGuestCart?: boolean }) {
  await createVerifiedSession(shop, options);
  await shop.waitForReturningAccount();
}

const next = { tags: ['akros-next'], timeout: 180_000 };

test('a verified customer can open invoices', next, async ({ shop, browser }) => {
  await signInVerified(shop);
  await shop.open('/cs/muj-ucet/faktury');
  await expect(
    browser.locator('[data-account-navigation] a[aria-current="page"][href$="/muj-ucet/faktury"]'),
  ).toBeVisible({ timeout: 30_000 });
  await expect(browser.locator('[data-sf-account-body] h1')).toBeVisible();
});

test('a named cart survives a reload in a fresh customer session', next, async ({ shop, browser, me }) => {
  await signInVerified(shop);
  await withDraft(shop, browser, me.token, async (name) => {
    const device = await browser.evaluate(() => ({
      viewport: { width: innerWidth, height: innerHeight },
      userAgent: navigator.userAgent,
      deviceScaleFactor: devicePixelRatio,
    }));
    const host = await launch(web({ ...device, locale: 'cs-CZ' }), { app: { url: shopUrl() } });
    try {
      const session = await host.newSession();
      const other = new Shop(session);
      await signInVerified(other);
      await other.open('/cs/kosik');
      const cart = session.screen.getByRole('button', `Odstranit košík ${name}`);
      await expect(cart).toBeVisible({ timeout: 30_000 });
      await other.reload();
      await expect(cart).toBeVisible({ timeout: 30_000 });
    } finally {
      await host.close();
    }
  });
});

test('a verified customer signs in, and the cart is kept across reloads and pages', async ({ shop, browser, me }) => {
  await signInVerified(shop);

  await withDraft(shop, browser, me.token, async () => {
    await shop.openProduct(CATALOG.product.slug);
    const variant = await shop.readVariant(CATALOG.product.variantCode);
    await shop.addPieces(CATALOG.product.variantCode, 2);
    const goods = netFirstTotals([
      { netUnitMinor: variant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity: 2 },
    ]).goodsGrossMinor;

    await shop.openCart();
    expect(await shop.cartQuantity(variant.label), 'signed-in cart quantity').toBe(2);
    await shop.expectSummaryTotal(goods);

    await shop.reload();
    expect(linesOf(await shop.storedCart()), 'saved account cart after a reload').toEqual([
      { sku: CATALOG.product.variantCode, quantity: 2 },
    ]);
    expect(await shop.cartQuantity(variant.label), 'signed-in cart quantity after a reload').toBe(2);
    await shop.expectSummaryTotal(goods);
  });
});

test('a guest keeps the cart when signing in, and it survives a reload', async ({ shop, browser, me }) => {
  await signInVerified(shop);
  await withDraft(shop, browser, me.token, async () => {
    await shop.signOut();
    const code = CATALOG.product.variantCode;
    await shop.openProduct(CATALOG.product.slug);
    const guestVariant = await shop.readVariant(code);
    await shop.addPieces(code, 2);
    const guestLines = linesOf(await shop.storedCart());
    expect(guestLines, 'the guest cart before signing in').toEqual([{ sku: code, quantity: 2 }]);

    await signInVerified(shop, { transferGuestCart: true });
    expect(linesOf(await shop.storedCart()), 'the active account cart after guest sign-in').toEqual(guestLines);

    // The customer may have prices of their own: the total is what the account's net unit price gives for the kept lines.
    await shop.openProduct(CATALOG.product.slug);
    const accountVariant = await shop.readVariant(code);
    expect(accountVariant.label, 'the same variant for the account').toBe(guestVariant.label);
    const goods = netFirstTotals([
      { netUnitMinor: accountVariant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity: 2 },
    ]).goodsGrossMinor;

    await shop.openCart();
    expect(await shop.cartQuantity(accountVariant.label), 'cart quantity after the guest signed in').toBe(2);
    await shop.expectSummaryTotal(goods);

    await shop.reload();
    expect(linesOf(await shop.storedCart()), 'the cart lines after a reload').toEqual(guestLines);
    expect(await shop.cartQuantity(accountVariant.label), 'cart quantity after a reload').toBe(2);
    await shop.expectSummaryTotal(goods);
  });
});

/** The lines of a stored cart as what the shopper chose: which product and how many. */
const linesOf = (lines: readonly { sku: string; quantity: number }[]) =>
  lines.map(({ sku, quantity }) => ({ sku, quantity }));
