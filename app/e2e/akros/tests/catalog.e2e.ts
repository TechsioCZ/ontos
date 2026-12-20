import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test('home page loads and lists products', async ({ shop, browser }) => {
  await shop.openHome();
  await expect(browser.locator('main h1#home-carousel-title')).toBeVisible();
  const featured = shop.listing('featured');
  const titles = await shop.cardTitles(featured);
  expect(titles.length, 'product cards on the home page').toBeGreaterThan(0);
  for (const title of titles) expect(title, 'a product card has a name').not.toBe('');
});

test('category page loads and lists products', async ({ shop, browser }) => {
  await shop.openCategory(CATALOG.category.slug);
  expect(await browser.evaluate(() => location.pathname)).toBe(`/cs/kategorie/${CATALOG.category.slug}`);
  await expect(browser.locator('h1#category-title')).toBeVisible();
  const titles = await shop.cardTitles(shop.listing('category'));
  expect(titles.length, `products listed in ${CATALOG.category.slug}`).toBeGreaterThan(0);
});

test('typing in the category filter narrows the listed products', async ({ shop }) => {
  await shop.openCategory(CATALOG.category.slug);
  const listing = shop.listing('category');
  const before = await shop.cardTitles(listing);
  expect(before.length, 'products before filtering').toBeGreaterThan(0);

  await shop.typeCategoryFilter(CATALOG.filter.query);

  // Every card of the narrowed listing matches the query, and there are fewer than before.
  await expect
    .poll(
      async () => {
        const titles = await shop.cardTitles(listing);
        return (
          titles.length > 0 &&
          titles.length < before.length &&
          titles.every((title) => CATALOG.filter.matches.test(title))
        );
      },
      { timeout: 30_000, message: `the listing to narrow to products matching "${CATALOG.filter.query}"` },
    )
    .toBe(true);
});

test('a category filter nothing matches lists no products', async ({ shop, browser }) => {
  await shop.openCategory(CATALOG.category.slug);
  const listing = shop.listing('category');
  expect((await shop.cardTitles(listing)).length, 'products before filtering').toBeGreaterThan(0);

  await shop.typeCategoryFilter(CATALOG.filterNoMatch);
  await expect(browser.locator('[data-testid="category-result-count"]:not([data-pending])')).toHaveAttribute(
    'data-count',
    '0',
    { timeout: 30_000 },
  );
  await expect(listing).toBeVisible();

  await expect.poll(() => shop.cardTitles(listing), { timeout: 30_000, message: 'the listing to empty' }).toEqual([]);
});

test('product detail shows price and stock for each variant', async ({ shop, browser }) => {
  await shop.openProduct(CATALOG.product.slug);
  await expect(browser.locator('h1#product-title')).toBeVisible();
  const variant = await shop.readVariant(CATALOG.product.variantCode);
  expect(variant.netUnitMinor, 'net unit price').toBeGreaterThan(0);
  expect(variant.grossUnitMinor, 'gross unit price is net plus VAT').toBeGreaterThan(variant.netUnitMinor);
  expect(variant.available, 'variant is available').toBe(true);
  expect(variant.orderableMax, 'orderable stock').toBeGreaterThan(0);
});
