import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';
import type { Shop } from '../lib/shop.ts';

const CODE = CATALOG.product.variantCode;

async function addMinimumGoods(shop: Shop) {
  await shop.openProduct(CATALOG.product.slug);
  const { netUnitMinor, orderableMax } = await shop.readVariant(CODE);
  expect(netUnitMinor).toBeGreaterThan(0);
  const quantity = Math.ceil(CZ_MARKET.minimumGoodsNetMinor / netUnitMinor);
  expect(orderableMax, 'orderable quantity for the minimum').toBeGreaterThanOrEqual(quantity);
  await shop.addPieces(CODE, quantity);
  return { netUnitMinor, quantity, vatRate: CZ_MARKET.vatRate };
}

test(
  'guest checkout shows the correct recap without submitting an order',
  { timeout: 300_000 },
  async ({ shop, me }) => {
    // Cart: the expected amounts come from the net unit price on the product page, the quantity and the tariffs in CZ_MARKET.
    const line = await addMinimumGoods(shop);
    const expected = netFirstTotals([line], CZ_MARKET.shipping, CZ_MARKET.payment.feeMinor);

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
      quantities: [line.quantity],
      shippingMinor: CZ_MARKET.shipping.grossMinor,
      netMinor: expected.totalNetMinor,
      vatMinor: expected.totalVatMinor,
      totalMinor: expected.totalGrossMinor,
      note: me.note,
    });
  },
);

test(
  'DOP-11 guest checkout reprices COD once when switching PPL to DPD and back below free shipping',
  { tags: ['akros-next'], timeout: 300_000 },
  async ({ shop, browser }) => {
    const { shipping: ppl, dpdShipping: dpd, payment: bank } = CZ_MARKET;
    const { quantity } = await addMinimumGoods(shop);
    await shop.openCart();
    const cart = await shop.readSummary();
    // Orderable quantity can include backorders. Require an in-stock line at its verified quantity price.
    await expect(browser.locator('[data-sf-line-state="verified"]')).toBeVisible();
    const [line] = await shop.storedCart();
    if (!line || line.sku !== CODE) throw new Error(`Missing guest cart line ${CODE}`);
    expect(line.quantity).toBe(quantity);
    expect(line.vatRate).toBe(CZ_MARKET.vatRate);
    const lines = [{ quantity, netUnitMinor: line.priceExcludingVatMinor, vatRate: CZ_MARKET.vatRate }];
    const goods = netFirstTotals(lines);
    expect(cart.netMinor).toBe(goods.goodsNetMinor);
    expect(cart.vatMinor).toBe(goods.goodsVatMinor);
    expect(cart.goodsMinor).toBe(goods.goodsGrossMinor);
    expect(cart.totalMinor).toBe(goods.goodsGrossMinor);
    expect(goods.goodsNetMinor).toBeGreaterThanOrEqual(CZ_MARKET.minimumGoodsNetMinor);
    expect(goods.goodsGrossMinor).toBeLessThan(CZ_MARKET.freeShippingGoodsGrossMinor);

    const checkPayment = async (carrier: typeof ppl | typeof dpd, payment: 'CASH_ON_DELIVERY' | typeof bank.id) => {
      await shop.chooseMethod('payment', payment);
      const fee = payment === bank.id ? bank.feeMinor : carrier.codMinor;
      const expected = netFirstTotals(lines, carrier, fee);
      await expect
        .poll(() => shop.readSummary(), { timeout: 30_000, message: `${carrier.id} with ${payment}` })
        .toEqual({
          goodsMinor: goods.goodsGrossMinor,
          shippingAndPaymentMinor: carrier.grossMinor + fee,
          vatMinor: expected.totalVatMinor,
          netMinor: expected.totalNetMinor,
          totalMinor: expected.totalGrossMinor,
        });
      expect(await shop.selectedMethodPrice('delivery', carrier.id)).toBe(carrier.grossMinor);
      if (payment === 'CASH_ON_DELIVERY') expect(await shop.selectedMethodPrice('payment', payment)).toBe(fee);
    };

    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', ppl.id);
    await checkPayment(ppl, bank.id);
    await checkPayment(ppl, 'CASH_ON_DELIVERY');
    await shop.chooseMethod('delivery', dpd.id);
    await checkPayment(dpd, 'CASH_ON_DELIVERY');
    await checkPayment(dpd, bank.id);
    await checkPayment(dpd, 'CASH_ON_DELIVERY');
    await shop.chooseMethod('delivery', ppl.id);
    await checkPayment(ppl, 'CASH_ON_DELIVERY');
    await checkPayment(ppl, bank.id);
  },
);
