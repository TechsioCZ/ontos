import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test('AC-06-05 typing zero removes the guest cart line even after reload', async ({ shop, browser, screen }) => {
  const { slug, variantCode } = CATALOG.product;
  await shop.openProduct(slug);
  const variant = await shop.readVariant(variantCode);
  expect(await shop.storedCart(), 'isolated guest starts with an empty cart').toEqual([]);
  await shop.addPieces(variantCode, 2);
  await shop.openCart();
  expect(await shop.cartQuantity(variant.label), 'fixture: two pieces in the editable cart line').toBe(2);

  const expectEmptyCart = async (stage: string) => {
    await expect
      .poll(
        async () =>
          (await browser.locator('section:has(> h1) > p').allTextContents()).includes('Košík je zatím prázdný.'),
        {
          timeout: 15_000,
          message: `ready cart shows the empty state ${stage}`,
        },
      )
      .toBe(true);
    await expect(screen.getByRole('table', 'Položky objednávky')).toHaveCount(0);
    await expect
      .poll(async () => (await shop.storedCart()).length, {
        timeout: 15_000,
        message: `no guest lines persisted ${stage}`,
      })
      .toBe(0);
  };

  await shop.setCartQuantity(variant.label, 0);
  await expectEmptyCart('after entering zero and blurring');
  await shop.reload();
  await expectEmptyCart('after reload');
});
