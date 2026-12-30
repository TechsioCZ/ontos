import { expect } from 'e2e';

import { test } from '../support/shell-page.ts';

const FORM = 'form[action="/cs/login"]';
const CREDENTIALS = 'input[name="login"], input[name="password"]';

// These tests need no accounts or database fixture. Blocking scripts keeps the real SSR document unhydrated.
// Before hydration the sign-in form is a POST form without credential fields: effect-form renders the fields once
// the page hydrates, so nothing can be typed, and a forced native submission still sends only a POST body.
test('before hydration the sign-in form offers no credential field and submits only by POST', async ({ page }) => {
  const { browser } = page;
  const requests: string[] = [];
  await browser.route('**/*', async (route) => {
    requests.push(route.request.url);
    await (new URL(route.request.url).pathname.endsWith('.js') ? route.abort() : route.continue());
  });
  await browser.goto('/cs/login', { waitUntil: 'domcontentloaded' });
  await expect(browser.locator(FORM)).toHaveAttribute('method', 'post');
  await expect(browser.locator(CREDENTIALS)).toHaveCount(0);
  const submitted = browser.waitForResponse(
    (response) => response.status === 303 && response.request.method === 'POST',
  );
  await browser.evaluate((form) => {
    document.querySelector<HTMLFormElement>(form)?.submit();
    return null;
  }, FORM);
  await submitted;
  await expect(browser).toHaveURL(/\/cs\/login$/u);
  expect(requests.some((url) => url.includes('password='))).toBe(false);
});

test('a browser that runs no script gets no credential field to type into', async ({ page, request }) => {
  // The raw document covers what only such a browser renders (`noscript`), the page what it does with the document.
  const document = await request.get('/cs/login');
  expect(await document.text()).not.toMatch(/<input[^>]*name="(?:login|password)"/u);
  await page.browser.route('**/cs/login', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      body: await response.body(),
      headers: { ...response.headers, 'content-security-policy': "script-src 'none'" },
      status: response.status,
    });
  });
  await page.browser.goto('/cs/login');
  await expect(page.browser.locator(FORM)).toHaveAttribute('method', 'post');
  await expect(page.browser.locator(CREDENTIALS)).toHaveCount(0);
  expect(new URL(await page.browser.url()).search).toBe('');
});
