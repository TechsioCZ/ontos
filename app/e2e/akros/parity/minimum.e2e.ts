import { netFirstTotals } from '../lib/money.ts';
import { expect, short, long, test } from './storefront.ts';

// Loose-piece DIN 933 variants only. Fail explicitly if a changed catalogue no longer makes the exact basket.
const baskets = [
  [
    4999,
    [
      [short, 7],
      [long, 1],
      ['10093300020016', 5],
    ],
  ],
  [
    5000,
    [
      [long, 8],
      ['10093300025020', 2],
    ],
  ],
  [
    5001,
    [
      [short, 7],
      ['10093300025020', 4],
    ],
  ],
] as const;
for (const [net, lines] of baskets) {
  test(
    `KOS-02 AC-11-02 guest order eligibility at ${(net / 100).toFixed(2)} Kč net, before submission`,
    { timeout: 180_000 },
    async ({ store, me }) => {
      await store.product();
      const nets = await store.nets();
      const expected = lines.map(([sku, quantity]) => ({ sku, quantity }));
      const totals = netFirstTotals(
        expected.map(({ sku, quantity }) => ({ quantity, netUnitMinor: nets[sku]!, vatRate: 21 })),
      );
      expect(totals.goodsNetMinor, 'fixture: the pre-cart catalogue prices must compose the boundary exactly').toBe(
        net,
      );
      for (const [index, { sku, quantity }] of expected.entries()) {
        if (index > 0) await store.product();
        expect(await store.startingQuantity(sku), `fixture: ${sku} sold by the piece`).toBe(1);
        await store.add(sku, quantity);
      }
      expect((await store.lines()).sort((a, b) => a.sku.localeCompare(b.sku))).toEqual(expected);
      expect(await store.net()).toBe(net);
      expect(await store.total()).toBe(totals.goodsGrossMinor);
      expect(await store.review(me, net), `guest order action at ${net} net minor units`).toBe(
        net < 5000 ? 'minimum' : 'allowed',
      );
    },
  );
}
