import { constVoid } from 'effect/Function';
import { Companies, SignIn } from '../../src/search/search-account.tsx';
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

for (const language of ['cs-CZ', 'en']) {
  it(`renders the ${language} sign-in and native company form fields with explicit submit`, () => {
    const words = labelsOf(language).search.account;
    const change = constVoid;
    const guest = renderToString(createElement(SignIn, { change, words }));
    expect(guest).toContain('action="/search/account"');
    expect(guest).toContain('method="post"');
    expect(guest).toContain('type="email"');
    expect(guest).toContain('type="password"');
    expect(guest).toContain(words.login);
    const account = {
      audience: { ...audience, company: Option.some('buyer-b'), signedIn: true },
      companies: ['buyer-b'],
    };
    const html = renderToString(createElement(Companies, { account, change, words }));
    expect(html).toMatch(/<select[^>]*name="company"/u);
    expect(html).toMatch(/<option[^>]*value="buyer-b"[^>]*selected=""/u);
    expect(html).toContain(words.company);
    expect(html).toContain('type="submit"');
    expect(html).toContain(words.select);
  });
}
