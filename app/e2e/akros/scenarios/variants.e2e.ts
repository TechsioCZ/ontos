import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';

test('AC-03-07 DIN 933 lengths keep separate quantities and unit prices after editing and reloading', async ({
  shop,
}) => {
  await shop.openProduct(CATALOG.product.slug);
  const short = await shop.readVariant(CATALOG.product.variantCode);
  const long = await shop.readVariant('10093300020008');
  expect(short.label === long.label, 'distinct length labels').toBe(false);
  await shop.addPieces(short.code, 2);
  await shop.addPieces(long.code, 1);
  await shop.openCart();

  const checkLines = async (shortQuantity: number) => {
    const expected = [
      { sku: short.code, quantity: shortQuantity, netUnitMinor: short.netUnitMinor, vatRate: CZ_MARKET.vatRate },
      { sku: long.code, quantity: 1, netUnitMinor: long.netUnitMinor, vatRate: CZ_MARKET.vatRate },
    ];
    await shop.expectSummaryTotal(netFirstTotals(expected).goodsGrossMinor);
    expect(await shop.cartQuantity(short.label), short.code).toBe(shortQuantity);
    expect(await shop.cartQuantity(long.label), long.code).toBe(1);
    const lines = await shop.storedCart();
    expect(lines.length, 'two separate guest cart lines').toBe(2);
    for (const { sku, quantity, netUnitMinor } of expected) {
      const line = lines.find((entry) => entry.sku === sku);
      expect(line?.quantity, `pieces of ${sku}`).toBe(quantity);
      expect(line?.priceExcludingVatMinor, `net unit price of ${sku}`).toBe(netUnitMinor);
    }
  };

  await checkLines(2);
  await shop.setCartQuantity(short.label, 9);
  await checkLines(9);
  await shop.reload();
  await checkLines(9);
});
