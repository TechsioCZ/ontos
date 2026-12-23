import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { DiscoveryProductHitSchema } from '../../src/domain/discovery-result.ts';
import { STOREFRONT_SEARCH_PARSE_OPTIONS } from '../../src/domain/storefront-search.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const catalog = (type: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const productRef = catalog('product', 'ab222222-2222-4222-8222-222222222222');
const variant = { kind: 'variant', variantRef: catalog('variant', 'ab333333-3333-4333-8333-333333333333') };
const otherVariant = { kind: 'variant', variantRef: catalog('variant', 'ab444444-4444-4444-8444-444444444444') };
const packageDefinitionRef = catalog('package-definition', 'ab555555-5555-4555-8555-555555555555');
const carton = { kind: 'package_option', packageDefinitionRef, variantRef: variant.variantRef };
const product = { identity: { kind: 'product', productRef }, title: 'Vrták' };
const sku = (target: typeof variant | typeof carton) => ({ codeKind: 'sku', kind: 'current_code', target });
const decode = Schema.decodeUnknownOption(DiscoveryProductHitSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);

it('preserves the released choice without deriving one from a reason or an optional Product hint', () => {
  for (const exactTarget of [variant, otherVariant, carton]) {
    const explained = { ...product, matchReasons: [sku(exactTarget)] };
    const exact = { ...explained, exactTarget };
    expect(Option.getOrUndefined(decode(exact))).toEqual(exact);
    // A competing undisclosed filter witness may prevent release despite this public code reason.
    expect(Option.getOrUndefined(decode(explained))).toEqual(explained);
    expect(Option.isNone(decode({ ...explained, targetHint: exactTarget }))).toBe(true);
    expect(Option.isNone(decode({ ...exact, url: '/invented' }))).toBe(true);
  }
});

it('never substitutes loose units, a different package, or another Variant for a Current package SKU', () => {
  const hit = { ...product, matchReasons: [sku(carton)] };
  for (const exactTarget of [
    variant,
    { ...carton, packageDefinitionRef: catalog('package-definition', 'ab666666-6666-4666-8666-666666666666') },
    { ...carton, variantRef: otherVariant.variantRef },
    { ...carton, quantity: 12 },
  ]) {
    expect(Option.isNone(decode({ ...hit, exactTarget }))).toBe(true);
  }
});

it('rejects a Variant carrying a package even when the client would otherwise strip extra fields', () => {
  const mixed = { ...variant, packageDefinitionRef };
  const read = Schema.decodeUnknownOption(DiscoveryProductHitSchema);
  expect(Option.isNone(read({ ...product, exactTarget: mixed, matchReasons: [sku(variant)] }))).toBe(true);
  expect(Option.isNone(read({ ...product, exactTarget: variant, matchReasons: [sku(mixed)] }))).toBe(true);
});
