import type { WebRequest } from '@e2e-dev/web';
import { expect } from 'e2e';

import { PURCHASE_MEDIA_TYPE } from '../../../../storefront-reference/src/storefront/purchase-media-type.ts';
import { test } from '../shell-page.ts';
import type { ShellPage } from '../shell-page.ts';

/** The Variant links of a Product page. */
export const VARIANT_LINK = 'nav a[href^="?variant="]';

/** Opens an address and checks what its deployment answered. */
export const opens = ({ browser }: ShellPage, url: string, status = 200) =>
  test.step(`${url} is answered ${status}`, async () => {
    const answered = browser.waitForResponse((response) => response.url === url);
    await browser.goto(url);
    const answer = await answered;
    expect(answer.status).toBe(status);
  });

/**
 * Waits until the scripts have taken the page over, which is when the head the server wrote is gone for their own. A click
 * before that is a plain navigation.
 */
export const takenOver = ({ browser }: ShellPage) =>
  test.step('The scripts take the page over', async () => {
    await expect(browser.locator('head > [data-rh]')).toHaveCount(0);
  });

/** The Variant link a request of the page's script asks about, not a navigation to it; none for any other request. */
export const askedVariant = ({ headers, url }: WebRequest): string | undefined => {
  const variant = new URL(url).searchParams.get('variant');
  return variant !== null && headers['accept']?.startsWith(PURCHASE_MEDIA_TYPE) === true
    ? `?variant=${variant}`
    : undefined;
};
