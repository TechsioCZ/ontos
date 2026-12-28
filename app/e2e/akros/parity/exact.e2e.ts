import { test, expect, long } from './storefront.ts';

test('AC-04-03 KAT-04 Enter on an exact code without choosing a suggestion selects DIN 933 M2×8 even after reload', async ({
  store,
}) => {
  const checkSelection = async (stage: string) => {
    await expect
      .poll(() => store.onProduct(), { timeout: 15_000, message: `exact SKU opens its parent after ${stage}` })
      .toBe(true);
    await expect
      .poll(() => store.selection(), {
        timeout: 15_000,
        message: `Expected ${long} to be selected on DIN 933 after ${stage}`,
      })
      .toBe(long);
  };

  await store.search(long);
  await checkSelection('Enter');
  await store.reload();
  await checkSelection('reload');
});
