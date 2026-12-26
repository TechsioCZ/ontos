import { CheckoutPage } from '../../checkout/checkout-page.tsx';
import { useHydrated } from '../../storefront/use-hydrated.ts';

/**
 * The Checkout address of the storefront. A deployment lists `/checkout` in its reserved paths, so the guard lets the
 * framework render it without asking the address authority; the screen is a client island that reads only its own backend.
 */
const CheckoutRoute = () =>
  useHydrated() ? <CheckoutPage language={globalThis.document.documentElement.lang || 'cs'} /> : null;

export default CheckoutRoute;
