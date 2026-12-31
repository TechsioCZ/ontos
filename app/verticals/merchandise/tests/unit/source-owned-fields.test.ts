import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import { ProductSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { sameSourceOwnedFields } from '../../src/services/source-owned-fields.ts';

/** A product read from its rows: every list and record is an object of its own. */
const decoded = () =>
  Schema.decodeUnknownSync(ProductSchema)({
    active: true,
    catalogProductId: 'catalog-1',
    category: 'Šrouby',
    createdAt: '2026-11-20T10:00:00Z',
    currentPriceMinor: 1000,
    description: 'Popis',
    erpCode: 'ERP-1',
    id: 'symmy-catalog-1',
    images: ['https://example.test/1.jpg'],
    importedVia: 'symmy',
    localized: { en: { name: 'Screw', slug: 'screw' } },
    lowStockThreshold: 0,
    name: 'Šroub',
    priceHistory: [],
    sku: 'ERP-1',
    symmyStock: [
      { catalogVariantId: 'variant-1', observations: { main: '2026-11-20T08:00:00Z' }, onHand: 7, variantId: 'v1' },
    ],
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
    updatedAt: '2026-11-20T10:00:00Z',
    variants: ['v1', 'v2'].map((id) => ({
      attributes: '',
      catalogVariantId: `variant-${id}`,
      id,
      name: id,
      priceMinor: 1000,
      sku: `SKU-${id}`,
    })),
  });
const product = decoded();
const withVariant = (change: Partial<NonNullable<Product['variants']>[number]>): Product => ({
  ...product,
  variants: (product.variants ?? []).map((variant, index) => (index === 1 ? { ...variant, ...change } : variant)),
});

it('a product built anew with the same source fields is a replay', () => {
  expect(sameSourceOwnedFields(decoded(), decoded())).toBe(true);
  // The import does not own these.
  expect(sameSourceOwnedFields({ ...product, lowStockThreshold: 5, updatedAt: product.createdAt }, product)).toBe(true);
  // Both signs of zero are the same price.
  expect(sameSourceOwnedFields({ ...product, currentPriceMinor: -0 }, { ...product, currentPriceMinor: 0 })).toBe(true);
  expect(sameSourceOwnedFields(withVariant({ priceMinor: -0 }), withVariant({ priceMinor: 0 }))).toBe(true);
});

it('every changed, added or removed source field is a change', () => {
  const [first, second] = product.variants ?? [];
  const { description: _description, ...undescribed } = product;
  const changed: readonly Product[] = [
    { ...product, active: false },
    { ...product, currentPriceMinor: 1001 },
    { ...product, name: 'Jiný' },
    { ...product, published: false },
    { ...product, images: [] },
    { ...product, localized: { en: { name: 'Bolt', slug: 'screw' } } },
    { ...product, priceTiers: [{ minimumQuantity: 2, priceExcludingVatMinor: 900, priceMinor: 900 }] },
    { ...product, symmyStock: (product.symmyStock ?? []).map((balance) => ({ ...balance, onHand: 8 })) },
    { ...product, symmyStock: [] },
    undescribed,
    withVariant({ sku: 'SKU-X' }),
    withVariant({ priceMinor: 1001 }),
    withVariant({ priceTiers: [{ minimumQuantity: 2, priceExcludingVatMinor: 900, priceMinor: 900 }] }),
    { ...product, variants: first === undefined ? [] : [first] },
    { ...product, variants: first === undefined || second === undefined ? [] : [second, first] },
  ];
  for (const other of changed) {
    expect(sameSourceOwnedFields(other, product)).toBe(false);
    expect(sameSourceOwnedFields(product, other)).toBe(false);
  }
});

it('a list both products share is not read', () => {
  const unread = new Proxy<string[]>([], {
    get: () => {
      throw new Error('A shared list was read');
    },
  });
  const shared = { ...product, images: unread };
  expect(sameSourceOwnedFields({ ...shared }, shared)).toBe(true);
});
