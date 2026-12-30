import { test as base } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Screen } from 'e2e';

/** The active tab: `screen` finds what a visitor sees, `browser` holds the address, the network and CSS selectors. */
export interface ShopPage {
  readonly browser: Browser;
  readonly screen: Screen;
}

export const test = base.extend<{ page: ShopPage }>({
  page: async ({ browser, screen }, runTest) => {
    await runTest({ browser, screen });
  },
});
