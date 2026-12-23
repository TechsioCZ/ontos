import { Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { suggestionErrorOf, suggestionGroupsOf, suggestionsMessageOf } from '../../src/search/suggestion-groups.ts';
import { labelsOf } from '../../src/storefront/labels.ts';

const labels = labelsOf('cs-CZ');
const url = 'https://shop.example.test/p?variant=1';
const product = { link: { state: 'available', url }, matches: [], name: 'Kladivo', productId: 'p' } as const;
const exact = { ...product, exactTarget: { kind: 'variant', variantId: 'v' } } as const;
const unavailable = { ...product, link: { reason: 'NO_ROUTE', state: 'unavailable' }, productId: 'q' } as const;
it('keeps all six items, their links and exact choices in the answered group order', () => {
  const groups = suggestionGroupsOf(
    {
      groups: [
        { group: 'CONTENT', items: [] },
        {
          group: 'PRODUCTS',
          items: [product, exact, unavailable, ...['a', 'b', 'c'].map((productId) => ({ ...product, productId }))],
        },
        { group: 'CATEGORIES', items: [] },
      ],
      state: 'suggestions',
    },
    labels,
  );
  expect(groups.map((group) => group.label)).toEqual(['Obsah', 'Produkty', 'Kategorie']);
  const items = groups[1]?.items;
  expect(items).toHaveLength(6);
  expect(items?.[0]).toMatchObject({ href: url, value: 'product:p' });
  expect(items?.[1]).toMatchObject({ data: { exact: 'variant' }, value: 'product:p:v' });
  expect(items?.[2]).toMatchObject({ data: { unavailable: 'NO_ROUTE' }, disabled: true });
  expect(items?.[2]).not.toHaveProperty('href');
});
it('has no groups for disabled or empty queries', () => {
  expect(suggestionGroupsOf({ state: 'disabled' }, labels)).toEqual([]);
  expect(suggestionGroupsOf({ state: 'empty_query' }, labels)).toEqual([]);
});
it('reports no suggestions only for an answered search with no items', () => {
  expect(suggestionsMessageOf(undefined, labels)).toBe('');
  expect(suggestionsMessageOf({ state: 'disabled' }, labels)).toBe('');
  expect(suggestionsMessageOf({ state: 'empty_query' }, labels)).toBe('');
  expect(suggestionsMessageOf({ groups: [{ group: 'PRODUCTS', items: [] }], state: 'suggestions' }, labels)).toBe(
    labels.search.box.noSuggestions,
  );
  expect(
    suggestionsMessageOf({ groups: [{ group: 'PRODUCTS', items: [product] }], state: 'suggestions' }, labels),
  ).toBe('');
});

it('shows each refusal as itself and only an outage as unavailable', () => {
  const identity = {
    audience: { company: Option.none<string>(), market: Option.none<string>(), signedIn: false },
    question: { kind: 'suggestions', language: 'cs-CZ', query: 'a' },
  } as const;
  const refused = (reason: 'SEARCH_REFUSED' | 'REQUEST_INVALID' | 'SEARCH_UNAVAILABLE' | 'SIGN_IN_REQUIRED') =>
    suggestionErrorOf({ identity, outcome: 'REFUSED', reason }, labels);
  expect(refused('SEARCH_UNAVAILABLE')).toBe(labels.search.box.unavailable);
  for (const reason of ['SEARCH_REFUSED', 'REQUEST_INVALID', 'SIGN_IN_REQUIRED'] as const) {
    expect(refused(reason)).toBe(labels.search.refusal[reason]);
    expect(refused(reason)).not.toBe(labels.search.box.unavailable);
  }
});
