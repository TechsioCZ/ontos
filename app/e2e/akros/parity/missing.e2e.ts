import { test, expect } from './storefront.ts';

test('AC-04-04: DIN 933 finds the A2 bolts again after a search with no matches', async ({ store }) => {
  const bolts = /\/srouby-se-sestihrannou-hlavou-din-933-a2(?:[^a-z0-9-]|$)/u;
  const findsBolts = async () => (await store.results('DIN 933')).some((hit) => bolts.test(hit));

  expect(await findsBolts()).toBe(true);

  await store.search('zzzznosuchproduct');
  expect(await store.noResults()).toBe(true);

  expect(await findsBolts()).toBe(true);
});
