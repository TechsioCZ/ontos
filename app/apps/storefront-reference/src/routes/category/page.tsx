import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';
import { decodeAudience } from '../../search/search-wire.ts';
import type { LoadedSearchPage } from '../../bff/search-page-loader.ts';
import { SearchAccount } from '../../search/search-account.tsx';

const CategoryPage = () => {
  const { audience, initial }: LoadedSearchPage = useLoaderData({ from: '/category', structuralSharing: false });
  return <SearchAccount audience={decodeAudience(audience)} initial={initial} />;
};
export default CategoryPage;
