import { expect, short, test } from './storefront.ts';

test('AC-06-05 typing zero removes the last line and leaves no checkout action after reload', async ({ store }) => {
  await store.product();
  await store.add(short, 2);
  expect(await store.lines()).toEqual([{ sku: short, quantity: 2 }]);

  const checkEmpty = async (stage: string) => {
    await expect
      .poll(() => store.empty(), {
        timeout: 15_000,
        message: `Empty cart message and no checkout action ${stage}`,
      })
      .toBe(true);
    expect(await store.lines(), `No remaining rows ${stage}`).toEqual([]);
  };

  await store.change(short, 0);
  await checkEmpty('after entering zero');
  await store.reload();
  await checkEmpty('after reload');
});
