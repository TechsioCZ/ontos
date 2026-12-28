import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test(
  'AC-15-15 / DOP-05 target configuration: switching PPL to TOPTRANS clears Comgate and requires a new payment',
  { timeout: 120_000 },
  async ({ shop, browser }) => {
    await shop.openProduct(CATALOG.product.slug);
    const { netUnitMinor, orderableMax } = await shop.readVariant(CATALOG.product.variantCode);
    expect(netUnitMinor).toBeGreaterThan(0);
    const quantity = Math.ceil(5_000 / netUnitMinor);
    expect(orderableMax).toBeGreaterThanOrEqual(quantity);
    await shop.addPieces(CATALOG.product.variantCode, quantity);
    await shop.openCart();
    expect((await shop.readSummary()).netMinor ?? 0, 'minimum before payment selection').toBeGreaterThanOrEqual(5_000);
    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', 'PPL');
    await shop.chooseMethod('payment', 'ONLINE_GATEWAY');
    await shop.chooseMethod('delivery', 'TOPTRANS');
    await expect
      .poll(() =>
        browser.evaluate(() => ({
          toptrans: !!document.querySelector('input[name="delivery"][value="TOPTRANS"]:checked'),
          bankAvailable: !!document.querySelector('input[name="payment"][value="BANK_TRANSFER_ADVANCE"]:enabled'),
          gateway: !!document.querySelector('input[name="payment"][value="ONLINE_GATEWAY"]'),
          selected: document.querySelector<HTMLInputElement>('input[name="payment"]:checked')?.value ?? null,
          blocked: !!document.querySelector('form:has([data-sf-checkout-methods]) button[type="submit"]:disabled'),
        })),
      )
      .toEqual({ toptrans: true, bankAvailable: true, gateway: false, selected: null, blocked: true });
  },
);
