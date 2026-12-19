import { Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { SearchResultsPage } from '../../src/search/search-results-page.tsx';
import { searchStateOf } from '../../src/search/search-url.ts';
import { labelsOf } from '../../src/storefront/labels.ts';

const audience = { company: Option.none<string>(), market: Option.none<string>(), signedIn: false };
const labels = labelsOf('cs-CZ');
const render = (query: string) =>
  renderToString(createElement(SearchResultsPage, { audience, initial: searchStateOf(query) }));
it('renders Czech search pending without hits', () => {
  const html = render('?q=drz&lang=cs-CZ');
  expect(html).toContain(labels.search.results.heading.replace('{query}', () => 'drz'));
  expect(html).toContain('action="/search"');
  expect(html).toContain(labels.search.results.pending);
  expect(html).not.toContain('<li>');
});
it('refuses invalid addresses', () => {
  expect(render('?lang=cs-CZ&sort=bad')).toContain(labels.search.refusal.REQUEST_INVALID);
});
it('asks for text without a query or filters', () => {
  expect(render('?lang=cs-CZ')).toContain(labels.search.results.emptyQuery);
});
it('renders the selected stock filter before the list answers', () => {
  const filters = encodeURIComponent(JSON.stringify({ stock: { inStock: true } }));
  const html = render(`?q=drz&lang=cs-CZ&filters=${filters}`);
  expect(html).toContain(labels.search.facets.inStock);
  expect(html).toContain('checked=""');
});
