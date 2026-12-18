import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';

import type { LoadedPage } from '../bff/page-loader.ts';
import { StorefrontPage } from '../storefront/storefront-page.tsx';

/** The homepage of the storefront at its root address. */
const RootPage = () => {
  const { view }: LoadedPage = useLoaderData({ from: '/', structuralSharing: false });
  return view === undefined ? null : <StorefrontPage view={view} />;
};

export default RootPage;
