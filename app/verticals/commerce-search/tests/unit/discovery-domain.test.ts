import { describe, expect, it } from 'effect-rstest';
import { Result, Schema } from 'effect';

import {
  DiscoveryProductHitSchema,
  DiscoveryProductHitsSchema,
  commerceSearchIdentityKey,
  discoveryExactTarget,
} from '@app/commerce-search-contracts/domain/discovery-result';
import {
  FacetGroupSchema,
  FacetGroupsSchema,
  compareFacetDecimals,
} from '@app/commerce-search-contracts/domain/facets';
import { MatchReasonSchema, memberMatchVariantRefs } from '@app/commerce-search-contracts/domain/match-reasons';
import type { MatchReason } from '@app/commerce-search-contracts/domain/match-reasons';
import {
  CommerceSearchCatalogTargetSchema,
  ExactTargetSchema,
  commerceSearchCatalogTargetKey,
} from '@app/commerce-search-contracts/domain/target-hint';
import { StorefrontSuggestionsResponseSchema } from '@app/commerce-search-contracts/domain/storefront-search';

const upperResource = <Ref extends { resourceId: string }>(ref: Ref) => ({
  ...ref,
  resourceId: ref.resourceId.toUpperCase(),
});

const strict = { onExcessProperty: 'error' } as const;
const tenantId = 'ab111111-1111-4111-8111-111111111111';
const anotherTenant = '22222222-2222-4222-8222-222222222222';
const catalog = <const ResourceType extends string>(resourceType: ResourceType, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});
const productRef = catalog('commerce.catalog.product', 'ab333333-3333-4333-8333-333333333333');
const redVariantRef = catalog('commerce.catalog.variant', 'ab444444-4444-4444-8444-444444444444');
const blueVariantRef = catalog('commerce.catalog.variant', '55555555-5555-4555-8555-555555555555');
const cartonRef = catalog('commerce.catalog.package-definition', 'ab666666-6666-4666-8666-666666666666');
const widthRef = catalog('commerce.catalog.attribute-definition', '77777777-7777-4777-8777-777777777777');
const millimetreRef = catalog('commerce.catalog.unit', '88888888-8888-4888-8888-888888888888');
const brandRef = catalog('commerce.catalog.brand', '99999999-9999-4999-8999-999999999999');
const categoryRef = catalog('commerce.catalog.product-category', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

const redVariant = { kind: 'variant', variantRef: redVariantRef } as const;
const blueVariant = { kind: 'variant', variantRef: blueVariantRef } as const;
const cartonOption = { kind: 'package_option', packageDefinitionRef: cartonRef, variantRef: redVariantRef } as const;
const cartonPackaging = { kind: 'package_level', packageDefinitionRef: cartonRef } as const;

const titleMatch = { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' } as const;
const axisMatch = { field: 'VARIANT_AXIS_VALUE', kind: 'text', mechanism: 'morphology' } as const;
const axisMatchOf = (variantRef: typeof redVariantRef) => ({ ...axisMatch, variantRef }) as const;
const categoryMembership = { filter: 'category', kind: 'applied_filter' } as const;
const attributeFilterOfProduct = { filter: 'attribute', kind: 'applied_filter' } as const;
const attributeFilterOf = (variantRef: typeof redVariantRef) => ({ ...attributeFilterOfProduct, variantRef }) as const;
const eightVariantRefs = ['1', '2', '3', '4', '5', '6', '7', '8'].map((digit) =>
  catalog('commerce.catalog.variant', `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${digit}`),
);
const currentSku = (target: typeof redVariant | typeof blueVariant | typeof cartonOption) =>
  ({ codeKind: 'sku', kind: 'current_code', target }) as const;
const packagingGtin = { codeKind: 'gtin', kind: 'current_code', target: cartonPackaging } as const;
const historicalSku = { codeKind: 'sku', kind: 'historical_code', originalTarget: redVariant } as const;

const identity = { kind: 'product', productRef } as const;
const hit = { identity, matchReasons: [titleMatch], title: 'Vrták do betonu' };
const decodeHit = Schema.decodeUnknownResult(DiscoveryProductHitSchema, strict);
const decodeHits = Schema.decodeUnknownResult(DiscoveryProductHitsSchema, strict);
const decodeReason = Schema.decodeUnknownResult(MatchReasonSchema, strict);

describe('one hit per Product', () => {
  it('rejects a second hit of the same ProductRef even when another Variant matched', () => {
    const second = { ...hit, matchReasons: [currentSku(blueVariant)], title: 'Vrták do betonu, modrý' };
    expect(Result.isFailure(decodeHits([hit, second]))).toBe(true);
    expect(Result.isSuccess(decodeHits([hit]))).toBe(true);
  });

  it('accepts empty and single-tenant pages but rejects a Product UUID shared across Tenants', () => {
    const withProductRef = (ref: typeof productRef) => ({ ...hit, identity: { ...identity, productRef: ref } });
    expect(Result.isSuccess(decodeHits([]))).toBe(true);
    expect(
      Result.isSuccess(decodeHits([hit, withProductRef({ ...productRef, resourceId: blueVariantRef.resourceId })])),
    ).toBe(true);
    expect(Result.isFailure(decodeHits([hit, withProductRef({ ...productRef, tenantId: anotherTenant })]))).toBe(true);
  });

  it('keeps the separate reasons of eight matching Variants on the one hit', () => {
    const matchReasons = [titleMatch, ...eightVariantRefs.map(axisMatchOf)];
    const decoded = Schema.decodeUnknownSync(DiscoveryProductHitSchema, strict)({ ...hit, matchReasons });
    expect(decoded.matchReasons).toEqual(matchReasons);
    expect(new Set(memberMatchVariantRefs(decoded.matchReasons).map(({ resourceId }) => resourceId)).size).toBe(8);
    expect(decoded.exactTarget).toBeUndefined();
    expect(discoveryExactTarget(decoded.matchReasons)).toBeUndefined();
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons }))).toBe(true);
  });

  it('keeps two Variants that matched the same field by the same mechanism as two reasons', () => {
    const matchReasons = [axisMatchOf(redVariantRef), axisMatchOf(blueVariantRef)];
    const decoded = Schema.decodeUnknownSync(DiscoveryProductHitSchema, strict)({ ...hit, matchReasons });
    expect(decoded.matchReasons).toEqual(matchReasons);
    expect(
      Result.isFailure(decodeHit({ ...hit, matchReasons: [axisMatchOf(redVariantRef), axisMatchOf(redVariantRef)] })),
    ).toBe(true);
  });

  it('returns a Product that is in the answer only through an applied category or filter', () => {
    const decoded = Schema.decodeUnknownSync(
      DiscoveryProductHitSchema,
      strict,
    )({
      ...hit,
      matchReasons: [categoryMembership],
    });
    expect(decoded.matchReasons).toEqual([categoryMembership]);
    expect(discoveryExactTarget(decoded.matchReasons)).toBeUndefined();
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons: [categoryMembership] }))).toBe(
      true,
    );
    expect(Result.isFailure(decodeHit({ ...hit, matchReasons: [categoryMembership, categoryMembership] }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...categoryMembership, categoryRef }))).toBe(true);
    expect(Result.isFailure(decodeReason({ filter: 'price', kind: 'applied_filter' }))).toBe(true);
  });

  it('identifies a result by owner identity, not by title or kind alone', () => {
    const category = { categoryRef, kind: 'category' } as const;
    expect(commerceSearchIdentityKey(identity)).toBe(commerceSearchIdentityKey({ kind: 'product', productRef }));
    expect(commerceSearchIdentityKey(identity)).not.toBe(commerceSearchIdentityKey(category));
    expect(commerceSearchIdentityKey(identity)).not.toBe(
      commerceSearchIdentityKey({ kind: 'product', productRef: { ...productRef, tenantId: anotherTenant } }),
    );
  });

  it('does not turn a hit into a route, price or purchase grant', () => {
    for (const field of ['url', 'price', 'purchaseEligible', 'catalogSelection']) {
      expect(Result.isFailure(decodeHit({ ...hit, [field]: true }))).toBe(true);
    }
  });
});

describe('match reasons', () => {
  it('keeps safe witnesses distinct from attributed and Product-level reasons', () => {
    const undisclosedCode = { codeKind: 'sku', kind: 'current_code' } as const;
    const undisclosedText = { ...axisMatch, field: 'ATTRIBUTE', level: 'member' } as const;
    const undisclosedFilter = { ...attributeFilterOfProduct, level: 'member' } as const;
    const matchReasons = [
      currentSku(redVariant),
      { ...axisMatchOf(redVariantRef), field: undisclosedText.field },
      { ...axisMatch, field: undisclosedText.field },
      attributeFilterOfProduct,
      attributeFilterOf(redVariantRef),
      undisclosedCode,
      undisclosedText,
      undisclosedFilter,
    ];
    expect(Schema.decodeUnknownSync(DiscoveryProductHitSchema, strict)({ ...hit, matchReasons }).matchReasons).toEqual(
      matchReasons,
    );
    for (const reason of [undisclosedCode, undisclosedText, undisclosedFilter]) {
      const reasons = [currentSku(redVariant), reason];
      expect(discoveryExactTarget(reasons)).toBeUndefined();
      expect(Result.isSuccess(decodeHit({ ...hit, matchReasons: reasons }))).toBe(true);
      expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons: reasons }))).toBe(true);
      expect(Result.isFailure(decodeHit({ ...hit, matchReasons: [reason, reason] }))).toBe(true);
    }
    expect(Result.isSuccess(decodeReason({ ...undisclosedCode, codeKind: 'gtin' }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...undisclosedCode, kind: 'historical_code' }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...undisclosedCode, variantRef: redVariantRef }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...undisclosedText, variantRef: redVariantRef }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...undisclosedFilter, variantRef: redVariantRef }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...undisclosedText, mechanism: 'exact_title' }))).toBe(true);
  });

  it('rejects contradictory member witnesses without strict caller options', () => {
    const decode = Schema.decodeUnknownResult(MatchReasonSchema);
    expect(Result.isFailure(decode({ ...axisMatchOf(redVariantRef), level: 'member' }))).toBe(true);
    expect(Result.isFailure(decode({ ...attributeFilterOf(redVariantRef), level: 'member' }))).toBe(true);
  });

  it('rejects an exact target when default decoding encounters a second member witness with a UUID alias', () => {
    const decode = Schema.decodeUnknownResult(DiscoveryProductHitSchema);
    const canonicalRef = { ...blueVariantRef, resourceId: 'ab555555-5555-4555-8555-555555555555' };
    const variantRef = upperResource(canonicalRef);
    for (const reason of [{ ...axisMatchOf(variantRef), field: 'ATTRIBUTE' }, attributeFilterOf(variantRef)]) {
      const input = { ...hit, exactTarget: redVariant, matchReasons: [currentSku(redVariant), reason] };
      expect(Result.isFailure(decode(input))).toBe(true);
      expect(Result.isSuccess(decode({ ...hit, matchReasons: [{ ...reason, variantRef: canonicalRef }] }))).toBe(true);
    }
  });

  it('rejects uppercase UUID aliases at every Product, target and witness boundary', () => {
    const upperTenantId = tenantId.toUpperCase();
    const productTarget = { kind: 'product', productRef: upperResource(productRef) };
    const variantTarget = { ...redVariant, variantRef: upperResource(redVariantRef) };
    const packageTarget = { ...cartonOption, packageDefinitionRef: upperResource(cartonRef) };
    const decodeTarget = Schema.decodeUnknownResult(CommerceSearchCatalogTargetSchema, strict);
    const decodeExactTarget = Schema.decodeUnknownResult(ExactTargetSchema, strict);
    expect(
      Result.isFailure(decodeHit({ ...hit, identity: { ...identity, productRef: productTarget.productRef } })),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeHit({ ...hit, identity: { ...identity, productRef: { ...productRef, tenantId: upperTenantId } } }),
      ),
    ).toBe(true);
    expect(Result.isFailure(decodeTarget(productTarget))).toBe(true);
    expect(Result.isFailure(decodeExactTarget(variantTarget))).toBe(true);
    expect(Result.isFailure(decodeExactTarget(packageTarget))).toBe(true);
    expect(Result.isFailure(decodeReason(currentSku(variantTarget)))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...historicalSku, originalTarget: packageTarget }))).toBe(true);
    expect(
      Result.isFailure(decodeReason({ ...axisMatchOf(redVariantRef), variantRef: variantTarget.variantRef })),
    ).toBe(true);
    expect(Result.isFailure(decodeReason(attributeFilterOf({ ...redVariantRef, tenantId: upperTenantId })))).toBe(true);
  });

  it('keeps a hit without public reasons but rejects an unsupported exact target', () => {
    const unexplainedHit = { ...hit, matchReasons: [] };
    expect(Result.isSuccess(decodeHit(unexplainedHit))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...unexplainedHit, exactTarget: redVariant }))).toBe(true);

    const response = { groups: [{ group: 'PRODUCTS', hits: [unexplainedHit] }], state: 'suggestions' };
    const decodeResponse = Schema.decodeUnknownSync(StorefrontSuggestionsResponseSchema, strict);
    expect(decodeResponse(response)).toEqual(response);
  });

  it('requires well-formed, unique public reasons with no excess fields', () => {
    expect(Result.isFailure(decodeHit({ ...hit, matchReasons: [{ kind: 'text' }] }))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...hit, matchReasons: [{ ...titleMatch, variantRef: redVariantRef }] }))).toBe(
      true,
    );
    expect(Result.isFailure(decodeHit({ ...hit, matchReasons: [titleMatch, titleMatch] }))).toBe(true);
    expect(Result.isSuccess(decodeHit({ ...hit, matchReasons: [titleMatch, axisMatchOf(redVariantRef)] }))).toBe(true);
  });

  it('accepts an exact title match only on the Product title', () => {
    expect(Result.isSuccess(decodeReason({ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'exact_title' }))).toBe(
      true,
    );
    expect(
      Result.isFailure(decodeReason({ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'exact_title' })),
    ).toBe(true);
  });

  it('keeps the original target of a historical code and names no successor', () => {
    const decoded = Schema.decodeUnknownSync(MatchReasonSchema, strict)(historicalSku);
    expect(decoded).toEqual(historicalSku);
    expect(Result.isFailure(decodeReason({ ...historicalSku, successorTarget: blueVariant }))).toBe(true);
    expect(Result.isFailure(decodeReason({ codeKind: 'sku', kind: 'historical_code', target: redVariant }))).toBe(true);
    expect(Result.isFailure(decodeReason({ ...historicalSku, codeKind: 'gtin' }))).toBe(true);
  });

  it('never attributes a SKU to packaging alone', () => {
    expect(Result.isFailure(decodeReason({ codeKind: 'sku', kind: 'current_code', target: cartonPackaging }))).toBe(
      true,
    );
    expect(Result.isSuccess(decodeReason(packagingGtin))).toBe(true);
  });

  it('never attributes a GTIN to a selectable Package Option', () => {
    const optionGtin = { codeKind: 'gtin', kind: 'current_code', target: cartonOption } as const;
    const optionGtinIsAReason: typeof optionGtin extends MatchReason ? true : false = false;
    const packagingSkuIsAReason: {
      codeKind: 'sku';
      kind: 'current_code';
      target: typeof cartonPackaging;
    } extends MatchReason
      ? true
      : false = false;
    const variantGtinIsAReason: {
      codeKind: 'gtin';
      kind: 'current_code';
      target: typeof redVariant;
    } extends MatchReason
      ? true
      : false = true;
    expect([optionGtinIsAReason, packagingSkuIsAReason, variantGtinIsAReason]).toEqual([false, false, true]);
    expect(discoveryExactTarget([{ codeKind: 'gtin', kind: 'current_code', target: redVariant }])).toEqual(redVariant);
    expect(Result.isFailure(decodeReason(optionGtin))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: cartonOption, matchReasons: [optionGtin] }))).toBe(true);
    expect(Result.isSuccess(decodeReason({ codeKind: 'gtin', kind: 'current_code', target: redVariant }))).toBe(true);
  });

  it('names a matched Variant only on a Variant-level field and never a Product as a code target', () => {
    expect(Result.isFailure(decodeReason({ ...titleMatch, variantRef: redVariantRef }))).toBe(true);
    expect(
      Result.isSuccess(
        decodeReason({ field: 'ATTRIBUTE', kind: 'text', mechanism: 'direct', variantRef: redVariantRef }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeReason({ codeKind: 'sku', kind: 'current_code', target: { kind: 'product', productRef } }),
      ),
    ).toBe(true);
  });

  it('requires an attributed Variant or an explicit undisclosed member axis match', () => {
    const unattributedIsAReason: typeof axisMatch extends MatchReason ? true : false = false;
    expect(unattributedIsAReason).toBe(false);
    expect(Result.isFailure(decodeReason(axisMatch))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...hit, matchReasons: [currentSku(redVariant), axisMatch] }))).toBe(true);
    expect(
      Result.isFailure(
        decodeHit({ ...hit, exactTarget: redVariant, matchReasons: [currentSku(redVariant), axisMatch] }),
      ),
    ).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(MatchReasonSchema)(axisMatch))).toBe(true);
    expect(Schema.decodeUnknownSync(MatchReasonSchema)(axisMatchOf(blueVariantRef))).toEqual(
      axisMatchOf(blueVariantRef),
    );
  });

  it('keeps a Variant that satisfies a filter apart from a filter the Product satisfies', () => {
    expect(Schema.decodeUnknownSync(MatchReasonSchema)(attributeFilterOf(blueVariantRef))).toEqual(
      attributeFilterOf(blueVariantRef),
    );
    expect(Schema.decodeUnknownSync(MatchReasonSchema, strict)(attributeFilterOfProduct)).toEqual(
      attributeFilterOfProduct,
    );
    expect(Result.isFailure(decodeReason({ ...categoryMembership, variantRef: redVariantRef }))).toBe(true);
    expect(Result.isFailure(decodeReason({ filter: 'brand', kind: 'applied_filter', variantRef: redVariantRef }))).toBe(
      true,
    );
    const matchReasons = [
      attributeFilterOfProduct,
      attributeFilterOf(redVariantRef),
      attributeFilterOf(blueVariantRef),
    ];
    expect(Result.isSuccess(decodeHit({ ...hit, matchReasons }))).toBe(true);
    expect(
      Result.isFailure(
        decodeHit({ ...hit, matchReasons: [attributeFilterOf(redVariantRef), attributeFilterOf(redVariantRef)] }),
      ),
    ).toBe(true);
  });

  it('rejects a matched target of another Tenant', () => {
    const foreign = { kind: 'variant', variantRef: { ...redVariantRef, tenantId: anotherTenant } };
    expect(
      Result.isFailure(
        decodeHit({ ...hit, matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: foreign }] }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeHit({ ...hit, matchReasons: [{ codeKind: 'sku', kind: 'historical_code', originalTarget: foreign }] }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeHit({ ...hit, matchReasons: [axisMatchOf({ ...redVariantRef, tenantId: anotherTenant })] }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeHit({ ...hit, matchReasons: [attributeFilterOf({ ...blueVariantRef, tenantId: anotherTenant })] }),
      ),
    ).toBe(true);
    expect(Result.isSuccess(decodeHit({ ...hit, matchReasons: [historicalSku, axisMatchOf(redVariantRef)] }))).toBe(
      true,
    );
  });

  it('rejects a Package Option whose packaging and Variant belong to different Tenants', () => {
    const mixed = { ...cartonOption, packageDefinitionRef: { ...cartonRef, tenantId: anotherTenant } };
    expect(Result.isFailure(Schema.decodeUnknownResult(CommerceSearchCatalogTargetSchema, strict)(mixed))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(ExactTargetSchema, strict)(mixed))).toBe(true);
    expect(Result.isFailure(decodeReason({ codeKind: 'sku', kind: 'current_code', target: mixed }))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(ExactTargetSchema, strict)(cartonOption))).toBe(true);
  });
});

describe('exact target', () => {
  it('gives the one Current Variant or selectable Package Option that every code match names', () => {
    expect(discoveryExactTarget([titleMatch, currentSku(redVariant)])).toEqual(redVariant);
    expect(discoveryExactTarget([currentSku(cartonOption)])).toEqual(cartonOption);
    expect(
      Result.isSuccess(decodeHit({ ...hit, exactTarget: cartonOption, matchReasons: [currentSku(cartonOption)] })),
    ).toBe(true);
  });

  it('decodes a Product as a Catalog target but never as an exact target', () => {
    const productTarget = { kind: 'product', productRef } as const;
    const decoded = Schema.decodeUnknownSync(CommerceSearchCatalogTargetSchema, strict)(productTarget);
    expect(decoded).toEqual(productTarget);
    expect(commerceSearchCatalogTargetKey(decoded)).not.toBe(commerceSearchCatalogTargetKey(redVariant));
    expect(Result.isFailure(Schema.decodeUnknownResult(ExactTargetSchema, strict)(productTarget))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: productTarget }))).toBe(true);
  });

  it('gives no exact target when a text match names another Variant than the code', () => {
    const matchReasons = [currentSku(redVariant), axisMatchOf(blueVariantRef)];
    expect(discoveryExactTarget(matchReasons)).toBeUndefined();
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons }))).toBe(true);
    expect(discoveryExactTarget([currentSku(redVariant), axisMatchOf(redVariantRef)])).toEqual(redVariant);
    expect(discoveryExactTarget([currentSku(cartonOption), axisMatchOf(redVariantRef)])).toEqual(cartonOption);
  });

  it('gives no exact target when only another Variant satisfies an applied filter', () => {
    const matchReasons = [currentSku(redVariant), attributeFilterOf(blueVariantRef)];
    expect(discoveryExactTarget(matchReasons)).toBeUndefined();
    expect(Result.isSuccess(decodeHit({ ...hit, matchReasons }))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons }))).toBe(true);
    expect(
      discoveryExactTarget([
        currentSku(redVariant),
        attributeFilterOf(redVariantRef),
        attributeFilterOf(blueVariantRef),
      ]),
    ).toBeUndefined();
    expect(discoveryExactTarget([currentSku(cartonOption), attributeFilterOf(blueVariantRef)])).toBeUndefined();
  });

  it('keeps the exact target when the filter is satisfied by the same Variant or by the Product itself', () => {
    const sameVariant = [currentSku(redVariant), attributeFilterOf(redVariantRef)];
    expect(discoveryExactTarget(sameVariant)).toEqual(redVariant);
    expect(Result.isSuccess(decodeHit({ ...hit, exactTarget: redVariant, matchReasons: sameVariant }))).toBe(true);
    const productLevel = [currentSku(redVariant), attributeFilterOfProduct, categoryMembership];
    expect(discoveryExactTarget(productLevel)).toEqual(redVariant);
    expect(Result.isSuccess(decodeHit({ ...hit, exactTarget: redVariant, matchReasons: productLevel }))).toBe(true);
  });

  it('gives no exact target for a package-level GTIN', () => {
    expect(discoveryExactTarget([packagingGtin])).toBeUndefined();
    expect(Result.isSuccess(decodeHit({ ...hit, matchReasons: [packagingGtin] }))).toBe(true);
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: cartonOption, matchReasons: [packagingGtin] }))).toBe(
      true,
    );
    expect(Result.isFailure(Schema.decodeUnknownResult(ExactTargetSchema, strict)(cartonPackaging))).toBe(true);
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(CommerceSearchCatalogTargetSchema, strict)(cartonPackaging)),
    ).toBe(true);
  });

  it('gives no exact target when the code matches name different targets', () => {
    const matchReasons = [currentSku(redVariant), currentSku(blueVariant)];
    expect(discoveryExactTarget(matchReasons)).toBeUndefined();
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons }))).toBe(true);
    expect(discoveryExactTarget([currentSku(redVariant), currentSku(cartonOption)])).toBeUndefined();
  });

  it('gives no exact target for a historical target or a text match', () => {
    expect(discoveryExactTarget([historicalSku])).toBeUndefined();
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant, matchReasons: [historicalSku] }))).toBe(true);
    expect(discoveryExactTarget([titleMatch, axisMatchOf(redVariantRef)])).toBeUndefined();
    expect(Result.isFailure(decodeHit({ ...hit, exactTarget: redVariant }))).toBe(true);
    expect(discoveryExactTarget([currentSku(blueVariant), historicalSku])).toBeUndefined();
  });

  it('rejects an exact target that differs from the matched target', () => {
    expect(
      Result.isFailure(decodeHit({ ...hit, exactTarget: blueVariant, matchReasons: [currentSku(redVariant)] })),
    ).toBe(true);
    expect(commerceSearchCatalogTargetKey(redVariant)).not.toBe(commerceSearchCatalogTargetKey(cartonOption));
  });
});

const bucket = (amount: string, count: number) => ({
  count,
  value: { amount, kind: 'measurement', unitRef: millimetreRef },
});

const special = (state: string) => ({ count: 2, value: { kind: 'special', state } });
const text = (value: string) => ({ count: 5, value: { kind: 'text', text: value } });
const valuesGroup = (
  key: (typeof FacetGroupSchema.Encoded)['key'],
  ...values: readonly (ReturnType<typeof special> | ReturnType<typeof text>)[]
) => ({ key, kind: 'values', values });

describe('facet groups', () => {
  const width = { definitionRef: widthRef, kind: 'attribute' } as const;
  const decodeGroup = Schema.decodeUnknownResult(FacetGroupSchema, strict);

  it('rejects uppercase UUID aliases in both generated and discovery-local facet refs', () => {
    const category = {
      count: 1,
      value: { categoryRef: { ...categoryRef, resourceId: categoryRef.resourceId.toUpperCase() }, kind: 'category' },
    };
    const brand = { count: 1, value: { brandRef: { ...brandRef, tenantId: tenantId.toUpperCase() }, kind: 'brand' } };
    expect(Result.isFailure(decodeGroup({ key: { kind: 'category' }, kind: 'values', values: [category] }))).toBe(true);
    expect(Result.isFailure(decodeGroup({ key: { kind: 'brand' }, kind: 'values', values: [brand] }))).toBe(true);
  });

  it('accepts counted values of the kind of their facet, each once', () => {
    const brand = { count: 3, value: { brandRef, kind: 'brand' } };
    expect(Result.isSuccess(decodeGroup({ key: { kind: 'brand' }, kind: 'values', values: [brand] }))).toBe(true);
    expect(Result.isFailure(decodeGroup({ key: { kind: 'brand' }, kind: 'values', values: [brand, brand] }))).toBe(
      true,
    );
    expect(
      Result.isFailure(
        decodeGroup({
          key: { kind: 'category' },
          kind: 'values',
          values: [brand],
        }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeGroup({ key: width, kind: 'values', values: [{ count: -1, value: { kind: 'text', text: 'ocel' } }] }),
      ),
    ).toBe(true);
  });

  it('keeps an explicit special state apart from text of the same spelling and from absence', () => {
    const values = [special('NOT_APPLICABLE'), text('NOT_APPLICABLE'), special('NONE'), special('UNKNOWN')];
    const decoded = Schema.decodeUnknownSync(FacetGroupSchema, strict)(valuesGroup(width, ...values));
    expect(decoded).toEqual(valuesGroup(width, ...values));
    expect(
      Result.isFailure(decodeGroup(valuesGroup(width, special('NOT_APPLICABLE'), special('NOT_APPLICABLE')))),
    ).toBe(true);
    expect(Result.isFailure(decodeGroup(valuesGroup(width, special('MISSING'))))).toBe(true);
    expect(Result.isFailure(decodeGroup(valuesGroup({ kind: 'brand' }, special('NONE'))))).toBe(true);
    expect(Result.isFailure(decodeGroup(valuesGroup({ kind: 'category' }, special('UNKNOWN'))))).toBe(true);
    expect(Result.isSuccess(decodeGroup(valuesGroup(width)))).toBe(true);
  });

  it('keeps a range exact and bound to one unit', () => {
    const range = { key: width, kind: 'range', max: '10.50', min: '9.5', unitRef: millimetreRef };
    expect(Result.isSuccess(decodeGroup(range))).toBe(true);
    expect(Result.isFailure(decodeGroup({ ...range, max: '9.49' }))).toBe(true);
    expect(Result.isFailure(decodeGroup({ ...range, max: 10.5 }))).toBe(true);
    expect(Result.isFailure(decodeGroup({ ...range, key: { kind: 'brand' } }))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(FacetGroupsSchema, strict)([range, range]))).toBe(true);
  });

  it('counts one measured value once, however its exact decimal is spelled', () => {
    const group = (...values: readonly ReturnType<typeof bucket>[]) => ({ key: width, kind: 'values', values });
    expect(Result.isFailure(decodeGroup(group(bucket('10.5', 3), bucket('10.50', 4))))).toBe(true);
    expect(Result.isFailure(decodeGroup(group(bucket('0.1', 1), bucket('0.10', 1))))).toBe(true);
    expect(Result.isFailure(decodeGroup(group(bucket('-0', 1), bucket('0', 2))))).toBe(true);
    expect(Result.isFailure(decodeGroup(group(bucket('-0.0', 1), bucket('0', 2))))).toBe(true);
    expect(Result.isSuccess(decodeGroup(group(bucket('10.5', 3), bucket('10.05', 4), bucket('-10.5', 1))))).toBe(true);
    expect(Result.isSuccess(decodeGroup(group(bucket('0.30000000000000000001', 1), bucket('0.3', 1))))).toBe(true);
  });

  it('rejects a facet group whose owner references belong to different Tenants', () => {
    const foreignUnit = { ...millimetreRef, tenantId: anotherTenant };
    const controlledRef = catalog(
      'commerce.catalog.controlled-attribute-value',
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    );
    const controlled = (valueRef: typeof controlledRef) => ({
      key: width,
      kind: 'values',
      values: [{ count: 2, value: { kind: 'controlled', valueRef } }],
    });
    const measured = (unitRef: typeof millimetreRef) => ({
      key: width,
      kind: 'values',
      values: [{ count: 2, value: { amount: '10.5', kind: 'measurement', unitRef } }],
    });
    const range = { key: width, kind: 'range', max: '10.5', min: '9.5', unitRef: millimetreRef };
    expect(Result.isSuccess(decodeGroup(controlled(controlledRef)))).toBe(true);
    expect(Result.isFailure(decodeGroup(controlled({ ...controlledRef, tenantId: anotherTenant })))).toBe(true);
    expect(Result.isSuccess(decodeGroup(measured(millimetreRef)))).toBe(true);
    expect(Result.isFailure(decodeGroup(measured(foreignUnit)))).toBe(true);
    expect(Result.isSuccess(decodeGroup(range))).toBe(true);
    expect(Result.isFailure(decodeGroup({ ...range, unitRef: foreignUnit }))).toBe(true);
    const brands = (...refs: readonly (typeof brandRef)[]) => ({
      key: { kind: 'brand' },
      kind: 'values',
      values: refs.map((ref) => ({ count: 1, value: { brandRef: ref, kind: 'brand' } })),
    });
    expect(Result.isFailure(decodeGroup(brands(brandRef, { ...brandRef, tenantId: anotherTenant })))).toBe(true);
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          FacetGroupsSchema,
          strict,
        )([
          brands(brandRef),
          {
            ...range,
            key: { definitionRef: { ...widthRef, tenantId: anotherTenant }, kind: 'attribute' },
            unitRef: foreignUnit,
          },
        ]),
      ),
    ).toBe(true);
  });

  it('compares decimals without rounding', () => {
    expect(compareFacetDecimals('0.1', '0.10')).toBe(0);
    expect(compareFacetDecimals('-0', '0')).toBe(0);
    expect(compareFacetDecimals('9.5', '10')).toBe(-1);
    expect(compareFacetDecimals('-2', '-10')).toBe(1);
    expect(compareFacetDecimals('0.30000000000000000001', '0.3')).toBe(1);
  });
});
