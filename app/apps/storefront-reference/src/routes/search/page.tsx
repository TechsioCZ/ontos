import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';
import type { LoadedSearchPage } from '../../bff/search-page-loader.ts';
import { SearchResultsPage } from '../../search/search-results-page.tsx';

const SearchPage = () => {
  const { audience, initial }: LoadedSearchPage = useLoaderData({ from: '/search', structuralSharing: false });
  return <SearchResultsPage audience={audience} initial={initial} />;
};
export default SearchPage;
