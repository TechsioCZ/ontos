import { createRoot } from 'react-dom/client';

import { CartPage } from '../../src/cart/cart-page.tsx';
import B2bProductRoute from '../../src/routes/b2b-product.tsx';

/*
 * A test-only mount for the B2B flow specs: the real B2B product route, or the real Cart page, in a real browser. They
 * talk to the application's own backend at `/_bff/...` exactly as in production; what answers there is decided by the
 * spec. The page states which one in `data-screen` of its body.
 */
const mountPoint = document.querySelector('#root');
if (mountPoint !== null) {
  const root = createRoot(mountPoint);
  root.render(document.body.dataset['screen'] === 'cart' ? <CartPage language="cs" /> : <B2bProductRoute />);
  document.documentElement.dataset['ready'] = 'true';
}
