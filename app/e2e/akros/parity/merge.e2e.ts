import { netFirstTotals } from '../lib/money.ts';
import { expect, short, test } from './storefront.ts';

test('Adding DIN 933 M2×5 twice keeps one line and the combined gross total after reload', async ({ store }) => {
  await store.product();
  const netUnitMinor = (await store.nets())[short];
  if (!netUnitMinor || netUnitMinor < 0) throw new Error(`Missing positive net price for ${short}`);

  const checkCart = async (quantity: number) => {
    const expected = netFirstTotals([{ netUnitMinor, quantity, vatRate: 21 }]);
    await expect
      .poll(() => store.lines(), { timeout: 15000, message: `One ${short} line with ${quantity} pieces` })
      .toEqual([{ sku: short, quantity }]);
    expect(await store.total()).toBe(expected.goodsGrossMinor);
  };

  await store.add(short, 2);
  await checkCart(2);
  await store.product();
  await store.add(short, 3);
  await checkCart(5);
  await store.reload();
  await checkCart(5);
});
