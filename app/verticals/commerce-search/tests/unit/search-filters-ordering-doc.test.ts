import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';

const appRoot = new URL('../../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, appRoot), 'utf-8');

/** D26/E5 criterion 0: the E5 reuse map, OR/AND rule and D26 boundary are documented and name real seams. */
it('documents the Core reuse map, OR/AND semantics and where D26 starts', () => {
  const overview = read('docs/architecture/search/OVERVIEW.md');
  const start = overview.indexOf('### Filters and ordering (D26/E5)');
  expect(start).toBeGreaterThanOrEqual(0);
  const afterHeading = overview.slice(start + 1);
  const nextHeading = afterHeading.indexOf('\n### ');
  const section = nextHeading === -1 ? overview.slice(start) : overview.slice(start, start + 1 + nextHeading);
  for (const required of [
    'CoreSearchStructuredFilterSchema',
    'CoreSearchStructuredCountRequestSchema',
    'OR within one facet, AND across facets',
    'filters are AND-ed',
    'values inside one `terms` filter are OR-ed',
    'mergeFilters',
    'filtersOf',
    'Where D26 starts',
    'retailPriceCohorts',
    'retail-display-prices.ts',
    'UNSUPPORTED_SORT',
  ]) {
    expect(section).toContain(required);
  }
  for (const file of [
    'packages/core-runtime/src/search/structured/contracts.ts',
    'verticals/commerce-search/src/facets/model.ts',
    'verticals/commerce-search/src/query/listing-facets.ts',
    'verticals/commerce-search/src/query/listing.ts',
    'verticals/commerce-storefront-api/api/ingress/retail-display-prices.ts',
    'packages/commerce-search-contracts/src/domain/retail-price-order.ts',
  ]) {
    expect(existsSync(new URL(file, appRoot))).toBe(true);
  }
  expect(read('packages/core-runtime/src/search/structured/contracts.ts')).toContain(
    'Filters are AND-ed; values inside one `terms` filter are OR-ed and distinct.',
  );
  expect(read('verticals/commerce-search/src/facets/model.ts')).toContain(
    'repeated term selections merge as OR, never AND.',
  );
});
