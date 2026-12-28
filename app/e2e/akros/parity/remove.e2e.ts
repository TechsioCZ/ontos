import { netFirstTotals } from '../lib/money.ts';
import { test, expect, short, long } from './storefront.ts';

test('KOS-01 removing M2×5 keeps the edited M2×8 quantity and total after reload', async ({ store }) => {
  await store.product();
  const nets = await store.nets();
  await store.add(short, 2);
  await store.product();
  await store.add(long, 3);
  await store.change(long, 5);

  const kept = { sku: long, quantity: 5 };
  const removed = { sku: short, quantity: 2 };
  const gross = (lines: (typeof kept)[]) =>
    netFirstTotals(lines.map(({ sku, quantity }) => ({ netUnitMinor: nets[sku]!, quantity, vatRate: 21 })))
      .goodsGrossMinor;
  const both = [removed, kept];
  expect((await store.lines()).sort((a, b) => a.sku.localeCompare(b.sku))).toEqual(both);
  expect(await store.total()).toBe(gross(both));

  await store.remove(short);
  const expectOnlyLong = async () => {
    expect(await store.lines()).toEqual([kept]);
    expect(await store.total()).toBe(gross([kept]));
  };
  await expectOnlyLong();
  await store.reload();
  await expectOnlyLong();
});
