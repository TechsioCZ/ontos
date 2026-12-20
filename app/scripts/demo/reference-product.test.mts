import { randomUUID } from 'node:crypto';
import { expect, it } from 'effect-rstest';
import { referenceSelection } from './reference-product.mts';

const offer = {
  active: true,
  availability: 'IN_STOCK',
  catalogProductId: randomUUID(),
  catalogVariantId: randomUUID(),
  currentPriceMinor: 100,
  grossPriceMinor: 121,
  stockOnHand: 3,
} as const;
it('reuses only a public, priced, stocked Catalog selection', () => {
  expect(referenceSelection(offer)).toEqual({ productId: offer.catalogProductId, variantId: offer.catalogVariantId });
  for (const change of [
    { stockOnHand: 0 },
    { availability: 'UNKNOWN' },
    { currentPriceMinor: 0 },
    { grossPriceMinor: 0 },
    { published: false },
    { stockTracked: false },
    { active: false },
    { catalogVariantId: '' },
    { catalogProductId: '' },
  ] as const) {
    expect(referenceSelection({ ...offer, ...change })).toBeNull();
  }
});
it('does not combine one variant’s price with another’s stock or the parent aggregate', () => {
  const variant = { ...offer, catalogVariantId: randomUUID(), priceMinor: 100 };
  const split = [
    { ...variant, stockOnHand: 0 },
    { ...variant, catalogVariantId: randomUUID(), priceMinor: 0 },
  ];
  expect(referenceSelection({ ...offer, variantRecords: split })).toBeNull();
  expect(referenceSelection({ ...offer, variantRecords: [...split, variant] })).toEqual({
    productId: offer.catalogProductId,
    variantId: variant.catalogVariantId,
  });
});
