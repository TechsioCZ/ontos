import { b2bUrl, shopUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';

test(
  'B2B gates the catalogue but admits a claim and keeps its proof out of registration',
  { tags: ['akros-next'], timeout: 90_000 },
  async ({ browser, screen }) => {
    const origin = b2bUrl();
    await browser.goto(`${origin}/cs`, { waitUntil: 'domcontentloaded' });
    await expect(screen.getByRole('heading', { name: 'Přihlášení do B2B' })).toBeVisible();
    expect(await browser.evaluate(() => window.location.pathname)).toBe('/cs/prihlaseni');
    expect(await browser.evaluate(async () => (await fetch('/api/ontos/search')).status)).toBe(401);

    // Synthetic fragment: the anonymous POST must ask for authentication without redeeming anything.
    await browser.goto(`${origin}/cs/pozvanka/84eb9cb7-1bee-4f25-93e9-29a515946627#proof=test&reference=example`);
    await expect.poll(() => browser.evaluate(() => window.location.hash)).toBe('');
    await screen.getByRole('button', { name: 'Přijmout pozvánku' }).click();
    await expect(browser.locator('#login-email')).toBeVisible();
    const registration = screen.getByRole('link', { name: 'Vytvořte si účet a nastavte heslo' });
    await expect(registration).toHaveAttribute('href', new URL('/cs/registrace', shopUrl()).href);
    await expect(registration).toHaveAttribute('target', '_blank');
    await browser.goto(new URL('/cs/registrace', shopUrl()).href);
    await expect(browser.locator('#register-password')).toBeVisible();
  },
);
