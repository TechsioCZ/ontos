import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { required } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';

test('a new customer registers, and cannot sign in until the e-mail is verified', async ({ shop, screen, me }) => {
  await shop.register({
    firstName: `AKROS-E2E-${me.token}`,
    lastName: 'Registrace',
    email: me.email,
    phone: me.billing.phone,
    password: me.password,
  });
  await expect(screen.getByRole('main').getByRole('status')).toBeVisible({ timeout: 30_000 });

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

test('a verified customer signs in, and the cart is kept across reloads and pages', async ({ shop, browser }) => {
  const signedIn = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'));
  expect({ status: signedIn.status, outcome: signedIn.body.outcome }, 'sign-in of a verified customer').toEqual({
    status: 200,
    outcome: 'SESSION_CREATED',
  });
  await shop.waitForSignInDone();

  // Creating a session does not prove that Commerce can admit this customer on the next request.
  const account = await browser.evaluate(async () => {
    const response = await fetch('/api/ontos/account', { cache: 'no-store' });
    const body = response.ok ? await response.json() : null;
    return { status: response.status, state: body?.state, hasAccount: Boolean(body?.account?.id) };
  });
  expect(account, 'the verified customer can read the account after sign-in').toEqual({
    status: 200,
    state: 'authenticated',
    hasAccount: true,
  });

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
  expect(await shop.cartQuantity(variant.label), 'signed-in cart quantity after a reload').toBe(2);
  await shop.expectSummaryTotal(goods);
});

/**
 * EXPECTED RED on a release that predates trunk commit 2072d70ed0 ("keep the guest's cart when the guest signs in"):
 * STABLE release E empties the carts on every sign-in. It turns green when that commit is released. Do not skip it.
 * On release E it fails at the sign-in step: that release has no header read of who is signed in (the read the commit
 * decides on), so `afterHeaderRead` times out naming it. Without that wait the failure is the emptied cart.
 *
 * What the commit guarantees, and so what is asserted: a browser that was a guest's keeps its cart lines when the guest
 * signs in, and the OntOS cart check then prices them for the account. Carts live only in the browser (localStorage,
 * `/api/ontos/cart` is a stateless quote), so there is no account cart to merge with or to replace: the lines of the
 * guest are the lines of the customer, same products and same quantities.
 *
 * Isolation of the shared verified customer: the storefront stores no cart per account, and every test has its own
 * browser session. This test and the signed-in cart test above (desktop and mobile, in parallel) therefore cannot see
 * each other's lines through the customer; they share only the account's credentials and prices.
 */
test('a guest keeps the cart when signing in, and it survives a reload', async ({ shop }) => {
  const code = CATALOG.product.variantCode;
  await shop.openProduct(CATALOG.product.slug);
  const guestVariant = await shop.readVariant(code);
  await shop.addPieces(code, 2);
  const guestLines = linesOf(await shop.storedCart());
  expect(guestLines, 'the guest cart before signing in').toEqual([{ sku: code, quantity: 2 }]);

  const signedIn = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'), {
    afterHeaderRead: true,
  });
  expect({ status: signedIn.status, outcome: signedIn.body.outcome }, 'sign-in of a verified customer').toEqual({
    status: 200,
    outcome: 'SESSION_CREATED',
  });
  await shop.waitForSignInDone();
  expect(linesOf(await shop.storedCart()), 'the cart lines right after the guest signed in').toEqual(guestLines);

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

/** The lines of a stored cart as what the shopper chose: which product and how many. */
const linesOf = (lines: readonly { sku: string; quantity: number }[]) =>
  lines.map(({ sku, quantity }) => ({ sku, quantity }));
