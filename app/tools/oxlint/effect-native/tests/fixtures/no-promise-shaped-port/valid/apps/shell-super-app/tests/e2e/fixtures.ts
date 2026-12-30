import { test as base } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';

export const test = base.extend<{ page: { ready: boolean } }>({
  page: async ({ screen: _screen }, runTest) => {
    await runTest({ ready: true });
  },
});
export const visit = (browser: Browser) =>
  test.step('Visit the shop', async () => {
    await browser.goto('/');
  });
