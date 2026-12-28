import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';

test(
  'AC-15-07 AC-15-09 guest summary: DPD 150 Kč plus COD 50 Kč once, removed on bank transfer',
  { timeout: 180_000 },
  async ({ shop }) => {
    const { slug, variantCode } = CATALOG.product;
    await shop.openProduct(slug);
    const { netUnitMinor, orderableMax } = await shop.readVariant(variantCode);
    expect(netUnitMinor).toBeGreaterThan(0);
    const quantity = Math.ceil(5_000 / netUnitMinor);
    expect(orderableMax).toBeGreaterThanOrEqual(quantity);
    await shop.addPieces(variantCode, quantity);
    await shop.openCart();
    const cart = await shop.readSummary();
    if (cart.netMinor === null || cart.goodsMinor === null) throw new Error('Missing verified cart amounts');
    expect(cart.netMinor).toBeGreaterThanOrEqual(5_000);
    expect(cart.goodsMinor).toBeLessThan(300_000);
    expect(cart.totalMinor).toBe(cart.goodsMinor);

    // Use the verified post-discount goods net: VAT rounds once per rate, including freight.
    const lines = [{ quantity: 1, netUnitMinor: cart.netMinor, vatRate: CZ_MARKET.vatRate }];
    const dpd = { grossMinor: 15_000, vatRate: CZ_MARKET.vatRate };
    const prepaid = netFirstTotals(lines, dpd).totalGrossMinor;
    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', 'DPD');
    await shop.chooseMethod('payment', CZ_MARKET.payment.id);
    await shop.expectSummaryTotal(prepaid);
    await shop.chooseMethod('payment', 'CASH_ON_DELIVERY');
    await shop.expectSummaryTotal(prepaid + 5_000);
    expect((await shop.readSummary()).goodsMinor).toBe(cart.goodsMinor);
    await shop.chooseMethod('payment', CZ_MARKET.payment.id);
    await shop.expectSummaryTotal(prepaid);
    expect((await shop.readSummary()).goodsMinor).toBe(cart.goodsMinor);
  },
);
