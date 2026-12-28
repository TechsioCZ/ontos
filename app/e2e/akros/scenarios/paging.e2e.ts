import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test('AC-03-08 / AC-03-09: page two adds the displayed variant and quantity to the guest cart', async ({
  shop,
  browser,
}) => {
  await shop.openProduct(CATALOG.product.slug);
  const rows = 'table[aria-rowcount] tr[aria-rowindex]';
  const codes = () =>
    browser.evaluate(
      (selector: string) =>
        Array.from(
          document.querySelectorAll(`${selector} > td:nth-child(2)`),
          (cell) => cell.getAttribute('aria-label') ?? '',
        ),
      rows,
    );
  await expect(browser.locator(rows)).toHaveCount(20);
  const first = await codes();
  expect(first).toContain(CATALOG.product.variantCode);
  await browser.locator('.sf-variant-pager li:last-child button').click();
  await expect
    .poll(async () => (await browser.locator('.sf-variant-pager button[aria-current="page"]').textContent())?.trim())
    .toBe('2');
  // The pager advances before the full variant list arrives.
  await expect(browser.locator(`${rows}[aria-rowindex="22"]`)).toBeVisible();
  await expect
    .poll(async () => (await codes()).filter((code) => code && !first.includes(code)).length, {
      timeout: 25_000,
      message: '20 later SKUs replacing the first page',
    })
    .toBe(20);

  const order = '.sf-variant-table__order--minimum';
  const candidate = browser
    .locator(
      `${rows}:has([data-available="true"]):has(${order} .sf-variant-table__buy-button:enabled) > td:nth-child(2)`,
    )
    .first();
  // The SKU column can be collapsed into the first cell. The buy control must be visible.
  await candidate.waitFor({ state: 'attached', timeout: 20_000 });
  const code = await candidate.getAttribute('aria-label');
  if (!code) throw new Error('Missing page-two SKU');
  expect(first).not.toContain(code);
  const variant = await shop.readVariant(code);
  const control = `${rows}:has(> td[aria-label="${code}"]) ${order}`;
  await expect(browser.locator(`${control} .sf-variant-table__buy-button`)).toBeVisible();
  await expect(browser.locator(control).getByRole('spinbutton')).toBeVisible();
  expect(variant.available).toBe(true);
  expect(variant.netUnitMinor).toBeGreaterThan(0);
  const quantity = Number((await browser.locator(control).getByRole('spinbutton').inputValue()).replace(/\s/gu, ''));
  expect(quantity).toBeGreaterThan(0);
  expect(await shop.storedCart()).toEqual([]);
  const requested = quantity * 2;
  expect(variant.orderableMax, 'room to edit the page-two quantity').toBeGreaterThanOrEqual(requested);
  await shop.addPieces(code, requested);
  await shop.openCart();
  expect(await shop.cartQuantity(variant.label)).toBe(requested);
  expect((await shop.storedCart()).map((line) => [line.sku, line.quantity])).toEqual([[code, requested]]);
});
