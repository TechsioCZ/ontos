import { expect, it } from 'effect-rstest';

import type { SearchUrlState } from '../../src/search/search-url.ts';
import {
  firstPageOf,
  nextPageOf,
  questionsOf,
  searchStateOf,
  searchUrlOf,
  withFilters,
  withSort,
} from '../../src/search/search-url.ts';

const categoryId = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const attributeId = '7d1c6a4e-2b3d-4e5f-8a9b-0c1d2e3f4a5b';
const valueId = '8e2d7b5f-3c4e-4f6a-9b0c-1d2e3f4a5b6c';

const state: SearchUrlState = {
  cursor: 'eyJwYWdlIjoyfQ',
  filters: {
    attributes: [{ attributeId, values: [{ kind: 'controlled', valueId }] }],
    categoryIds: [categoryId],
  },
  language: 'cs-CZ',
  query: 'šroub',
  sort: 'TITLE_DESC',
};

const readBack = (url: string) => searchStateOf(new URL(url, 'https://x.test').search);

it('round trips text, language, order, filters and the cursor', () => {
  const read = readBack(searchUrlOf(state));
  expect(read).toEqual({ outcome: 'READ', state });
});

it('leaves out the order when it is relevance and the filters when none is set', () => {
  const url = searchUrlOf({ filters: {}, language: 'cs-CZ', query: '', sort: 'RELEVANCE' });
  expect(url).toBe('/search?q=&lang=cs-CZ');
  expect(readBack(url)).toEqual({
    outcome: 'READ',
    state: { filters: {}, language: 'cs-CZ', query: '', sort: 'RELEVANCE' },
  });
});

it('reads back a next page address as the same state with the cursor', () => {
  const firstPage = firstPageOf(state);
  const read = readBack(searchUrlOf(nextPageOf(firstPage, 'abc')));
  expect(read).toEqual({ outcome: 'READ', state: { ...firstPage, cursor: 'abc' } });
});

it('rejects an address without a language', () => {
  expect(searchStateOf('?q=abc')).toEqual({ outcome: 'INVALID' });
  expect(searchStateOf('?q=abc&lang=')).toEqual({ outcome: 'INVALID' });
});

it('rejects an order that is not a contract sort, and keeps the language it read', () => {
  expect(searchStateOf('?lang=cs-CZ&sort=CHEAPEST')).toEqual({ language: 'cs-CZ', outcome: 'INVALID' });
});

it('rejects filters that do not decode, and keeps the language it read', () => {
  expect(searchStateOf('?lang=cs-CZ&filters=%7B%22categoryIds%22%3A%22nope%22%7D')).toEqual({
    language: 'cs-CZ',
    outcome: 'INVALID',
  });
  expect(searchStateOf('?lang=cs-CZ&filters=not-json')).toEqual({ language: 'cs-CZ', outcome: 'INVALID' });
});

it('rejects an empty or oversized cursor', () => {
  expect(searchStateOf('?lang=cs-CZ&after=')).toEqual({ language: 'cs-CZ', outcome: 'INVALID' });
  expect(searchStateOf(`?lang=cs-CZ&after=${'a'.repeat(1025)}`)).toEqual({ language: 'cs-CZ', outcome: 'INVALID' });
});

it('drops the cursor when the filters or the order change', () => {
  const firstPage = firstPageOf(state);
  expect('cursor' in firstPage).toBe(false);
  expect(withFilters(state, { brandIds: ['b'] })).toEqual({ ...firstPage, filters: { brandIds: ['b'] } });
  expect(withSort(state, 'TITLE_ASC')).toEqual({ ...firstPage, sort: 'TITLE_ASC' });
});

it('asks nothing for empty text without a filter', () => {
  expect(questionsOf({ filters: {}, language: 'cs-CZ', query: '', sort: 'RELEVANCE' })).toEqual({});
});

it('asks only the listing for empty text with a filter', () => {
  const filters = { categoryIds: [categoryId] };
  expect(questionsOf({ filters, language: 'cs-CZ', query: '', sort: 'RELEVANCE' })).toEqual({
    list: { filters, kind: 'list', language: 'cs-CZ', query: '', sort: 'RELEVANCE' },
  });
});

it('asks both questions for text, with the cursor on the listing', () => {
  expect(questionsOf(state)).toEqual({
    full: { kind: 'full', language: 'cs-CZ', query: 'šroub' },
    list: { ...state, kind: 'list' },
  });
});
it('round trips stock alone and asks for a listing', () => {
  const stockOnly = { ...firstPageOf(state), filters: { stock: { inStock: true } }, query: '' } as const;
  expect(readBack(searchUrlOf(stockOnly))).toEqual({ outcome: 'READ', state: stockOnly });
  expect(questionsOf(stockOnly)).toEqual({ list: { ...stockOnly, kind: 'list' } });
});

for (const [name, invalid] of [
  ['ascending price order', { ...firstPageOf(state), sort: 'PRICE_ASC' }],
  ['descending price order', { ...firstPageOf(state), sort: 'PRICE_DESC' }],
  ['price filter', { ...firstPageOf(state), filters: { price: { min: '1' } } }],
  ['stock minimum', { ...firstPageOf(state), filters: { stock: { minimum: '2' } } }],
  ['in stock with minimum', { ...firstPageOf(state), filters: { stock: { inStock: true, minimum: '2' } } }],
  ['stock with a cursor', { ...state, filters: { stock: { inStock: true } } }],
] as const) {
  it(`rejects ${name}`, () => {
    expect(readBack(searchUrlOf(invalid))).toEqual({ language: 'cs-CZ', outcome: 'INVALID' });
  });
}
it('rejects NUL in the query or cursor', () => {
  for (const search of ['?q=%00&lang=cs', '?q=abc&lang=cs&after=%00']) {
    expect(searchStateOf(search)).toEqual({ language: 'cs', outcome: 'INVALID' });
  }
});
