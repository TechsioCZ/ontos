import type { PageView } from '@app/storefront-foundation/render/view';
import { createRoot } from 'react-dom/client';

import { CartPage } from '../../src/cart/cart-page.tsx';
import SignInRoute from '../../src/routes/sign-in/page.tsx';
import { StorefrontPage } from '../../src/storefront/storefront-page.tsx';

/*
 * A test-only mount for the Cart flow specs: the real Cart page, or the real Product page, in a real browser. They talk
 * to the application's own backend at `/_bff/...` exactly as in production; what answers there is decided by the spec.
 * the page states which one in `data-screen` of its body (and, for the Product page, its view, as the server does).
 */
const asked = document.body.dataset['screen'];
const mountPoint = document.querySelector('#root');
if (mountPoint !== null) {
  const root = createRoot(mountPoint);
  if (asked === 'cart') {
    root.render(<CartPage language="cs" />);
  } else if (asked === 'sign-in') {
    root.render(<SignInRoute />);
  } else {
    const stated = document.querySelector('#view')?.textContent;
    if (stated !== undefined && stated !== null) {
      const view: PageView = JSON.parse(stated);
      root.render(<StorefrontPage view={view} />);
    }
  }
  document.documentElement.dataset['ready'] = 'true';
}
