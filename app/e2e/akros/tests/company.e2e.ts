import { CATALOG } from '../lib/data.ts';
import { required } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import type { ShopCtx } from '../lib/shop.ts';

const PRODUCT = `/cs/produkt/${CATALOG.product.slug}`;

/** What an anonymous visitor of the shop's own address gets now, whoever visited before. */
const asGuest = (browser: ShopCtx['browser']) =>
  browser.evaluate(async (path: string) => {
    const pages = await Promise.all(
      ['/cs', path].map(async (page) => (await fetch(page, { cache: 'no-store', credentials: 'omit' })).text()),
    );
    const cartImport = await fetch('/api/ontos/cart/import', {
      body: JSON.stringify({ rows: [{ code: '1', quantity: 1, row: 1 }] }),
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    return { cartImport: cartImport.status, html: pages.join('') };
  }, PRODUCT);

test(
  "a company's buyer gets the company's shop on the normal address, and nobody else does",
  { tags: ['akros-next'], timeout: 180_000 },
  async ({ browser, shop }) => {
    await shop.open('/cs');
    // The phone layout keeps the company's name and the sign-out in its menu.
    test.skip(await browser.evaluate(() => innerWidth < 768), 'the desktop target covers the header');
    expect((await asGuest(browser)).cartImport).toBe(404);

    await shop.signInCompany(required('AKROS_B2B_TEST_EMAIL'), required('AKROS_B2B_TEST_PASSWORD'));
    await expect(browser.locator('[data-sf-header-company]')).toBeVisible({ timeout: 30_000 });
    const company = (await browser.locator('[data-sf-header-company]').innerText()).trim();
    expect(company).not.toBe('');

    // The buyer's product: net price first, labelled as their own, with warehouses, and never stored by a cache.
    await shop.openProduct(CATALOG.product.slug);
    await expect(browser.locator('[data-sf-your-price]').first()).toBeVisible({ timeout: 30_000 });
    expect(
      await browser.evaluate(async (path: string) => (await fetch(path)).headers.get('cache-control'), PRODUCT),
    ).toContain('no-store');

    // A guest asked right after the buyer still gets the public shop.
    const after = await asGuest(browser);
    expect(after.cartImport).toBe(404);
    expect(after.html).not.toContain(company);
    expect(after.html).not.toContain('data-sf-header-company');
    expect(after.html).not.toContain('data-sf-your-price');

    // Signing out returns this tab to the retail shop without a reload.
    await browser.locator('[data-sf-header-session="authenticated"] button').first().click();
    await expect(browser.locator('#login-email')).toBeVisible({ timeout: 30_000 });
    await expect(browser.locator('[data-sf-header-company]')).toHaveCount(0);
  },
);

test(
  'an invitation opens on the shop, asks for a sign-in and keeps its proof out of registration',
  { tags: ['akros-next'], timeout: 90_000 },
  async ({ browser, shop }) => {
    await shop.open('/cs');
    const origin = await browser.evaluate(() => window.location.origin);
    // Synthetic fragment: the anonymous POST must ask for authentication without redeeming anything.
    await browser.goto(`${origin}/cs/pozvanka/84eb9cb7-1bee-4f25-93e9-29a515946627#proof=test&reference=example`);
    await expect.poll(() => browser.evaluate(() => window.location.hash)).toBe('');
    const claim = browser.waitForResponse({ method: 'POST', url: /\/api\/ontos\/account\/invitation$/u });
    await browser.locator('section:has(h1) button[type="button"]').click();
    expect((await claim).status).toBe(401);
    await expect(browser.locator('#login-email')).toBeVisible();
    await expect(browser.locator('section:has(#login-email) a[target="_blank"][rel~="noreferrer"]')).toHaveAttribute(
      'href',
      '/cs/registrace',
    );
  },
);
