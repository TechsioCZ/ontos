import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test('AC-04-03 confirming an exact ABRA code opens the parent with the matched SKU', async ({ shop, browser }) => {
  const { slug, variantCode } = CATALOG.product;
  await shop.openHome();
  const search = browser.locator('form[data-sf-hydrated] input[role="combobox"]');
  await search.fill(variantCode);
  // Confirm the code itself, without choosing a suggestion.
  await search.press('Enter');
  await expect
    .poll(() => browser.evaluate(() => location.pathname), {
      timeout: 30_000,
      message: `exact code ${variantCode} should open its parent product`,
    })
    .toBe(`/cs/produkt/${slug}`);
  await expect(browser.locator('h1#product-title')).toBeVisible();
  const row = `table[aria-rowcount] tr[aria-rowindex]:has(> td[aria-label="${variantCode}"])`;
  await expect(browser.locator(row)).toBeVisible();
  const selected = await browser.locator(`${row} [data-variant-detail-link]`).getAttribute('data-variant-detail-link');
  if (!selected) throw new Error('Missing matching variant id');
  expect(await browser.evaluate(() => new URL(location.href).searchParams.get('variantIds'))).toBe(selected);
});
