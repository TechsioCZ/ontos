import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

test('home page loads and lists products', async ({ shop, screen }) => {
  await shop.openHome();
  await expect(screen.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
  const featured = shop.listing(/^Doporučujeme$/u);
  const titles = await shop.cardTitles(featured);
  expect(titles.length, 'product cards on the home page').toBeGreaterThan(0);
  for (const title of titles) expect(title, 'a product card has a name').not.toBe('');
});

test('category page loads and lists products', async ({ shop, screen }) => {
  await shop.openCategory(CATALOG.category.slug);
  await expect(screen.getByRole('heading', CATALOG.category.title, { level: 1, exact: false })).toBeVisible();
  const titles = await shop.cardTitles(shop.listing(/^Produkty/u));
  expect(titles.length, `products listed in ${CATALOG.category.slug}`).toBeGreaterThan(0);
});

test('typing in the category filter narrows the listed products', async ({ shop }) => {
  await shop.openCategory(CATALOG.category.slug);
  const listing = shop.listing(/^Produkty/u);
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

test('a category filter nothing matches lists no products', async ({ shop }) => {
  await shop.openCategory(CATALOG.category.slug);
  const listing = shop.listing(/^Produkty/u);
  expect((await shop.cardTitles(listing)).length, 'products before filtering').toBeGreaterThan(0);

  await shop.typeCategoryFilter(CATALOG.filterNoMatch);

  await expect.poll(() => shop.cardTitles(listing), { timeout: 30_000, message: 'the listing to empty' }).toEqual([]);
});

test('product detail shows price and stock for each variant', async ({ shop, screen }) => {
  await shop.openProduct(CATALOG.product.slug);
  await expect(screen.getByRole('heading', { level: 1 })).toBeVisible();
  const variant = await shop.readVariant(CATALOG.product.variantCode);
  expect(variant.netUnitMinor, 'net unit price').toBeGreaterThan(0);
  expect(variant.grossUnitMinor, 'gross unit price is net plus VAT').toBeGreaterThan(variant.netUnitMinor);
  expect(variant.availabilityText, 'availability text').not.toBe('');
  expect(variant.orderableMax, 'orderable stock').toBeGreaterThan(0);
});
