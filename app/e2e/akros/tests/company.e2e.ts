import { b2bUrl, shopUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';

test(
  'B2B gates the catalogue but admits a claim and keeps its proof out of registration',
  { tags: ['akros-next'], timeout: 90_000 },
  async ({ browser }) => {
    const origin = b2bUrl();
    await browser.goto(`${origin}/cs`, { waitUntil: 'domcontentloaded' });
    await expect(browser.locator('#login-email')).toBeVisible();
    expect(await browser.evaluate(() => window.location.pathname)).toBe('/cs/prihlaseni');
    expect(await browser.evaluate(async () => (await fetch('/api/ontos/search')).status)).toBe(401);

    // Synthetic fragment: the anonymous POST must ask for authentication without redeeming anything.
    await browser.goto(`${origin}/cs/pozvanka/84eb9cb7-1bee-4f25-93e9-29a515946627#proof=test&reference=example`);
    await expect.poll(() => browser.evaluate(() => window.location.hash)).toBe('');
    const claim = browser.waitForResponse({ method: 'POST', url: /\/api\/ontos\/account\/invitation$/u });
    await browser.locator('section:has(h1) button[type="button"]').click();
    expect((await claim).status).toBe(401);
    await expect(browser.locator('#login-email')).toBeVisible();
    const registration = browser.locator('section:has(#login-email) a[target="_blank"][rel~="noreferrer"]');
    await expect(registration).toHaveAttribute('href', new URL('/cs/registrace', shopUrl()).href);
    await browser.goto(new URL('/cs/registrace', shopUrl()).href);
    await expect(browser.locator('#register-password')).toBeVisible();
  },
);
