import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { openCarrierCart } from '../lib/toptrans.ts';

const pendingRelease = { tags: ['akros-next'], timeout: 120_000 };

test(
  'cart explains the ERP minimum and rounds loose pieces up to the next multiple',
  pendingRelease,
  async ({ browser, shop }) => {
    // DIN 933 A2 M3 × 6: MINIMUM_MULTIPLE, minimumQuantity = quantityStep = 10 on the product page.
    const code = '10093300030006';
    await shop.openProduct(CATALOG.product.slug);
    const { label } = await shop.readVariant(code);
    await shop.addPieces(code, 20);
    await shop.openCart();
    const quantity = browser.locator('[data-sf-cart-line-quantity]').getByRole('spinbutton');
    await expect(quantity).toHaveAttribute('aria-valuemin', '10');
    const hint = browser.locator('[data-sf-cart-quantity-details]');
    await expect(hint).toBeVisible();
    const hintId = await hint.getAttribute('id');
    if (!hintId) {
      throw new Error('Missing quantity description id');
    }
    await expect(quantity).toHaveAttribute('aria-describedby', hintId);
    const copy = browser.locator('[data-sf-cart-quantity-copy] > span:first-child');
    const hintedQuantities = async () => ((await copy.textContent())?.match(/\d+/gu) ?? []).map(Number);
    await expect.poll(hintedQuantities).toEqual([10]);
    for (const [requested, accepted] of [
      [3, 10],
      [13, 20],
    ] as const) {
      await shop.setCartQuantity(label, requested);
      await expect.poll(hintedQuantities).toEqual([requested, accepted]);
      await expect.poll(async () => shop.storedQuantity(code)).toBe(accepted);
      expect(await shop.cartQuantity(label)).toBe(accepted);
    }
  },
);

test('guest checkout offers only AKROS carriers and compatible payments', pendingRelease, async ({ browser, shop }) => {
  await openCarrierCart(shop, browser, 'minimum');
  await shop.startGuestCheckout();
  const carriers = ['DPD', 'OSOBNI_ODBER', 'PPL', 'TOPTRANS'];
  const methods = async (name: string) =>
    browser.evaluate(
      (kind: string) =>
        Array.from(document.querySelectorAll<HTMLInputElement>(`input[name="${kind}"]`), (input) => input.value).sort(),
      name,
    );
  await expect.poll(async () => methods('delivery')).toEqual(carriers);
  for (const carrier of carriers) {
    await shop.chooseMethod('delivery', carrier);
    // The demo gateway is optional; its availability elsewhere is not a checkout requirement.
    await expect
      .poll(
        async () => {
          const payments = await methods('payment');
          return {
            bank: payments.includes('BANK_TRANSFER_ADVANCE'),
            forbiddenGateway: carrier === 'TOPTRANS' && payments.includes('ONLINE_GATEWAY'),
            store: payments.includes('CASH_AT_STORE'),
          };
        },
        { message: carrier },
      )
      .toEqual({ bank: true, forbiddenGateway: false, store: carrier === 'OSOBNI_ODBER' });
  }
});

test(
  'DOP-14 guest TOPTRANS estimate above free shipping includes COD without booking freight',
  { tags: ['akros-next'], timeout: 300_000 },
  async ({ browser, shop }) => {
    const goods = await openCarrierCart(shop, browser, 'aboveFreeShipping');
    const summary = '[data-sf-checkout-summary="ready"]';
    const estimate = browser.locator(`${summary} [data-sf-toptrans-estimate]`);
    const freight = browser.locator(`${summary} dl dd`).nth(1);
    const deliveryPrice = browser.locator(
      '[data-sf-checkout-method="delivery"]:has(input:checked) [data-sf-checkout-method-price]',
    );
    const checkPpl = async () => {
      await shop.chooseMethod('delivery', CZ_MARKET.shipping.id);
      // The free badge renders its Czech label in uppercase; the browser matcher reads innerText.
      await expect(deliveryPrice).toHaveText('ZDARMA');
      await expect(deliveryPrice).toHaveAttribute('data-free', 'true');
      await expect(estimate).toHaveCount(0);
      await expect(freight).not.toContainText(/potvrd|od\s+240/iu);
      expect(await shop.readSummary()).toEqual({ ...goods, shippingAndPaymentMinor: 0 });
    };

    await shop.startGuestCheckout();
    await checkPpl();
    await shop.chooseMethod('delivery', 'TOPTRANS');
    await expect(browser.locator('input[name="payment"][value="ONLINE_GATEWAY"]')).toHaveCount(0);
    await shop.chooseMethod('payment', 'CASH_ON_DELIVERY');
    await expect(browser.locator('form:has([data-sf-checkout-methods]) button[type="submit"]')).toBeEnabled();
    await expect(deliveryPrice).toHaveText(/^od\s+240\s+Kč$/iu);
    await expect(deliveryPrice).not.toHaveAttribute('data-free', 'true');
    await expect(estimate).toBeVisible();
    await expect(estimate).toHaveText(/^od\s+240\s+Kč$/iu);
    await expect(browser.locator(summary)).toContainText(/Přesnou cenu dopravy vám potvrdíme/iu);
    await expect(browser.locator(summary)).toContainText(/Dobírka je v ceně dopravy/iu);
    await expect(browser.locator(`${summary} dl dt`).last()).toHaveText('Zboží s DPH bez dopravy');
    const cod = browser.locator('[data-sf-checkout-method="payment"]:has(input[value="CASH_ON_DELIVERY"]:checked)');
    await expect(cod).toBeVisible();
    await expect(cod).not.toContainText(/\d+\s*Kč/iu);
    // The estimate is displayed, not charged: neither freight nor COD changes net, VAT or gross.
    expect(await shop.readSummary()).toEqual({ ...goods, shippingAndPaymentMinor: null });
    await checkPpl();
    await expect(cod).toBeVisible();
  },
);

test('blog opens a listed article or shows the published empty state', pendingRelease, async ({ browser, shop }) => {
  await shop.open('/cs/blog');
  await expect(browser.locator('.sf-blog-page h1')).toBeVisible();
  const card = browser.locator('.sf-blog-card').first();
  if (!(await card.count())) {
    await expect(browser.locator('.sf-blog-page section > p')).toBeVisible();
    return;
  }
  const link = card.getByRole('link');
  const href = await link.getAttribute('href');
  if (!href) {
    throw new Error('Missing article URL');
  }
  const destination = await browser.evaluate((url: string) => new URL(url, location.href).href, href);
  await link.click();
  await expect(browser.locator('article.sf-article h1')).toBeVisible();
  expect(await browser.evaluate(() => location.href)).toBe(destination);
});
