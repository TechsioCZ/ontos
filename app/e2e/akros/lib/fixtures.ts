import { test as base } from '@e2e-dev/web';
import { type Identity, newIdentity } from './identity.ts';
import { Shop } from './shop.ts';

/**
 * `shop` drives the AKROS storefront; `me` is a customer that exists only for this test (fresh e-mail, company ID and
 * order note every time). Each test gets its own browser session, so no test sees another test's cart or sign-in.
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
