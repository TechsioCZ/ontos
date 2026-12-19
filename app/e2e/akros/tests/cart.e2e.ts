import { CATALOG, CZ_MARKET } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import { netFirstTotals } from '../lib/money.ts';

const CODE = CATALOG.product.variantCode;

test('adding to the cart and changing the quantity keeps totals = unit price × quantity', async ({ shop }) => {
  await shop.openProduct(CATALOG.product.slug);
  const variant = await shop.readVariant(CODE);
  const goodsGross = (quantity: number) =>
    netFirstTotals([{ netUnitMinor: variant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity }]).goodsGrossMinor;

  await shop.addPieces(CODE, 3);
  expect(
    (await shop.storedCart()).map((line) => line.vatRate),
    'VAT rate of the cart line',
  ).toEqual([CZ_MARKET.vatRate]);

  await shop.openCart();
  expect(await shop.cartQuantity(variant.label), 'cart line quantity').toBe(3);
  await shop.expectSummaryTotal(goodsGross(3));

  await shop.increaseCartQuantity(variant.label);
  await shop.expectSummaryTotal(goodsGross(4));
  expect(await shop.cartQuantity(variant.label), 'quantity after +').toBe(4);

  await shop.setCartQuantity(variant.label, 10);
  await shop.expectSummaryTotal(goodsGross(10));
  expect(await shop.cartQuantity(variant.label), 'typed quantity').toBe(10);

  await shop.decreaseCartQuantity(variant.label);
  await shop.expectSummaryTotal(goodsGross(9));
  expect(await shop.cartQuantity(variant.label), 'quantity after −').toBe(9);

  const summary = await shop.readSummary();
  const expected = netFirstTotals([{ netUnitMinor: variant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity: 9 }]);
  expect({ net: summary.netMinor, vat: summary.vatMinor, total: summary.totalMinor }, 'summary of 9 pieces').toEqual({
    net: expected.goodsNetMinor,
    vat: expected.goodsVatMinor,
    total: expected.goodsGrossMinor,
  });
});

test('a guest cart survives a reload', async ({ shop }) => {
  await shop.openProduct(CATALOG.product.slug);
  const variant = await shop.readVariant(CODE);
  await shop.addPieces(CODE, 2);
  await shop.openCart();
  await shop.expectSummaryTotal(
    netFirstTotals([{ netUnitMinor: variant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity: 2 }]).goodsGrossMinor,
  );

  await shop.reload();

  expect(await shop.cartQuantity(variant.label), 'cart line quantity after the reload').toBe(2);
  await shop.expectSummaryTotal(
    netFirstTotals([{ netUnitMinor: variant.netUnitMinor, vatRate: CZ_MARKET.vatRate, quantity: 2 }]).goodsGrossMinor,
  );
});
