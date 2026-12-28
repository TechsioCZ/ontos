import { netFirstTotals } from '../lib/money.ts';
import { expect, test } from './storefront.ts';

test('AC-06-02 entering 13 on a ten-piece step explains the change and charges for 20', async ({ store }) => {
  const sku = '10093300030006';
  await store.product();
  expect(await store.startingQuantity(sku)).toBe(10);
  const netUnitMinor = (await store.nets())[sku]!;
  expect(netUnitMinor).toBeGreaterThan(0);
  const warning = await store.add(sku, 13, true);
  expect(await store.lines()).toEqual([{ sku, quantity: 20 }]);
  expect(warning, 'the customer sees both the requested and corrected count').toMatch(/\b13\b[\s\S]*\b20\b/u);
  const total = netFirstTotals([{ netUnitMinor, quantity: 20, vatRate: 21 }]);
  expect(await store.net()).toBe(total.goodsNetMinor);
  expect(await store.total()).toBe(total.goodsGrossMinor);
});
