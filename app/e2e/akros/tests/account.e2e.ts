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

test('a verified customer signs in, and the cart is kept across reloads and pages', async ({ shop }) => {
  const signedIn = await shop.signIn(required('AKROS_CUSTOMER_EMAIL'), required('AKROS_CUSTOMER_PASSWORD'));
  expect({ status: signedIn.status, outcome: signedIn.body.outcome }, 'sign-in of a verified customer').toEqual({
    status: 200,
    outcome: 'SESSION_CREATED',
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
