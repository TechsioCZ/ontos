import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';
import { Staff } from '../lib/staff.ts';

const CODE = CATALOG.product.variantCode;
const PIECES = 3;

test(
  'a guest order goes through checkout to its confirmation and shows in the back office',
  { timeout: 300_000 },
  async ({ shop, screen, browser, me }) => {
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

    // The order, placed exactly once, and its confirmation.
    const placed = await shop.submitOrder();
    expect(placed.status, 'order submit status').toBe(200);
    expect({ total: placed.totalMinor, vat: placed.totalVatMinor }, 'amounts the order answer reports').toEqual({
      total: expected.totalGrossMinor,
      vat: expected.totalVatMinor,
    });
    const confirmation = await shop.readConfirmation();
    expect(confirmation, 'confirmation').toEqual({ orderNumber: placed.orderNumber, note: me.note });

    // Back office: the stored order and its detail page carry the customer, company, both addresses and the amounts.
    await browser.newTab();
    const staff = new Staff({ browser, screen });
    await staff.signIn();
    const stored = await staff.readOrder(placed.orderNumber);
    expect(stored.pricesIncludeVat, 'stored order is net-first').toBe(false);
    expect(
      stored.lines.map((line) => ({ sku: line.sku, quantity: line.quantity, unitPriceMinor: line.unitPriceMinor })),
      'stored lines',
    ).toEqual([{ sku: CODE, quantity: PIECES, unitPriceMinor: variant.netUnitMinor }]);
    expect({ total: stored.totalMinor, vat: stored.totalVatMinor }, 'stored amounts').toEqual({
      total: expected.totalGrossMinor,
      vat: expected.totalVatMinor,
    });
    expect(stored.billingCompany, 'stored company').toEqual({ name: me.company, ico: me.ico, dic: me.dic });
    expect(stored.contact?.email, 'stored customer e-mail').toBe(me.email);
    expect(stored.note, 'stored note').toBe(me.note);

    const detail = await staff.openOrderInUi(placed.orderNumber);
    expect(detail.heading, 'detail heading').toContain(placed.orderNumber);
    expect(detail.lines, 'detail lines').toEqual([expect.objectContaining({ code: CODE, quantity: PIECES })]);
    expect(detail.totals, 'detail totals').toEqual({
      netMinor: expected.totalNetMinor,
      vatMinor: expected.totalVatMinor,
      totalMinor: expected.totalGrossMinor,
    });
    const billing = Object.values(detail.billing?.fields ?? {}).join(' | ');
    for (const part of [
      me.email,
      me.company,
      me.ico,
      me.dic,
      me.billing.street,
      me.billing.city,
      me.billing.lastName,
    ]) {
      expect(billing, `billing block holds ${part}`).toContain(part);
    }
    const delivery = Object.values(detail.delivery?.fields ?? {}).join(' | ');
    for (const part of [me.delivery.street, me.delivery.city, me.delivery.lastName]) {
      expect(delivery, `delivery block holds ${part}`).toContain(part);
    }
  },
);
