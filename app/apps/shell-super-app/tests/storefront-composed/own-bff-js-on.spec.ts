import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { scanForLeaks } from '../support/storefront-acceptance/scanners.ts';
import { input, productUrl } from './composed-input.ts';
import { collectResponses } from './responses.ts';

/*
 * E1-02: the browser talks to its own deployment only, the deployment asks the Storefront API, and nothing the browser
 * is sent or keeps holds a credential, a token or an id of the run.
 */

/**
 * Waits until the scripts have taken the page over, which is when the head the server wrote is gone for their own. A click
 * before that is a plain navigation, and the bodies of the page it leaves can no longer be read.
 */
const takenOver = async (page: Page) => {
  await expect(page.locator('head > [data-rh]')).toHaveCount(0);
};

test('E1-02 a browser chooses a Variant through its own deployment and is sent no credential', async ({
  context,
  page,
}) => {
  const url = productUrl('dep-multi');
  const origins = new Set<string>();
  const surfaces: { name: string; text: string }[] = [];
  const responses = collectResponses(page);
  page.on('request', (request) => {
    const { origin, pathname, search } = new URL(request.url());
    origins.add(origin);
    surfaces.push({
      name: `request ${pathname}`,
      text: `${pathname}${search}\n${JSON.stringify(request.headers())}\n${request.postData() ?? ''}`,
    });
  });
  const variants = page.getByRole('navigation', { name: 'Varianta' }).getByRole('link');
  // The choice is made once the scripts have the page, so it is asked in place: the request of the browser to its own
  // deployment's server that this row is about. The page waits only so long for that ask, and the deployment's reads of
  // the owners have a deadline of their own, which the first reads of a run can outlast: such an ask ends with no facts
  // and is made again on a page opened anew. The bodies of a document are read before it is left, so every answer of
  // every attempt is scanned.
  await expect(async () => {
    const response = await page.goto(url);
    // Finish reading even a failed document before Playwright retries the navigation.
    await responses();
    expect(response?.status()).toBe(200);
    await takenOver(page);
    const asked = page.waitForRequest(
      (request) => request.resourceType() === 'fetch' && new URL(request.url()).searchParams.has('variant'),
    );
    await variants.nth(1).click();
    const ask = await asked;
    // None where the page gave the ask up before an answer came.
    const facts = await ask.response();
    await responses();
    expect(facts?.status()).toBe(200);
  }).toPass({ timeout: 90_000 });
  await expect(variants.nth(1)).toHaveAttribute('aria-current', 'true');
  const { answeredAsks, surfaces: answered } = await responses();
  // The answer about the chosen Variant is among what is scanned.
  expect(answeredAsks).toEqual([new URL(url).origin]);
  surfaces.push(
    ...answered,
    { name: 'the rendered document', text: await page.content() },
    {
      name: 'storage',
      text: await page.evaluate(() =>
        JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie]),
      ),
    },
    { name: 'cookies', text: JSON.stringify(await context.cookies()) },
  );
  expect([...origins]).toEqual([new URL(url).origin]);
  expect(await context.cookies()).toEqual([]);
  // The findings name what leaked and where, never the value.
  expect(scanForLeaks(surfaces, input.canaries)).toEqual([]);
});
