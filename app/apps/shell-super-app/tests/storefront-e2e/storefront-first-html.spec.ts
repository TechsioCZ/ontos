import { expect } from 'e2e';

import { test } from '../support/shell-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import { deploymentFixtures } from '../support/storefront-acceptance/fixtures.ts';
import { scanForLeaks } from '../support/storefront-acceptance/scanners.ts';

// Request a configured language path so a missing language cannot mask a host admission failure.
// The homepage request requires a Market choice.
const [served, ...others] = deploymentFixtures;
const approved = served?.languages ?? [];
const foreign = others.flatMap(({ hosts }) => hosts);

const answerOf = ({ browser }: ShellPage, host: string, segment: string) =>
  test.step(`${host} answers`, async () => {
    const url = `http://${host}/${segment}`;
    const answered = browser.waitForResponse((response) => response.url === url);
    await browser.goto(url);
    const { headers, status, ...response } = await answered;
    return { headers, html: await response.text(), status };
  });

for (const { preferredHost: host, urlSegment = '' } of approved) {
  test(`${host}, approved by the deployment, is answered by its deployment with the guard's headers and no credential`, async ({
    page,
  }) => {
    const { headers, html, status } = await answerOf(page, host, urlSegment);
    expect(status, `${host} answered ${status}`).toBe(503);
    expect(headers['x-content-type-options'], 'nosniff').toBe('nosniff');
    expect(headers['content-security-policy'] ?? '', 'no framing').toContain("frame-ancestors 'none'");
    expect(headers['x-powered-by'], 'no framework banner').toBeUndefined();
    expect(scanForLeaks([{ name: `${host} first HTML`, text: html }], [])).toEqual([]);
  });
}

for (const host of foreign) {
  test(`${host}, a host of another deployment, is refused by this one with 404`, async ({ page }) => {
    const { headers, status } = await answerOf(page, host, approved[0]?.urlSegment ?? '');
    expect(status, `${host} answered ${status}`).toBe(404);
    expect(headers['x-content-type-options'], 'nosniff').toBe('nosniff');
  });
}
