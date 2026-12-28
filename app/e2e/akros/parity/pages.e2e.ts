import { test, expect } from './storefront.ts';

test('AC-03-08 AC-03-09 A page-two edit buys exactly the chosen DIN 933 size and count', async ({ store }) => {
  await store.product();
  const first = await store.codes();
  expect(first).toHaveLength(20);
  expect(new Set(first).size).toBe(20);

  await store.next();
  // The page indicator can advance before the requested variant records arrive.
  await expect
    .poll(async () => (await store.codes()).filter((code) => !first.includes(code)).length, {
      timeout: 25_000,
      message: 'twenty new variant codes on page two',
    })
    .toBe(20);
  const second = await store.codes();
  expect(second).toHaveLength(20);
  expect(new Set(second).size).toBe(20);
  expect(second.filter((sku) => first.includes(sku))).toEqual([]);

  for (const sku of second) {
    if (!(await store.visibleBuy(sku))) continue;
    const displayed = await store.displayed(sku);
    expect(displayed, `visible size of ${sku}`).toMatch(/M\s*\d+(?:[,.]\d+)?\s*[x×]\s*\d+/iu);
    expect(displayed, `visible price of ${sku}`).toMatch(/\d\s*Kč/iu);
    expect(displayed, `visible availability of ${sku}`).toMatch(/skladem|na objednání/iu);
    const initial = await store.startingQuantity(sku);
    expect(initial).toBeGreaterThan(0);
    const quantity = initial * 2;
    await store.add(sku, quantity);
    await expect
      .poll(() => store.lines(), {
        timeout: 15000,
        message: `Expected only the chosen quantity of page-two variant ${sku}`,
      })
      .toEqual([{ sku, quantity }]);
    return;
  }
  throw new Error('No DIN 933 variant on page two offers loose pieces');
});
