import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import type { StoredCartLine } from '../lib/shop.ts';

type GuestLine = StoredCartLine & {
  minimumQuantity: number;
  quantityStep?: number;
  stockCount: number;
  unit: string;
};

test(
  'AC-08-05 guest cart retains stock plus one and explains the one-piece shortfall',
  { timeout: 120_000 },
  async ({ shop, browser }) => {
    const { slug, variantCode: code } = CATALOG.product;
    await shop.openProduct(slug);
    const { label, available } = await shop.readVariant(code);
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
    const lines = (await shop.storedCart()) as GuestLine[];
    const line = lines[0];
    if (
      lines.length !== 1 ||
      !line ||
      line.sku !== code ||
      line.unit !== 'ks' ||
      (line.quantityStep ?? line.minimumQuantity) !== 1 ||
      !Number.isSafeInteger(line.stockCount) ||
      line.stockCount < 1 ||
      line.stockCount > 10_000
    ) {
      throw new Error(`FIXTURE ABSENT: need isolated ${code}, step 1 ks, confirmed stock 1–10 000 ks`);
    }
    const requested = line.stockCount + 1;
    await shop.setCartQuantity(label, requested);
    await expect.poll(() => shop.storedQuantity(code)).toBe(requested);
    expect(await shop.cartQuantity(label)).toBe(requested);
    const warning = browser.locator('[data-sf-cart-quantity-details]');
    await expect(warning).toBeVisible();
    const text = (await warning.textContent())?.replace(/\s+/gu, ' ') ?? '';
    expect(text).toMatch(new RegExp(`(?:skladem ${line.stockCount} ks|\\b${line.stockCount} ks skladem)`, 'iu'));
    expect(text).toMatch(/\b1 ks (?:je )?na objednání/iu);
  },
);
