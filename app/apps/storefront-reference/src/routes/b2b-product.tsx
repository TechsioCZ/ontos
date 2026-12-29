import { B2bProductPage } from '../b2b/b2b-product-page.tsx';
import { useHydrated } from '../storefront/use-hydrated.ts';

/** The product of the address `/b2b/product/<uuid>`: the one segment below the prefix, which the server already proved is a UUID. */
const productIdOf = (pathname: string): string => pathname.split('/').findLast((segment) => segment !== '') ?? '';

/**
 * The B2B product address of the storefront (E29 #1998, #2004). The guard lets the framework render it without asking the
 * address authority, and only on a B2B deployment; the page is a client island that reads only its own backend.
 */
const B2bProductRoute = () =>
  useHydrated() ? (
    <B2bProductPage
      language={globalThis.document.documentElement.lang || 'cs'}
      productId={productIdOf(globalThis.location.pathname)}
    />
  ) : null;

export default B2bProductRoute;
