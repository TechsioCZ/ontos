import { Option } from 'effect';
import type { StorefrontProductSearchResponse } from '@app/storefront-foundation/render/view';
import { expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { ProductHits, SearchRefusalView, SearchResultsView } from '../../src/search/search-hits-view.tsx';
import { SearchRefusalSchema } from '../../src/search/search-wire.ts';
import { labelsOf } from '../../src/storefront/labels.ts';

const language = 'en';
const labels = labelsOf(language);
const { exact, refusal, results } = labels.search;
const link = { state: 'available', url: '/given?choice=v' } as const;
const item = { link, matches: [], name: 'Hammer', productId: 'p' } as const;
const page = { items: [item], sort: 'RELEVANCE', state: 'results' } as const;
const render = (answer: StorefrontProductSearchResponse) =>
  renderToString(createElement(ProductHits, { answer, labels, language }));
it('renders only the contract', () => {
  const html = render({
    ...page,
    items: ['C', 'A', 'B'].map((name) => ({ ...item, name, productId: name })),
    total: 57,
  });
  expect(html).toMatch(/>C<.*>A<.*>B</u);
  expect(html).toContain('57 products');
  expect(html).not.toContain('3 products');
  expect(render(page)).not.toContain(' products');
});
it('never guesses an unavailable link', () => {
  const html = render({ ...page, items: [{ ...item, link: { reason: 'NO_ROUTE', state: 'unavailable' } }] });
  expect(html).not.toContain('<a ');
  expect(html).toContain(labels.search.link.NO_ROUTE);
  expect(render(page)).toContain(`href="${link.url}"`);
});
it('names only exact choices and the historical code', () => {
  const variant = render({
    ...page,
    items: [
      {
        ...item,
        exactTarget: { kind: 'variant', variantId: 'v' },
        matches: [{ code: 'SKU', historical: true, kind: 'code' }],
      },
    ],
  });
  expect(variant).toContain(exact.variant);
  expect(variant).not.toContain(exact.package);
  expect(variant).toContain('former SKU');
  expect(
    render({ ...page, items: [{ ...item, exactTarget: { kind: 'package', packageId: 'b', variantId: 'v' } }] }),
  ).toContain(exact.package);
  expect(render(page)).not.toContain('Exact');
});
it('distinguishes omitted, empty and stated prices', () => {
  expect(render(page)).not.toContain('price');
  expect(render({ ...page, items: [{ ...item, prices: [] }], total: 1 })).toContain(results.noPrice);
  expect(
    render({
      ...page,
      items: [
        {
          ...item,
          prices: [
            {
              amount: '12.34',
              authority: 'DISPLAY_ONLY',
              currencyCode: 'USD',
              evaluatedAt: '2026-01-01T00:00:00Z',
              outcome: 'PRICED',
              quantity: '1',
              taxBasis: 'PRE_TAX',
              unitId: 'u',
              variantId: 'v',
            },
          ],
        },
      ],
      total: 1,
    }),
  ).toContain('$12.34');
});
it('distinguishes refusals from no hits', () => {
  for (const reason of SearchRefusalSchema.literals) {
    expect(renderToString(createElement(SearchRefusalView, { labels, reason }))).toContain(refusal[reason]);
  }
  expect(new Set(Object.values(refusal)).size).toBe(SearchRefusalSchema.literals.length);
  expect(refusal.SEARCH_UNAVAILABLE).not.toBe(results.none);
});
it('keeps group order and omits disabled categories', () => {
  const audience = { company: Option.none<string>(), market: Option.none<string>(), signedIn: false };
  const question = { language, query: 'hammer' };
  const identity = { audience, question: { ...question, kind: 'full' } } as const;
  const listing = { audience, question: { ...question, filters: {}, kind: 'list', sort: 'RELEVANCE' } } as const;
  const show = (disabled: boolean) =>
    renderToString(
      createElement(SearchResultsView, {
        full: {
          answer: {
            answer: {
              categories: disabled
                ? { state: 'disabled' }
                : { items: [{ categoryId: 'c', link, name: 'Tools' }], state: 'ready' },
              content: { items: [{ contentId: 'g', language, link, name: 'Guide', useKey: 'guide' }], state: 'ready' },
              groupOrder: ['CONTENT', 'PRODUCTS', 'CATEGORIES'],
              products: { items: [] },
              state: 'results',
            },
            identity,
            kind: 'full',
            outcome: 'ANSWER',
          },
          identity,
          phase: 'SHOWN',
          request: 1,
        },
        labels,
        language,
        list: {
          answer: { answer: page, identity: listing, kind: 'list', outcome: 'ANSWER' },
          identity: listing,
          phase: 'SHOWN',
          request: 1,
        },
      }),
    );
  expect(show(false)).toMatch(/Content.*Products.*Categories/u);
  expect(show(true)).not.toContain(results.categories);
});
it('asks for text on an empty query', () => {
  expect(render({ state: 'empty_query' })).toContain(results.emptyQuery);
});
it('shows stock state without unlabeled quantities or inferred availability', () => {
  const html = render({
    ...page,
    items: [
      {
        ...item,
        stock: {
          state: 'IN_STOCK',
          variants: [{ available: { amount: '2.75', unitId: 'unit-A' }, state: 'IN_STOCK', variantId: 'v' }],
        },
      },
    ],
  });
  expect(html).toContain(labels.search.stock.IN_STOCK);
  expect(html).not.toContain('2.75');
  expect(html).not.toContain('unit-A');
  const unknown = render({ ...page, items: [{ ...item, stock: { state: 'UNKNOWN', variants: [] } }] });
  expect(unknown).toContain(labels.search.stock.UNKNOWN);
  expect(unknown).not.toContain(labels.search.stock.OUT_OF_STOCK);
  const outage = render({ ...page, stock: { state: 'unavailable' } });
  expect(outage).toContain(labels.search.stock.unavailable);
  expect(outage).not.toContain(labels.search.stock.OUT_OF_STOCK);
});

const siblingPrice = {
  amount: '12.34',
  authority: 'DISPLAY_ONLY',
  currencyCode: 'USD',
  evaluatedAt: '2026-01-01T00:00:00Z',
  outcome: 'PRICED',
  quantity: '1',
  taxBasis: 'PRE_TAX',
  unitId: 'u',
  variantId: 'red',
} as const;
it('identifies a sibling price and whole-product stock without attributing them to the filtered variant', () => {
  const priced = { ...item, prices: [siblingPrice], stock: { state: 'UNKNOWN', variants: [] } } as const;
  const answer = { ...page, items: [priced], total: 1 };
  const product = render({ ...answer, metricScope: 'PRODUCT_LEVEL' });
  expect(product).toContain('Product from $12.34');
  expect(product).toContain('Whole product: Stock unknown');
  expect(product).toContain('red');
  const matching = render({ ...answer, metricScope: 'MATCHING_SELECTIONS' });
  expect(matching).toContain('red');
  expect(matching).not.toContain('Product from');
  expect(matching).not.toContain('Whole product');
  const legacy = render(answer);
  expect(legacy).not.toContain('Product from');
  expect(legacy).not.toContain('Whole product');
  expect(legacy).not.toContain('red');
  expect(legacy).toContain('$12.34');
  expect(
    render({
      ...answer,
      items: [{ ...priced, exactTarget: { kind: 'variant', variantId: 'red' } }],
      metricScope: 'PRODUCT_LEVEL',
    }),
  ).not.toContain('Product from');
});
it('names each product selection without assuming the first price is the lowest', () => {
  const html = render({
    ...page,
    items: [{ ...item, prices: [{ ...siblingPrice, amount: '24.00', variantId: 'blue' }, siblingPrice] }],
    metricScope: 'PRODUCT_LEVEL',
    total: 1,
  });
  expect(html).toContain(results.productPrices);
  expect(html).toMatch(/blue.*\$24.*red.*\$12.34/u);
  expect(html).not.toContain('Product from $24');
});
