import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';
import { decodeAudience } from '../../search/search-wire.ts';
import type { LoadedSearchPage } from '../../bff/search-page-loader.ts';
import { SearchAccount } from '../../search/search-account.tsx';

const SearchPage = () => {
  const { audience, initial }: LoadedSearchPage = useLoaderData({ from: '/search', structuralSharing: false });
  return <SearchAccount audience={decodeAudience(audience)} initial={initial} />;
};
export default SearchPage;
