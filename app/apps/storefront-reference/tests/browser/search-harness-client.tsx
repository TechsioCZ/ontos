import { hydrateRoot } from 'react-dom/client';
import { SearchResultsPage } from '../../src/search/search-results-page.tsx';
import { searchStateOf } from '../../src/search/search-url.ts';
import type { SearchAudience } from '../../src/search/search-wire.ts';
import { SiteHeader } from '../../src/storefront/site-header.tsx';

const stated = document.querySelector('#view')?.textContent;
const root = document.querySelector('#root');
if (stated !== undefined && stated !== null && root !== null) {
  const { audience, kind, search }: { audience: SearchAudience; kind: 'home' | 'search'; search: string } =
    JSON.parse(stated);
  hydrateRoot(
    root,
    kind === 'home' ? (
      <>
        <SiteHeader audience={audience} language="cs-CZ" />
        <main>
          <div style={{ height: 2000 }} />
        </main>
      </>
    ) : (
      <SearchResultsPage audience={audience} initial={searchStateOf(search)} />
    ),
  );
}
