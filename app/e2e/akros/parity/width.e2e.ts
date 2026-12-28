import { test, expect, short, long } from './storefront.ts';

test('WEB-03: resizing DIN 933 preserves variant order and buying controls without horizontal page scroll', async ({
  store,
  browser,
}) => {
  await store.product();
  const inventory = await store.codes();
  expect(inventory.slice(0, 2)).toEqual([short, long]);

  for (const width of [360, 768, 1440]) {
    await browser.setViewport({ width, height: 844 });
    await expect
      .poll(
        async () => ({
          codes: await store.codes(),
          firstBuy: await store.visibleBuy(short),
          ...(await browser.evaluate(() => ({
            width: window.innerWidth,
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          }))),
        }),
        { timeout: 15000, message: `DIN 933 layout at ${width}px` },
      )
      .toEqual({
        codes: inventory,
        firstBuy: true,
        width,
        overflow: false,
      });
  }
});
