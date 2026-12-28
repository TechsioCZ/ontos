import { expect, test } from '../lib/fixtures.ts';

// A fast regression signal only. HLE-04 still needs the complete variant set checked on the controlled data.
for (const [first, ...others] of [
  ['M8x30', 'M8 x 30', 'M8×30', 'M8 × 30'],
  ['DIN7997', 'DIN 7997'],
] as const) {
  test(`AC-04-05 / HLE-04: same first page of product and exact variant links for ${first} and its spellings`, async ({
    shop,
    browser,
  }) => {
    async function hits(q: string) {
      await shop.open(`/cs/vyhledavani?${new URLSearchParams({ q })}`);
      await expect(browser.locator('#search-results-title')).toBeVisible();
      const links = await browser.evaluate(() =>
        Array.from(
          document.querySelectorAll<HTMLAnchorElement>(
            'section[aria-labelledby="search-results-title"] a.sf-product-card__name-link',
          ),
          (a) =>
            [a.pathname, new URL(a.href).searchParams.get('variantIds')?.split(',').sort().join(',') ?? ''].join(':'),
        ).sort(),
      );
      expect(links.length, `nonempty results for ${q}`).toBeGreaterThan(0);
      return links;
    }
    const reference = await hits(first);
    for (const q of others) expect(await hits(q), q).toEqual(reference);
  });
}
