import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import { describe, expect, it } from 'effect-rstest';

import { discoveryMemberKey } from '../../src/projection/document/evidence.ts';
import { retailPriceCohorts } from '../../src/query/listing.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const ref = (type: string, digit: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
type Ref = ReturnType<typeof ref>;
const productRef = ref('product', '1');
const red = ref('variant', '2');
const blue = ref('variant', '3');
const box = ref('package-definition', '4');

const redVariant = { productRef, variantRef: red };
const redBox = { packageOption: { optionRef: box }, productRef, variantRef: red };
const blueVariant = { productRef, variantRef: blue };
const roster = [{ productRef, selections: [redVariant, redBox, blueVariant].map((selection) => ({ selection })) }];
// Core returns the member keys the projection stored: red may be shown, blue's identity is internal.
const memberKey = (variant: Ref) => discoveryMemberKey(variant, variant === blue ? ['MATCH'] : ['DISPLAY', 'MATCH']);
const pageHits = (matched: readonly Ref[], key: (variant: Ref) => string = memberKey) => [
  { document: { ref: productRef }, matchedMembers: matched.map(key) },
];
const exactRed = { variantRef: red };
const exactBox = { packageDefinitionRef: box, variantRef: red };
const hit = (exactTarget: typeof exactRed | typeof exactBox | null) => [
  exactTarget === null ? { identity: { productRef } } : { exactTarget, identity: { productRef } },
];
const cohorts = (
  priceAvailabilityPolicy: 'MATCHING_SELECTIONS' | 'PRODUCT_LEVEL',
  variantPolicy: 'STRICT_COMPATIBILITY' | 'BROAD_PRODUCT',
  matched: readonly Ref[],
  exactTarget: typeof exactRed | typeof exactBox | null = null,
) =>
  retailPriceCohorts({ priceAvailabilityPolicy, variantPolicy }, pageHits(matched), hit(exactTarget), roster).map(
    ({ selections }) => selections,
  );

describe('Retail price cohorts (E-PRICE-BASIS/A, I4-PRICE)', () => {
  it('keeps only the Variants Core matched after every other condition under MATCHING_SELECTIONS', () => {
    expect(cohorts('MATCHING_SELECTIONS', 'BROAD_PRODUCT', [red])).toEqual([[redVariant, redBox]]);
    expect(cohorts('MATCHING_SELECTIONS', 'BROAD_PRODUCT', [red, blue])).toEqual([[redVariant, redBox, blueVariant]]);
    // No matched Variant names no relevant selection: the metric stays unknown, never all selections.
    expect(cohorts('MATCHING_SELECTIONS', 'BROAD_PRODUCT', [])).toEqual([[]]);
    // A bare Catalog ref is not a stored member key and matches nothing.
    const options = { priceAvailabilityPolicy: 'MATCHING_SELECTIONS', variantPolicy: 'BROAD_PRODUCT' } as const;
    const bare = retailPriceCohorts(options, pageHits([red, blue], catalogSearchRefKey), hit(null), roster);
    expect(bare.map(({ selections }) => selections)).toEqual([[]]);
  });

  it('keeps every selection of the Product under PRODUCT_LEVEL, whatever matched', () => {
    expect(cohorts('PRODUCT_LEVEL', 'BROAD_PRODUCT', [blue])).toEqual([[redVariant, redBox, blueVariant]]);
  });

  it('narrows to the exact code target only under STRICT_COMPATIBILITY', () => {
    expect(cohorts('MATCHING_SELECTIONS', 'STRICT_COMPATIBILITY', [red], exactBox)).toEqual([[redBox]]);
    expect(cohorts('PRODUCT_LEVEL', 'STRICT_COMPATIBILITY', [red, blue], exactRed)).toEqual([[redVariant]]);
    expect(cohorts('MATCHING_SELECTIONS', 'BROAD_PRODUCT', [red], exactBox)).toEqual([[redVariant, redBox]]);
    expect(cohorts('MATCHING_SELECTIONS', 'STRICT_COMPATIBILITY', [red])).toEqual([[redVariant, redBox]]);
  });
});
