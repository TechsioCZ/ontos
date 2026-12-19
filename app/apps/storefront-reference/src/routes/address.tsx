import { useLoaderData } from '@modern-js/plugin-tanstack/runtime';

import type { LoadedPage } from '../bff/page-loader.ts';
import { SiteHeader } from '../storefront/site-header.tsx';
import { StorefrontPage } from '../storefront/storefront-page.tsx';

/** Every other address of the storefront: the address authority decided what it is, and the gate released its view. */
const AddressPage = () => {
  const { audience, view }: LoadedPage = useLoaderData({ from: '/$', structuralSharing: false });
  return view === undefined ? null : (
    <>
      <SiteHeader audience={audience} language={view.language} />
      <StorefrontPage view={view} />
    </>
  );
};

export default AddressPage;
