import { hydrateRoot } from 'react-dom/client';
import { SearchResultsPage } from '../../src/search/search-results-page.tsx';
import { listingStateOf } from '../../src/search/search-url.ts';
import { decodeAudience } from '../../src/search/search-wire.ts';
import { SiteHeader } from '../../src/storefront/site-header.tsx';

const stated = document.querySelector('#view')?.textContent;
const root = document.querySelector('#root');
if (stated !== undefined && stated !== null && root !== null) {
  const {
    audience,
    kind,
    search,
  }: { audience: Parameters<typeof decodeAudience>[0]; kind: 'home' | 'search'; search: string } = JSON.parse(stated);
  hydrateRoot(
    root,
    kind === 'home' ? (
      <>
        <SiteHeader audience={decodeAudience(audience)} language="cs-CZ" />
        <main>
          <div style={{ height: 2000 }} />
        </main>
      </>
    ) : (
      <SearchResultsPage audience={decodeAudience(audience)} initial={listingStateOf(new URL(search))} />
    ),
  );
}
