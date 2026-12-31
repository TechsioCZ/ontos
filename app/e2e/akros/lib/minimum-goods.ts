import { expect } from 'e2e';
import { CATALOG, CZ_MARKET } from './data.ts';
import type { Shop } from './shop.ts';

/** Puts the smallest quantity that reaches the order minimum into the cart: the checkout opens only from there on. */
export async function addMinimumGoods(shop: Shop) {
  const code = CATALOG.product.variantCode;
  await shop.openProduct(CATALOG.product.slug);
  const { netUnitMinor, orderableMax } = await shop.readVariant(code);
  expect(netUnitMinor).toBeGreaterThan(0);
  const quantity = Math.ceil(CZ_MARKET.minimumGoodsNetMinor / netUnitMinor);
  expect(orderableMax, 'orderable quantity for the minimum').toBeGreaterThanOrEqual(quantity);
  await shop.addPieces(code, quantity);
  return { netUnitMinor, quantity, vatRate: CZ_MARKET.vatRate };
}
