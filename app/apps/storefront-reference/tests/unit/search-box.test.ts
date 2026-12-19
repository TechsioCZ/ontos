import { Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { SearchBox, SearchBoxFallback, SuggestionCombobox } from '../../src/search/search-box.tsx';
import { labelsOf } from '../../src/storefront/labels.ts';

const language = 'cs-CZ';
const labels = labelsOf(language);
const audience = { company: Option.none<string>(), market: Option.none<string>(), signedIn: false };
const fallback = () => renderToString(createElement(SearchBoxFallback, { labels, language }));
it('offers a native Czech search before hydration', () => {
  const html = fallback();
  expect(html).toContain('<search aria-label=');
  expect(html).toContain('action="/search"');
  expect(html).toContain('method="get"');
  expect(html).toContain('name="q"');
  expect(html).toMatch(/<input[^>]*type="hidden"[^>]*name="lang"[^>]*value="cs-CZ"/u);
  expect(html).toContain(labels.search.box.label);
});
it('renders only the fallback on the server', () => {
  expect(renderToString(createElement(SearchBox, { audience, language }))).toBe(fallback());
});
it('connects the labelled combobox to its listbox and submits the query', () => {
  const html = renderToString(createElement(SuggestionCombobox, { audience, labels, language }));
  expect(html).toMatch(/<input[^>]*role="combobox"/u);
  expect(html).toContain('aria-autocomplete=');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain(`aria-label="${labels.search.box.label}"`);
  expect(html).toMatch(/<input[^>]*type="hidden"[^>]*name="q"/u);
  // Zag exposes aria-controls only while open; the browser spec must check that relationship after typing.
  expect(html).toMatch(/<div[^>]*role="listbox"[^>]*id="[^"]+-listbox"/u);
  expect(html).toContain('role="listbox"');
});
