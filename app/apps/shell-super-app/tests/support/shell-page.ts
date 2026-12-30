import { test as base } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import type { APIRequestOptions, Screen } from 'e2e';

/** The active tab: `screen` finds what a person sees, `browser` holds the address, the network and CSS selectors. */
export interface ShellPage {
  readonly browser: Browser;
  readonly screen: Screen;
}

export const test = base.extend<{ page: ShellPage }>({
  page: async ({ browser, screen }, runTest) => {
    await runTest({ browser, screen });
  },
});

/** Which document the tab shows: a new one starts its own clock, a client-side navigation keeps it. */
export const documentOf = ({ browser }: ShellPage) => browser.evaluate(() => performance.timeOrigin);

/** Waits until the tab shows another document than `previous`. */
export const expectNewDocument = (page: ShellPage, previous: number) =>
  test.step('The document is replaced', async () => {
    await expect.poll(async () => await documentOf(page)).not.toBe(previous);
  });

/** The options of a request that answers as the person signed in on the page: it carries the cookies the page holds. */
export const signedIn = ({ browser }: ShellPage, options: APIRequestOptions = {}) =>
  test.step('Take the session of the page', async () => {
    const cookies = await browser.cookies(await browser.url());
    return {
      ...options,
      headers: { ...options.headers, cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') },
    };
  });
