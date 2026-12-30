import { expect } from 'e2e';

import { test } from '../support/shell-page.ts';
import { scanForLeaks } from '../support/storefront-acceptance/scanners.ts';
import { input, productUrl } from '../support/storefront-composed/composed-input.ts';
import { VARIANT_LINK, askedVariant, opens, takenOver } from '../support/storefront-composed/product-page.ts';
import { recordWire } from '../support/storefront-composed/wire.ts';

/*
 * E1-02: the browser talks to its own deployment only, the deployment asks the Storefront API, and nothing the browser
 * is sent or keeps holds a credential, a token or an id of the run.
 */

test('E1-02 a browser chooses a Variant through its own deployment and is sent no credential', async ({ page }) => {
  const { browser } = page;
  const url = productUrl('dep-multi');
  const wire = await recordWire(page);
  const second = browser.locator(VARIANT_LINK).nth(1);
  // The choice is made once the scripts have the page, so it is asked in place: the request of the browser to its own
  // deployment's server that this row is about. The page waits only so long for that ask, and the deployment's reads of
  // the owners have a deadline of their own, which the first reads of a run can outlast: such an ask ends with no facts
  // and is made again on a page opened anew.
  await expect(async () => {
    await opens(page, url);
    await takenOver(page);
    const answered = browser.waitForResponse(({ request }) => askedVariant(request) !== undefined, {
      timeout: 30_000,
    });
    await second.click();
    const facts = await answered;
    expect(facts.status).toBe(200);
  }).toPass({ timeout: 90_000 });
  await expect(second).toHaveAttribute('aria-current', 'true');
  // The answer about the chosen Variant is among what is scanned.
  expect([...wire.answeredAsks]).toEqual([new URL(url).origin]);
  const cookies = await browser.cookies();
  const surfaces = [
    ...wire.surfaces,
    { name: 'the rendered document', text: await browser.evaluate(() => document.documentElement.outerHTML) },
    {
      name: 'storage',
      text: await browser.evaluate(() =>
        JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie]),
      ),
    },
    { name: 'cookies', text: JSON.stringify(cookies) },
  ];
  expect([...wire.origins]).toEqual([new URL(url).origin]);
  expect(cookies).toEqual([]);
  // The findings name what leaked and where, never the value.
  expect(scanForLeaks(surfaces, input.canaries)).toEqual([]);
});
