import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

const pendingRelease = { tags: ['akros-next'], timeout: 120_000 };

test(
  'cart explains the ERP minimum and rounds loose pieces up to the next multiple',
  pendingRelease,
  async ({ shop, browser }) => {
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
    if (!hintId) throw new Error('Missing quantity description id');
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
      await expect.poll(() => shop.storedQuantity(code)).toBe(accepted);
      expect(await shop.cartQuantity(label)).toBe(accepted);
    }
  },
);

test('guest checkout offers only AKROS carriers and compatible payments', pendingRelease, async ({ shop, browser }) => {
  await shop.openProduct(CATALOG.product.slug);
  await shop.addPieces(CATALOG.product.variantCode, 3);
  await shop.openCart();
  await shop.startGuestCheckout();
  const carriers = ['DPD', 'OSOBNI_ODBER', 'PPL', 'TOPTRANS'];
  const methods = (name: string) =>
    browser.evaluate(
      (kind: string) =>
        Array.from(document.querySelectorAll<HTMLInputElement>(`input[name="${kind}"]`), (input) => input.value).sort(),
      name,
    );
  await expect.poll(() => methods('delivery')).toEqual(carriers);
  for (const carrier of carriers) {
    await shop.chooseMethod('delivery', carrier);
    // The demo gateway is optional; its availability elsewhere is not a checkout requirement.
    await expect
      .poll(
        async () => {
          const payments = (await methods('payment')) as string[];
          return {
            bank: payments.includes('BANK_TRANSFER_ADVANCE'),
            store: payments.includes('CASH_AT_STORE'),
            forbiddenGateway: carrier === 'TOPTRANS' && payments.includes('ONLINE_GATEWAY'),
          };
        },
        { message: carrier },
      )
      .toEqual({ bank: true, store: carrier === 'OSOBNI_ODBER', forbiddenGateway: false });
  }
});

test('blog opens a listed article or shows the published empty state', pendingRelease, async ({ shop, browser }) => {
  await shop.open('/cs/blog');
  await expect(browser.locator('.sf-blog-page h1')).toBeVisible();
  const card = browser.locator('.sf-blog-card').first();
  if (!(await card.count())) {
    await expect(browser.locator('.sf-blog-page section > p')).toBeVisible();
    return;
  }
  const link = card.getByRole('link');
  const href = await link.getAttribute('href');
  if (!href) throw new Error('Missing article URL');
  const destination = await browser.evaluate((url: string) => new URL(url, location.href).href, href);
  await link.click();
  await expect(browser.locator('article.sf-article h1')).toBeVisible();
  expect(await browser.evaluate(() => location.href)).toBe(destination);
});
