import { netFirstTotals } from '../lib/money.ts';
import { test, expect, short, long } from './storefront.ts';

test('AC-03-07 editing M2×5 leaves M2×8 quantity and line price unchanged across reload', async ({ store }) => {
  await store.product();
  const nets = await store.nets();
  expect(nets[short]).toBe(255);
  expect(nets[long]).toBe(424);
  await store.add(short, 2);
  await store.product();
  await store.add(long, 3);
  const checkCart = async (quantity: number) => {
    const expected = [
      { sku: short, quantity },
      { sku: long, quantity: 3 },
    ];
    const priced = expected.map(({ sku, quantity }) => ({ netUnitMinor: nets[sku]!, quantity, vatRate: 21 }));
    expect((await store.lines()).sort((a, b) => a.sku.localeCompare(b.sku))).toEqual(expected);
    for (const [index, line] of expected.entries()) {
      expect(await store.lineGross(line.sku), `extended gross for ${line.sku}`).toBe(
        netFirstTotals([priced[index]!]).goodsGrossMinor,
      );
    }
    expect(await store.total()).toBe(netFirstTotals(priced).goodsGrossMinor);
  };
  await checkCart(2);
  await store.change(short, 7);
  await checkCart(7);
  await store.reload();
  await checkCart(7);
});
