import { test as base } from '@e2e-dev/web';
import { type Identity, newIdentity } from './identity.ts';
import { Shop } from './shop.ts';

/**
 * `shop` drives the AKROS storefront; `me` is a customer that exists only for this test (fresh e-mail, company ID and
 * order note every time). Guests are isolated by browser session. The verified account tests use a separate named draft per test.
 */
export const test = base.extend<{ shop: Shop; me: Identity }>({
  shop: async ({ app, screen, browser }, use) => {
    await use(new Shop({ app, screen, browser }));
  },
  me: async ({}, use) => {
    await use(newIdentity());
  },
});

export { expect } from 'e2e';
