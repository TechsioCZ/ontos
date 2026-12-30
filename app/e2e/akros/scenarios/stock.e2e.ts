import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import type { StoredCartLine } from '../lib/shop.ts';

type GuestLine = StoredCartLine & {
  minimumQuantity?: number;
  quantityStep?: number;
  stockCount?: number;
  unit?: string;
};

const confirmedStock = (line: GuestLine | undefined, code: string) => {
  if (!line || line.sku !== code || line.unit !== 'ks' || (line.quantityStep ?? line.minimumQuantity) !== 1) {
    return null;
  }
  const { stockCount } = line;
  return stockCount !== undefined && Number.isSafeInteger(stockCount) && stockCount >= 1 && stockCount <= 10_000
    ? stockCount
    : null;
};

test(
  'AC-08-05 guest cart retains stock plus one and explains the one-piece shortfall',
  { timeout: 120_000 },
  async ({ browser, shop }) => {
    const { slug, variantCode: code } = CATALOG.product;
    await shop.openProduct(slug);
    const { available, label } = await shop.readVariant(code);
    const input = browser
      .locator(
        `table[aria-rowcount] tr[aria-rowindex]:has(> td[aria-label="${code}"]) .sf-variant-table__order--minimum`,
      )
      .getByRole('spinbutton');
    if (!available || (await input.getAttribute('aria-valuemin')) !== '1') {
      throw new Error(`FIXTURE ABSENT: ${code} must be available as a single loose piece`);
    }
    await shop.addPieces(code, 1);
    await shop.openCart();
    const lines = await shop.storedCart();
    const stock = confirmedStock(lines[0], code);
    if (lines.length !== 1 || stock === null) {
      throw new Error(`FIXTURE ABSENT: need isolated ${code}, step 1 ks, confirmed stock 1–10 000 ks`);
    }
    const requested = stock + 1;
    await shop.setCartQuantity(label, requested);
    await expect.poll(async () => await shop.storedQuantity(code)).toBe(requested);
    expect(await shop.cartQuantity(label)).toBe(requested);
    const warning = browser.locator('[data-sf-line-state="backorder"]');
    await expect(warning).toBeVisible();
    // Czech balances can have a non-breaking thousands separator, e.g. 1 480 ks.
    const displayed = await warning.textContent();
    const text = displayed
      ?.replaceAll(/(?<=\d)\s+(?=\d{3}\b)/gu, '')
      .replaceAll(/\s+/gu, ' ')
      .trim();
    expect(text).toBe(`${stock} ks skladem, 1 ks na objednání. Cena se může změnit do odeslání objednávky.`);
    await shop.decreaseCartQuantity(label);
    await expect.poll(async () => await shop.storedQuantity(code)).toBe(stock);
    await expect(browser.locator('[data-sf-line-state="verified"]')).toBeVisible();
    await expect(warning).toHaveCount(0);
  },
);
