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
    // The last totals can still be displayed while the new step rechecks its quote. A temporarily
    // disabled button (or an unrelated error) is not evidence that the order minimum was enforced.
    async function blockedByMinimum(selector: string, reason: string) {
      const button = browser.locator(selector);
      const explanation = browser.locator(reason);
      const decision = async () => {
        if (await button.isEnabled()) return 'allowed';
        if (
          (await explanation.isVisible()) &&
          /minim|alespoň|nejméně|50[,\s]/iu.test((await explanation.textContent()) ?? '')
        )
          return 'minimum';
        return 'pending';
      };
      await expect(button).toBeVisible();
      await expect
        .poll(decision, { timeout: 30_000, message: 'settled checkout decision, not just a pending quote' })
        .not.toBe('pending');
      return (await decision()) === 'minimum';
    }
    const next = '[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]';
    // Either stop the shopper at the cart or prevent submission at recap. Never click Place order.
    if (await blockedByMinimum(next, '#checkout-choice-blocked')) {
      await shop.increaseCartQuantity(label);
      await shop.expectSummaryTotal(totals(enough).goodsGrossMinor);
      expect((await shop.readSummary()).netMinor).toBe(totals(enough).goodsNetMinor);
      await expect(browser.locator(next)).toBeEnabled();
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
    const submit = 'form[data-sf-checkout-review] button[data-sf-checkout-action][type="submit"]';
    expect(
      await blockedByMinimum(submit, '#review-blocked'),
      `block submit at ${below.goodsNetMinor} net minor units`,
    ).toBe(true);
  },
);
