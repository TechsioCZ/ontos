import { createRoot } from 'react-dom/client';

import { CheckoutPage } from '../../src/checkout/checkout-page.tsx';

/*
 * A test-only mount for the Checkout flow specs: the real Checkout page in a real browser, over the browser's own runtime.
 * It talks to the application's own backend at `/_bff/...` exactly as in production; what answers there is the spec's.
 */
const mountPoint = document.querySelector('#root');
if (mountPoint !== null) {
  createRoot(mountPoint).render(<CheckoutPage language="cs" />);
  document.documentElement.dataset['ready'] = 'true';
}
