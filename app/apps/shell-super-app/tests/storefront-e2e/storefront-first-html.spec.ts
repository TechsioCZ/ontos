import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { deploymentFixtures } from '../support/storefront-acceptance/fixtures.ts';
import { scanForLeaks } from '../support/storefront-acceptance/scanners.ts';

// Request a configured language path so a missing language cannot mask a host admission failure.
// Discovery is online, while the Market is deliberately offline.
const [served, ...others] = deploymentFixtures;
const approved = served?.languages ?? [];
const foreign = others.flatMap(({ hosts }) => hosts);

const answerOf = async (page: Page, host: string, segment: string) => {
  const response = await page.goto(`http://${host}/${segment}`);
  expect(response, `${host} answers`).not.toBeNull();
  return { headers: response?.headers() ?? {}, html: (await response?.text()) ?? '', status: response?.status() ?? 0 };
};

for (const { preferredHost: host, urlSegment = '' } of approved) {
  test(`${host}, approved by discovery, is answered by its deployment with the guard's headers and no credential`, async ({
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
