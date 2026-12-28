import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';

const minimum = 5_000;

test(
  'AC-11-02: guest checkout blocks subminimum net goods even with VAT and paid shipping, without submitting',
  { timeout: 180_000 },
  async ({ shop, browser, me }) => {
    const { slug, variantCode } = CATALOG.product;
    await shop.openProduct(slug);
    const { label, netUnitMinor, orderableMax } = await shop.readVariant(variantCode);
    expect(netUnitMinor, 'positive guest unit price').toBeGreaterThanOrEqual(1);
    const enough = Math.ceil(minimum / netUnitMinor);
    expect(orderableMax, 'stock to cross the minimum').toBeGreaterThanOrEqual(enough);
    const totals = (quantity: number) => netFirstTotals([{ quantity, netUnitMinor, vatRate: CZ_MARKET.vatRate }]);
    const below = totals(enough - 1);
    expect(below.goodsGrossMinor, 'VAT alone must not unlock checkout').toBeGreaterThanOrEqual(minimum);

    await shop.addPieces(variantCode, enough - 1);
    await shop.openCart();
    await shop.expectSummaryTotal(below.goodsGrossMinor);
    expect((await shop.readSummary()).netMinor).toBe(below.goodsNetMinor);
    expect(below.goodsNetMinor).toBeLessThan(minimum);
    const next = browser.locator('[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]');
    // Either stop the shopper at the cart or prevent submission at recap. Never click Place order.
    if (await next.isDisabled()) {
      const reason = browser.locator('#checkout-choice-blocked');
      await expect(reason).toBeVisible();
      expect(await reason.textContent()).toMatch(/minim|alespoň|nejméně|50[,\s]/iu);
      await shop.increaseCartQuantity(label);
      await shop.expectSummaryTotal(totals(enough).goodsGrossMinor);
      expect((await shop.readSummary()).netMinor).toBe(totals(enough).goodsNetMinor);
      await expect(next).toBeEnabled();
      return;
    }
    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', CZ_MARKET.shipping.id);
    await shop.chooseMethod('payment', CZ_MARKET.payment.id);
    await shop.toAddresses();
    await shop.fillAddresses(me);
    await shop.openRecap();
    const recap = await shop.readRecap();
    expect(recap.quantities).toEqual([enough - 1]);
    expect(recap.shippingMinor).toBeGreaterThan(0);
    const submit = browser.locator('form[data-sf-checkout-review] button[data-sf-checkout-action][type="submit"]');
    await expect(submit).toBeDisabled();
    await expect(browser.locator('#review-blocked')).toBeVisible();
    expect(await browser.locator('#review-blocked').textContent()).toMatch(/minim|alespoň|nejméně|50[,\s]/iu);
  },
);
