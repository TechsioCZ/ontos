import { shopUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';

test(
  'AC-01-03 / AC-02-01 A company can follow the login page link to registration with IČO',
  { timeout: 90_000 },
  async ({ browser }) => {
    await browser.goto(new URL('/cs/prihlaseni', shopUrl()).href, { waitUntil: 'domcontentloaded' });
    const link = browser.locator('section:has(#login-email) a[href$="/cs/registrace"]');
    await expect(link).toBeVisible();
    const href = await link.getAttribute('href');
    if (!href) throw new Error('Missing registration destination');
    const destination = new URL(href, await browser.evaluate(() => window.location.href));
    expect(destination.origin).toBe(new URL(shopUrl()).origin);
    await browser.goto(destination.href, { waitUntil: 'domcontentloaded' });
    const form = browser.locator('form:has(#register-email)');
    await expect(form).toBeVisible();
    await browser.locator('form:has(#register-email) #register-b2b').click();
    await expect(form.getByRole('textbox', { name: /^IČO?(?:\s|\*|$)/u })).toBeVisible();
  },
);
