import { expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { SearchFacetsView } from '../../src/search/search-facets-view.tsx';
import { SearchPagingView } from '../../src/search/search-paging-view.tsx';
import { SearchSortView } from '../../src/search/search-sort-view.tsx';
import { labelsOf } from '../../src/storefront/labels.ts';

const labels = labelsOf('en');
const noop = () => {};
it('keeps values, counts, stable ids and checked state', () => {
  const html = renderToString(
    createElement(SearchFacetsView, {
      facets: {
        items: [
          {
            key: { kind: 'brand' },
            kind: 'values',
            values: [
              { count: 57, value: { brandId: 'Zulu', kind: 'brand' } },
              { count: 0, value: { brandId: 'Alpha', kind: 'brand' } },
            ],
          },
        ],
        state: 'ready',
      },
      filters: { brandIds: ['Zulu'] },
      labels,
      onFilters: noop,
    }),
  );
  expect(html).toMatch(/Zulu.*57.*Alpha.*0/u);
  expect(html).toMatch(/id="facet-0-0"[^>]*checked/u);
  expect(html).toContain('id="facet-0-1"');
  expect(html).not.toMatch(/id="facet-0-1"[^>]*checked/u);
});
it('does not turn unavailable counts into checkboxes', () => {
  const html = renderToString(
    createElement(SearchFacetsView, { facets: { state: 'unavailable' }, filters: {}, labels, onFilters: noop }),
  );
  expect(html).toContain(labels.search.facets.unavailable);
  expect(html).not.toContain('checkbox');
});
it('selects the answered order without price options', () => {
  const html = renderToString(createElement(SearchSortView, { labels, onSort: noop, sort: 'TITLE_DESC' }));
  expect(html).toContain(labels.search.sort.TITLE_DESC);
  expect(html).not.toContain('PRICE');
});
it('shows next only for a cursor', () => {
  const show = (nextCursor?: string) =>
    renderToString(createElement(SearchPagingView, { labels, nextCursor, onFirst: noop, onNext: noop, paged: false }));
  expect(show()).not.toContain(labels.search.paging.next);
  expect(show('opaque')).toContain(labels.search.paging.next);
});
it('renders the supplied in-stock count', () => {
  const html = renderToString(
    createElement(SearchFacetsView, {
      facets: { items: [{ count: 137, key: { kind: 'stock' }, kind: 'in_stock' }], state: 'ready' },
      filters: {},
      labels,
      onFilters: noop,
    }),
  );
  expect(html).toContain(labels.search.facets.inStock);
  expect(html).toContain('137');
});
