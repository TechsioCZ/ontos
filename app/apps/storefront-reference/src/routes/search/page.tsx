import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';
import { decodeAudience } from '../../search/search-wire.ts';
import type { LoadedSearchPage } from '../../bff/search-page-loader.ts';
import { SearchResultsPage } from '../../search/search-results-page.tsx';

const SearchPage = () => {
  const { audience, initial }: LoadedSearchPage = useLoaderData({ from: '/search', structuralSharing: false });
  return <SearchResultsPage audience={decodeAudience(audience)} initial={initial} />;
};
export default SearchPage;
