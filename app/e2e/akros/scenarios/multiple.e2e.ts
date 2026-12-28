import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test(
  'AC-06-02 product detail rounds 13 pieces up to 20 and warns before adding',
  { timeout: 120_000 },
  async ({ shop, browser }) => {
    const code = '10093300030006';
    await shop.openProduct(CATALOG.product.slug);
    const variant = await shop.readVariant(code);
    expect(variant.orderableMax).toBeGreaterThanOrEqual(20);
    const order = `table[aria-rowcount] tr[aria-rowindex]:has(> td[aria-label="${code}"]) .sf-variant-table__order--minimum`;
    const quantity = browser.locator(order).getByRole('spinbutton');
    const buy = browser.locator(`${order} .sf-variant-table__buy-button`);
    await expect(buy).toBeEnabled({ timeout: 15_000 });
    expect(await browser.locator(`${order} [id$="-hint"]`).textContent()).toMatch(/Odběr po\s+10\b/u);

    await quantity.fill('13');
    await quantity.press('Tab');
    await expect(quantity).toHaveValue('20');
    const warning = browser.locator(`${order} :is([role="alert"], [role="status"])`);
    await expect(warning).toBeVisible();
    expect(await warning.textContent()).toMatch(/\b13\b[\s\S]*\b20\b/u);
    expect(await shop.storedQuantity(code)).toBe(0);
    await buy.click();
    await expect.poll(() => shop.storedQuantity(code), { timeout: 20_000 }).toBe(20);
  },
);
