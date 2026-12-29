import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';

import { withDraft } from '../lib/cart-draft.ts';
import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { required, shopUrl, STABLE_SHOP_URL } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';
import type { ShopCtx } from '../lib/shop.ts';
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

const withFreshCustomer = async (
  browser: ShopCtx['browser'],
  run: (customer: Shop, session: ShopCtx) => Promise<void>,
) => {
  const device = await browser.evaluate(() => ({
    deviceScaleFactor: devicePixelRatio,
    userAgent: navigator.userAgent,
    viewport: { height: innerHeight, width: innerWidth },
  }));
  const host = await launch(web({ ...device, locale: 'cs-CZ', timezoneId: 'Europe/Prague' }), {
    app: { url: shopUrl() },
  });
  try {
    const session = await host.newSession();
    const customer = new Shop(session);
    await signInVerified(customer);
    await run(customer, session);
  } finally {
    await host.close();
  }
};

/** The lines of a stored cart as what the shopper chose: which product and how many. */
const linesOf = (lines: readonly { quantity: number; sku: string }[]) =>
  lines.map(({ quantity, sku }) => ({ quantity, sku }));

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
    await withFreshCustomer(browser, async (other, session) => {
      await other.open('/cs/kosik');
      const cart = session.screen.getByRole('button', `Odstranit košík ${name}`);
      await expect(cart).toBeVisible({ timeout: 30_000 });
      await other.reload();
      await expect(cart).toBeVisible({ timeout: 30_000 });
    });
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

test('a guest keeps the cart when signing in, and it survives a reload', async ({ browser, me, shop }) => {
  // Prove the guest's cart before touching the shared account, not after logging out of it.
  const code = CATALOG.product.variantCode;
  await shop.openProduct(CATALOG.product.slug);
  const guestVariant = await shop.readVariant(code);
  expect(linesOf(await shop.storedCart()), 'a new guest starts with an empty cart').toEqual([]);
  await shop.addPieces(code, 2);
  const guestLines = linesOf(await shop.storedCart());
  expect(guestLines, 'the guest cart before signing in').toEqual([{ quantity: 2, sku: code }]);

  // Keep the draft owner's session signed in for cleanup even if the guest cannot sign in or merge.
  await withFreshCustomer(browser, async (owner, session) => {
    await withDraft(owner, session.browser, me.token, async () => {
      expect(linesOf(await owner.storedCart()), 'the receiving draft is empty').toEqual([]);
      await signInVerified(shop, { transferGuestCart: true });
      expect(linesOf(await shop.storedCart()), 'the active account cart after guest sign-in').toEqual(guestLines);

      // The customer may have prices of their own: the total is what the account's net unit price gives for the kept lines.
      await shop.openProduct(CATALOG.product.slug);
      const accountVariant = await shop.readVariant(code);
      expect(accountVariant.label, 'the same variant for the account').toBe(guestVariant.label);
      const goods = netFirstTotals([
        { netUnitMinor: accountVariant.netUnitMinor, quantity: 2, vatRate: CZ_MARKET.vatRate },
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
});
