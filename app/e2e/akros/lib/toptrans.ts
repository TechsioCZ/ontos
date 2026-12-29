import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { CATALOG, CZ_MARKET } from './data.ts';
import { netFirstTotals } from './money.ts';
import type { Shop, StoredCartLine } from './shop.ts';

export async function openCarrierCart(shop: Shop, browser: Browser, target: 'minimum' | 'aboveFreeShipping') {
  const { slug, variantCode } = CATALOG.product;
  const { freeShippingGoodsGrossMinor, minimumGoodsNetMinor, vatRate } = CZ_MARKET;
  const requiredNet =
    target === 'minimum'
      ? minimumGoodsNetMinor
      : Math.ceil(((freeShippingGoodsGrossMinor + 1) * 100) / (100 + vatRate));
  await shop.openProduct(slug);
  expect(await shop.storedCart(), 'isolated guest cart').toEqual([]);
  const variant = await shop.readVariant(variantCode);
  let { netUnitMinor } = variant;
  let quantity = 0;
  // Each addition is quoted for the cumulative quantity. A lower tier price can require more pieces.
  while (quantity * netUnitMinor < requiredNet) {
    expect(netUnitMinor, 'positive net unit price').toBeGreaterThan(0);
    const needed = Math.ceil(requiredNet / netUnitMinor);
    expect(variant.orderableMax, 'orderable quantity for the target').toBeGreaterThanOrEqual(needed);
    await shop.addPieces(variantCode, needed - quantity);
    quantity = needed;
    const [line] = await shop.storedCart();
    if (!line || line.sku !== variantCode) {
      throw new Error(`Missing guest cart line ${variantCode}`);
    }
    netUnitMinor = line.priceExcludingVatMinor;
  }

  await shop.openCart();
  const summary = await shop.readSummary();
  const lines: (StoredCartLine & { stockCount?: number })[] = await shop.storedCart();
  expect(lines).toHaveLength(1);
  const [line] = lines;
  if (line?.stockCount === undefined) {
    throw new Error(`Missing confirmed stock for ${variantCode}`);
  }
  expect(line).toMatchObject({ priceExcludingVatMinor: netUnitMinor, quantity, sku: variantCode, vatRate });
  // Orderable quantity includes backorders. Only the high-value basket may need one.
  if (target === 'minimum') {
    expect(line.stockCount).toBeGreaterThanOrEqual(quantity);
  }
  const state = line.stockCount < quantity ? 'backorder' : 'verified';
  await expect(browser.locator(`[data-sf-line-state="${state}"]`)).toBeVisible();
  const goods = netFirstTotals([{ netUnitMinor, quantity, vatRate }]);
  expect(goods.goodsNetMinor).toBeGreaterThanOrEqual(minimumGoodsNetMinor);
  if (target === 'aboveFreeShipping') {
    expect(goods.goodsGrossMinor).toBeGreaterThan(freeShippingGoodsGrossMinor);
  }
  const amounts = {
    goodsMinor: goods.goodsGrossMinor,
    netMinor: goods.goodsNetMinor,
    totalMinor: goods.goodsGrossMinor,
    vatMinor: goods.goodsVatMinor,
  };
  expect(summary, 'verified goods at the quantity price').toMatchObject(amounts);
  return amounts;
}
