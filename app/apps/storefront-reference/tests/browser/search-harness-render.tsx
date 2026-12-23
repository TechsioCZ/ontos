import { jsonForScript } from '@app/storefront-foundation/render/view';
import { renderToString } from 'react-dom/server';
import { SearchResultsPage } from '../../src/search/search-results-page.tsx';
import { listingStateOf } from '../../src/search/search-url.ts';
import { encodeAudience } from '../../src/search/search-wire.ts';
import type { SearchAudience } from '../../src/search/search-wire.ts';
import { SiteHeader } from '../../src/storefront/site-header.tsx';

interface Props {
  readonly audience: SearchAudience;
  readonly search: string;
}
export const documentOf = (kind: 'home' | 'search', props: Props) => {
  const { audience, search } = props;
  const body =
    kind === 'home' ? (
      <>
        <SiteHeader audience={audience} language="cs-CZ" />
        <main>
          <div style={{ height: 2000 }} />
        </main>
      </>
    ) : (
      <SearchResultsPage audience={audience} initial={listingStateOf(new URL(search))} />
    );
  return [
    '<!doctype html><html lang="cs-CZ"><head><meta charset="utf-8"/>',
    '<link rel="stylesheet" href="/styles.css"/><link rel="stylesheet" href="/theme.css"/>',
    '<style>main{min-height:2000px}aside{margin-top:350px}</style></head>',
    `<body><div id="root">${renderToString(body)}</div>`,
    `<script id="view" type="application/json">${jsonForScript({ audience: encodeAudience(audience), kind, search })}</script>`,
    '<script src="/search-client.js" defer></script></body></html>',
  ].join('');
};
