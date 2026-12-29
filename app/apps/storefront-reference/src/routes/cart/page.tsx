import { useHydrated } from '../../storefront/use-hydrated.ts';
import { CartPage } from '../../cart/cart-page.tsx';

/**
 * The Cart address of the storefront. A deployment lists `/cart` in its reserved paths, so the guard lets the framework
 * render it without asking the address authority; the screen itself is a client island that reads only its own backend.
 */
const CartRoute = () =>
  useHydrated() ? <CartPage language={globalThis.document.documentElement.lang || 'cs'} /> : null;

export default CartRoute;
