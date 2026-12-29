import { expect, test } from '../lib/fixtures.ts';
import { openCarrierCart } from '../lib/toptrans.ts';

test(
  'AC-15-15 / DOP-05 target configuration: switching PPL to TOPTRANS clears Comgate and requires a new payment',
  { timeout: 120_000 },
  async ({ browser, shop }) => {
    await openCarrierCart(shop, browser, 'minimum');
    await shop.startGuestCheckout();
    await shop.chooseMethod('delivery', 'PPL');
    await shop.chooseMethod('payment', 'ONLINE_GATEWAY');
    await shop.chooseMethod('delivery', 'TOPTRANS');
    await expect
      .poll(async () =>
        browser.evaluate(() => ({
          bankAvailable: !!document.querySelector('input[name="payment"][value="BANK_TRANSFER_ADVANCE"]:enabled'),
          blocked: !!document.querySelector('form:has([data-sf-checkout-methods]) button[type="submit"]:disabled'),
          gateway: !!document.querySelector('input[name="payment"][value="ONLINE_GATEWAY"]'),
          selected: document.querySelector<HTMLInputElement>('input[name="payment"]:checked')?.value ?? null,
          toptrans: !!document.querySelector('input[name="delivery"][value="TOPTRANS"]:checked'),
        })),
      )
      .toEqual({ bankAvailable: true, blocked: true, gateway: false, selected: null, toptrans: true });
    await shop.chooseMethod('delivery', 'PPL');
    await expect(browser.locator('input[name="payment"][value="ONLINE_GATEWAY"]')).toBeEnabled();
    await expect(browser.locator('input[name="payment"]:checked')).toHaveCount(0);
  },
);
