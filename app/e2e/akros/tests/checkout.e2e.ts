import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';

const CODE = CATALOG.product.variantCode;
const PIECES = 3;

test(
  'guest checkout shows the correct recap without submitting an order',
  { timeout: 300_000 },
  async ({ shop, me }) => {
    // Cart: the expected amounts come from the net unit price on the product page, the quantity and the tariffs in CZ_MARKET.
    await shop.openProduct(CATALOG.product.slug);
    const variant = await shop.readVariant(CODE);
    expect(variant.orderableMax, 'stock for the order').toBeGreaterThanOrEqual(PIECES);
    await shop.addPieces(CODE, PIECES);
    const expected = netFirstTotals(
      [{ netUnitMinor: variant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity: PIECES }],
      CZ_MARKET.shipping,
      CZ_MARKET.payment.feeMinor,
    );

    // Checkout: shipping and payment, then delivery details, then the recap.
    await shop.openCart();
    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', CZ_MARKET.shipping.id);
    await shop.chooseMethod('payment', CZ_MARKET.payment.id);
    const chosen = await shop.readSummary();
    expect(chosen.totalMinor, 'total with shipping and payment').toBe(expected.totalGrossMinor);
    await shop.toAddresses();
    await shop.fillAddresses({
      email: me.email,
      company: me.company,
      ico: me.ico,
      dic: me.dic,
      billing: me.billing,
      delivery: me.delivery,
      note: me.note,
    });
    await shop.toRecap();
    const recap = await shop.readRecap();
    expect(recap, 'recap').toEqual({
      quantities: [PIECES],
      shippingMinor: CZ_MARKET.shipping.grossMinor,
      netMinor: expected.totalNetMinor,
      vatMinor: expected.totalVatMinor,
      totalMinor: expected.totalGrossMinor,
      note: me.note,
    });
  },
);
