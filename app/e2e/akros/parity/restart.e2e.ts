import { netFirstTotals } from '../lib/money.ts';
import { test, expect, short, long } from './storefront.ts';

test('KOS-03 AC-11-01 removing the last line leaves only the new variant and its price on restart', async ({
  store,
}) => {
  await store.product();
  await store.add(short, 7);
  expect(await store.lines()).toEqual([{ sku: short, quantity: 7 }]);
  await store.remove(short);
  expect(await store.empty()).toBe(true);
  expect(await store.lines()).toEqual([]);

  await store.product();
  await store.cart();
  expect(await store.empty()).toBe(true);
  expect(await store.lines()).toEqual([]);

  await store.product();
  const netUnitMinor = (await store.nets())[long]!;
  expect(netUnitMinor).toBeGreaterThan(0);
  const { goodsGrossMinor } = netFirstTotals([{ netUnitMinor, quantity: 2, vatRate: 21 }]);
  await store.add(long, 2);
  expect(await store.lines()).toEqual([{ sku: long, quantity: 2 }]);
  expect(await store.total()).toBe(goodsGrossMinor);
});
