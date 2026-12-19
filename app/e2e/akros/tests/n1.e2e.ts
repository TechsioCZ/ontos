import { n1Url } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';

test('the N1 storefront home loads and lists products', async ({ browser, screen }) => {
  await browser.goto(n1Url(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const main = screen.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  // Product names are level-3 headings that carry the link to the product.
  await expect(main.getByRole('heading', { level: 3 }).getByRole('link').first()).toBeVisible({ timeout: 30_000 });
});
