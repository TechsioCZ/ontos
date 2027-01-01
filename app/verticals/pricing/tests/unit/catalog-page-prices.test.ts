import { TrustedClock, TrustedPrincipalContextSchema, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import type { AccessPrincipalKind, GateInput } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { ExactPriceLookupRequest } from '@app/pricing-contracts/domain/exact-price-lookup';
import type { ExactPriceResolution } from '@app/pricing-contracts/domain/exact-price-resolution';
import type {
  PriceGroupAssignmentProfile,
  PriceGroupAssignmentResolutionResponse,
} from '@app/pricing-contracts/domain/price-group-interpretation';
import { NodeCrypto } from '@effect/platform-node';
import type { StablePriceGroupRef } from '@app/price-group-catalog-contracts/price-group';
import { DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  at,
  cell,
  makeAuthority,
  makeCheck,
  person,
  tenant,
} from '../../../../packages/core-runtime/tests/unit/access-decision-support.ts';
import {
  CATALOG_PAGE_PRICES_USE_HEADER,
  CatalogPageCurrencySupportNotCurrentSchema,
  CatalogPagePriceFoundSchema,
  CatalogPagePricesRequestSchema,
} from '@app/pricing-contracts/catalog-page-prices';
import { makeCommerceResolutionPort } from '../../src/integrations/commerce-price-group-resolution.ts';
import type { CatalogPagePrice, CatalogPagePriceItem } from '@app/pricing-contracts/catalog-page-prices';
import {
  catalogPagePricesRead,
  loadCatalogPagePrices,
  prepareCatalogPagePrices,
  readStaffGroupCatalogPagePrices,
} from '../../src/api/catalog-page-prices.read.ts';
import { catalogPageReadsForScope } from '../../src/persistence/catalog-page-reads.ts';
import { PricePersistenceUnavailable } from '../../src/services/price-persistence.service.ts';
import {
  customerCatalogPageVariants,
  guestCatalogPageVariants,
  readCatalogPagePrices,
} from '../../src/services/catalog-page-prices.service.ts';
import type {
  CatalogPagePricesOwnerReads,
  CatalogPageVariant,
  EndedPricesRead,
} from '../../src/services/catalog-page-prices.service.ts';
import { makeExactPriceResolutionService } from '../../src/services/exact-price-resolution.service.ts';
import type { ExactPriceResolutionDependencies } from '../../src/services/exact-price-resolution.service.ts';
import type { CommercePriceGroupResolutionPort } from '../../src/services/price-group-interpretation.service.ts';
import { ReadCurrentQuantityTierSetPersistenceOutcomeSchema } from '../../src/services/quantity-tier-persistence.service.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const effectiveAt = '2026-11-21T09:00:00.000Z';
const observedAt = '2026-11-21T09:00:00.050Z';
const supportRootId = '12121212-1212-4212-8212-121212121212';
const supportRevisionId = '13131313-1313-4313-8313-131313131313';
const verificationRef = 'commerce.pricing.currency-support-proof:catalog-page-prices';
const trusted = { legalEntityId, tenantId, trustedOperationAt: DateTime.makeUnsafe(effectiveAt) } as const;

const catalogRef = <const ResourceType extends string>(resourceId: string, resourceType: ResourceType) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});
const productRef = catalogRef('22222222-2222-4222-8222-222222222222', 'commerce.catalog.product');
const unitRef = catalogRef('44444444-4444-4444-8444-444444444444', 'commerce.catalog.product-unit');
const variantIds = {
  absent: '33333333-3333-4333-8333-333333333332',
  conflict: '33333333-3333-4333-8333-333333333333',
  priced: '33333333-3333-4333-8333-333333333331',
  tiered: '33333333-3333-4333-8333-333333333334',
} as const;
const itemFor = (variantId: string) => ({
  catalogSelection: { productRef, variantRef: catalogRef(variantId, 'commerce.catalog.variant') },
  unitBasis: { quantity: '1', unitRef },
});
const request = Schema.decodeUnknownSync(CatalogPagePricesRequestSchema)({
  channelId: 'B2C',
  currencyCode: 'CZK',
  items: [
    itemFor(variantIds.priced),
    itemFor(variantIds.absent),
    itemFor(variantIds.conflict),
    itemFor(variantIds.tiered),
  ],
  marketId: 'cz',
});

const supportRootRef = {
  moduleId: 'commerce.pricing',
  resourceId: supportRootId,
  resourceType: 'commerce.pricing.currency-support',
  tenantId,
} as const;
const supportRevisionRef = {
  moduleId: 'commerce.pricing',
  resourceId: supportRevisionId,
  resourceType: 'commerce.pricing.currency-support-revision',
  supportRootId,
  tenantId,
} as const;
/** The Current Tenant Currency Support proof the owner issues: revalidated, with its durable receipt. */
const storedSupport = {
  currentnessEvidence: {
    evaluatedAt: effectiveAt,
    evaluationMode: 'CURRENT_WITH_REVALIDATION',
    observedAt,
    revalidatedAt: observedAt,
    scheduleRevision: 7,
    supportRevisionRef,
    supportRootRef,
  },
  effectivePeriod: { effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveTo: null },
  factProofs: [{ factRef: supportRootId, factRevisionRef: supportRevisionId, verificationRef }],
  generation: 7,
  observedAt,
  predicateRef: `commerce.pricing.current-supported-currencies:${tenantId}`,
  pricingRevision: 'pricing-currency-support:7',
  scheduleRevision: 7,
  supportedCurrencies: ['CZK'],
  supportRevisionRef,
  supportRootRef,
  verificationRef,
} as const;

const priceRefFor = (resourceId: string) => ({
  moduleId: 'commerce.pricing' as const,
  resourceId,
  resourceType: 'commerce.pricing.price' as const,
  tenantId,
});
const pricedRef = priceRefFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1');
const groupPricedRef = priceRefFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9');
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const tieredRef = priceRefFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4');
const evidence = { effectiveAt, observedAt, ownerRevision: 'pricing-current-state:41' } as const;
const found = (lookup: ExactPriceLookupRequest, priceRef: typeof pricedRef, amount: string, revisionId: string) => ({
  _tag: 'FOUND' as const,
  evidence,
  priceRef,
  priceRevision: {
    effectiveFrom: '2026-09-01T00:00:00.000Z',
    monetaryAmount: { amount, currencyCode: lookup.exactKey.currencyCode },
    monetaryBoundary: 'PRE_TAX' as const,
    revision: 2,
    revisionId,
  },
  request: lookup,
});
const claimant = (lookup: ExactPriceLookupRequest, resourceId: string, revisionId: string, provenanceRef: string) => ({
  effectivePeriod: { effectiveFrom: '2026-09-01T00:00:00.000Z' as const, effectiveTo: null },
  exactKey: lookup.exactKey,
  priceRef: priceRefFor(resourceId),
  priceRevision: {
    effectiveFrom: '2026-09-01T00:00:00.000Z' as const,
    monetaryAmount: { amount: '900', currencyCode: lookup.exactKey.currencyCode },
    monetaryBoundary: 'PRE_TAX' as const,
    revision: 1,
    revisionId,
  },
  priceScheduleRevisionId: revisionId,
  provenanceRefs: [provenanceRef],
  scheduleRevision: 1,
});

/** One owner Price state per variant, answered exactly as the native exact lookup answers it. */
const lookupExact =
  (lookups: ExactPriceLookupRequest[]): ExactPriceResolutionDependencies['lookupExact'] =>
  (lookup) => {
    lookups.push(lookup);
    const variantId = lookup.exactKey.catalogSelection.variantRef.resourceId;
    const selector = lookup.exactKey.priceGroupSelector;
    if (selector.kind === 'PRICE_GROUP') {
      // The wholesale group prices only the first variant; every other variant has no Price of that group.
      return Effect.succeed(
        variantId === variantIds.priced && selector.priceGroupRef.resourceId === priceGroupRef.resourceId
          ? found(lookup, groupPricedRef, '95.000000000', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9')
          : { _tag: 'ABSENT' as const, evidence, request: lookup },
      );
    }
    if (variantId === variantIds.priced) {
      return Effect.succeed(found(lookup, pricedRef, '120.500000000', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'));
    }
    if (variantId === variantIds.tiered) {
      return Effect.succeed(found(lookup, tieredRef, '100.000000000', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4'));
    }
    if (variantId === variantIds.conflict) {
      return Effect.succeed({
        _tag: 'EXACT_PRICE_CONFLICT_DIAGNOSTIC' as const,
        claimants: [
          claimant(
            lookup,
            'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
            'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
            '10101010-1010-4010-8010-101010101010',
          ),
          claimant(
            lookup,
            'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
            'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
            '20202020-2020-4020-8020-202020202020',
          ),
        ],
        evidence,
        reason: 'COMPETING_CURRENT_EXACT_PRICES' as const,
        request: lookup,
        verification: 'OWNER_VERIFIED_COMPLETE_CURRENT_SET' as const,
      });
    }
    return Effect.succeed({ _tag: 'ABSENT' as const, evidence, request: lookup });
  };

const tierAuthority = {
  generation: 3,
  observedAt,
  ownerRevision: 'pricing-quantity-tier-set:3',
  ownerRootRef: 'pricing-quantity-tier-set-root:tiered',
  predicateRef: 'pricing-quantity-tier-set-predicate:tiered',
  verificationRef: 'commerce.pricing.quantity-tier-set-proof:tiered',
} as const;
const tier = (revisionId: string, thresholdQuantity: string, amount: string) => ({
  definition: {
    identityKey: {
      priceRef: tieredRef,
      quantityBasis: {
        catalogQuantityBasis: {
          targetDivisibilityRevision: 1,
          targetRef: catalogRef(variantIds.tiered, 'commerce.catalog.variant'),
          unitRef,
          unitRuleRevision: 1,
        },
        priceUnitBasis: { quantity: '1', unitRef },
      },
      thresholdQuantity,
    },
    revision: {
      effectiveFrom: '2026-09-01T00:00:00.000Z',
      monetaryBoundary: 'PRE_TAX',
      resultingUnitPrice: { amount, currencyCode: 'CZK' },
      revision: 1,
      revisionId,
    },
  },
  effectivePeriod: { effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveTo: null },
  lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
});
/** The owner-proven Current Tier set of the tiered Price; the owner order is not the threshold order. */
const decodedTieredSet = Schema.decodeUnknownSync(ReadCurrentQuantityTierSetPersistenceOutcomeSchema)({
  authority: tierAuthority,
  outcome: 'QUANTITY_TIER_SET_CURRENT',
  tierSet: {
    authority: tierAuthority,
    completenessEvidence: {
      observedAt,
      ownerRevision: tierAuthority.ownerRevision,
      scope: { kind: 'EXACT_PREDICATE', predicateRef: tierAuthority.predicateRef },
    },
    currentTiers: [
      tier('f0f0f0f0-f0f0-40f0-80f0-f0f0f0f0f050', '50', '80.000000000'),
      tier('f0f0f0f0-f0f0-40f0-80f0-f0f0f0f0f010', '10', '90.000000000'),
    ],
    factProofs: [
      {
        factRef: 'tier-50',
        factRevisionRef: 'f0f0f0f0-f0f0-40f0-80f0-f0f0f0f0f050',
        verificationRef: tierAuthority.verificationRef,
      },
      {
        factRef: 'tier-10',
        factRevisionRef: 'f0f0f0f0-f0f0-40f0-80f0-f0f0f0f0f010',
        verificationRef: tierAuthority.verificationRef,
      },
    ],
    priceRef: tieredRef,
  },
});
if (decodedTieredSet.outcome !== 'QUANTITY_TIER_SET_CURRENT') {
  throw new Error('Expected the owner-proven Current Tier set fixture');
}
const tieredSet = decodedTieredSet;

/** The owner-proven tier set the fixture answers for one Price: the tiered one, or an empty Current set. */
const tierSetFor = (priceRef: typeof pricedRef) =>
  priceRef.resourceId === tieredRef.resourceId
    ? tieredSet
    : { ...tieredSet, tierSet: { ...tieredSet.tierSet, currentTiers: [], factProofs: [], priceRef } };

const harness = (
  options: { readonly support?: 'absent' | 'current'; readonly tiers?: 'current' | 'unavailable' } = {},
) => {
  const lookups: ExactPriceLookupRequest[] = [];
  const exactDependencies: ExactPriceResolutionDependencies = {
    loadCurrencySupport: () =>
      Effect.succeed(
        options.support === 'absent'
          ? { _tag: 'absent' as const, observedAt }
          : { _tag: 'current' as const, current: storedSupport },
      ),
    lookupExact: lookupExact(lookups),
  };
  const owner: CatalogPagePricesOwnerReads = {
    loadCurrencySupport: exactDependencies.loadCurrencySupport,
    readCurrentQuantityTierSet: ({ priceRef }) =>
      Effect.succeed(
        options.tiers === 'unavailable'
          ? {
              outcome: 'QUANTITY_TIER_SET_AUTHORITY_UNAVAILABLE' as const,
              priceRef,
              reason: 'The Tier set authority is unavailable',
              retryable: true as const,
            }
          : tierSetFor(priceRef),
      ),
    resolveExactPrice: makeExactPriceResolutionService(exactDependencies).resolve,
  };
  return {
    exactDependencies,
    lookups,
    owner,
    read: (
      variants: readonly CatalogPageVariant[] = guestCatalogPageVariants(request, trusted),
      readEnded?: EndedPricesRead<never>,
    ) => readCatalogPagePrices(trusted, owner, variants, readEnded),
  };
};

type PageResult = Effect.Success<ReturnType<typeof readCatalogPagePrices>>;

const pricesOf = (result: PageResult) =>
  Match.value(result).pipe(
    Match.tag('CATALOG_PAGE_PRICED', ({ prices }) => prices),
    Match.tag('CURRENCY_SUPPORT_NOT_CURRENT', () => {
      throw new Error('Expected a priced catalogue page');
    }),
    Match.exhaustive,
  );

/** One variant's public answer, with its outcome named `kind` so the page and the one-item resolution compare. */
const answerOf = (price: CatalogPagePrice) =>
  Match.value(price).pipe(
    Match.tag('PRICE_FOUND', ({ channelId, priceGroupSelector, priceRef, priceRevision }) => ({
      channelId,
      kind: 'PRICE_FOUND',
      priceGroupSelector,
      priceRef,
      priceRevision,
    })),
    Match.tag('NO_APPLICABLE_PRICE', ({ retryable }) => ({ kind: 'NO_APPLICABLE_PRICE', retryable })),
    Match.tag('PRICING_CONFLICT', ({ reason, retryable }) => ({ kind: 'PRICING_CONFLICT', reason, retryable })),
    Match.tag('PRICING_CONFIGURATION_ERROR', ({ reason, retryable }) => ({
      kind: 'PRICING_CONFIGURATION_ERROR',
      reason,
      retryable,
    })),
    Match.tag('PRICING_INDETERMINATE', ({ reason, retryable }) => ({
      kind: 'PRICING_INDETERMINATE',
      reason,
      retryable,
    })),
    Match.exhaustive,
  );

/** What the one-item exact resolution itself says about a variant, in the same vocabulary. */
const oneItemAnswerOf = (resolution: ExactPriceResolution) =>
  Match.value(resolution.path).pipe(
    Match.tag('NO_GROUP_GUEST', ({ usedPrice }) => ({
      channelId: usedPrice.request.exactKey.commercialScope.channelId,
      kind: 'PRICE_FOUND',
      priceGroupSelector: usedPrice.request.exactKey.priceGroupSelector,
      priceRef: usedPrice.priceRef,
      priceRevision: usedPrice.priceRevision,
    })),
    Match.tag('NO_APPLICABLE_PRICE', () => ({ kind: 'NO_APPLICABLE_PRICE', retryable: false })),
    Match.tag('CONFLICT', ({ reason }) => ({ kind: 'PRICING_CONFLICT', reason, retryable: false })),
    Match.tag('CONFIGURATION_ERROR', ({ reason }) => ({
      kind: 'PRICING_CONFIGURATION_ERROR',
      reason,
      retryable: false,
    })),
    Match.tag('INDETERMINATE', ({ reason }) => ({ kind: 'PRICING_INDETERMINATE', reason, retryable: true })),
    Match.orElse(() => ({ kind: 'NOT_A_GUEST_PATH' })),
  );

/** The variant at one position of the page; a missing one fails the test rather than being skipped. */
const nth = (prices: readonly CatalogPagePrice[], index: number): CatalogPagePrice => {
  const price = prices[index];
  if (price === undefined) {
    throw new Error(`Expected a priced variant at position ${index}`);
  }
  return price;
};

/** The Quantity Tiers a found variant carries, or why it carries none. */
const tiersOf = (price: CatalogPagePrice) =>
  Match.value(price).pipe(
    Match.tag('PRICE_FOUND', ({ quantityTiers }) =>
      Match.value(quantityTiers).pipe(
        Match.tag('QUANTITY_TIERS_CURRENT', ({ tiers }) => ({ kind: 'CURRENT', tiers })),
        Match.tag('QUANTITY_TIERS_UNAVAILABLE', ({ retryable }) => ({ kind: 'UNAVAILABLE', retryable })),
        Match.exhaustive,
      ),
    ),
    Match.orElse(() => ({ kind: 'NOT_FOUND' })),
  );

const guestInputFor = (
  item: CatalogPagePriceItem,
  currencySupport: Parameters<CatalogPagePricesOwnerReads['resolveExactPrice']>[0]['currencySupport'],
) => ({
  currencySupport,
  resolutionInput: {
    _tag: 'GUEST' as const,
    basis: {
      catalogSelection: item.catalogSelection,
      commercialScope: {
        channelId: request.channelId,
        marketId: request.marketId,
        sellingLegalEntityId: legalEntityId,
      },
      currencyCode: request.currencyCode,
      unitBasis: item.unitBasis,
    },
    effectiveAt,
  },
});

const customer = {
  authorizationSubject: { kind: 'RETAIL' },
  profile: {
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: '66666666-6666-4666-8666-666666666666',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
} as const;
const compatibilityFor = (group: StablePriceGroupRef) => ({
  catalogRevision: 7,
  definitionEffectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
  definitionRevisionId: '77777777-7777-4777-8777-777777777777',
  definitionRevisionNumber: 1,
  meaningFingerprint: 'a'.repeat(64),
  priceGroupRef: group,
  requiredContract: { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
  trustedOperationAt: effectiveAt,
  // The Catalog verifies on its own clock, after the instant its proof binds.
  verifiedAt: observedAt,
});
/** Commerce's answer: the customer's profile holds the wholesale group from November on. */
const assigned = (
  group: StablePriceGroupRef = priceGroupRef,
  profile: PriceGroupAssignmentProfile = customer.profile,
) =>
  ({
    effectiveAt,
    profile,
    resolution: {
      _tag: 'ASSIGNED',
      assignmentRef: {
        moduleId: 'commerce.customer-context',
        resourceId: '88888888-8888-4888-8888-888888888888',
        resourceType: 'commerce.customer-context.customer-price-group-assignment',
        tenantId: group.tenantId,
      },
      assignmentRevision: 1,
      compatibility: compatibilityFor(group),
      effectiveFrom: '2026-11-01T00:00:00.000Z',
      effectiveTo: null,
      priceGroupRef: group,
    },
  }) satisfies PriceGroupAssignmentResolutionResponse;
const unassigned: PriceGroupAssignmentResolutionResponse = {
  effectiveAt,
  profile: customer.profile,
  resolution: { _tag: 'NONE' },
};
type CommerceQuestion = Parameters<CommercePriceGroupResolutionPort['resolve']>[0];
/** The customer's variants as the read prepares them, with Commerce’s live Catalog evidence. */
const customerVariants = (response: PriceGroupAssignmentResolutionResponse, questions: CommerceQuestion[] = []) =>
  customerCatalogPageVariants(request, customer, trusted, {
    resolve: (question) => {
      questions.push(question);
      return Effect.succeed(response);
    },
  });

describe('catalogue page Prices', () => {
  it('accepts one to five hundred variants of one Tenant and nothing beyond', () => {
    const decode = Schema.decodeUnknownOption(CatalogPagePricesRequestSchema);
    const encoded = { ...request, items: [itemFor(variantIds.priced)] };
    expect(Option.isSome(decode(encoded))).toBe(true);
    expect(Option.isNone(decode({ ...encoded, items: [] }))).toBe(true);
    expect(
      Option.isNone(decode({ ...encoded, items: Array.from({ length: 501 }, () => itemFor(variantIds.priced)) })),
    ).toBe(true);
    expect(
      Option.isSome(decode({ ...encoded, items: Array.from({ length: 500 }, () => itemFor(variantIds.priced)) })),
    ).toBe(true);
    const foreignUnit = {
      ...itemFor(variantIds.priced),
      unitBasis: { quantity: '1', unitRef: { ...unitRef, tenantId: legalEntityId } },
    };
    expect(Option.isNone(decode({ ...encoded, items: [foreignUnit] }))).toBe(true);
    expect(Option.isNone(decode({ ...encoded, channelId: 'RETAIL' }))).toBe(true);
    expect(Option.isNone(decode({ ...encoded, marketId: '*' }))).toBe(true);
  });

  it.effect('answers every variant of one call in request order with its own exact outcome', () =>
    Effect.gen(function* pricesThePage() {
      const { lookups, read } = harness();
      const prices = pricesOf(yield* read());
      expect(prices.map(({ catalogSelection, unitBasis }) => ({ catalogSelection, unitBasis }))).toEqual(request.items);
      expect(prices.map(answerOf)).toEqual([
        {
          channelId: 'B2C',
          kind: 'PRICE_FOUND',
          priceGroupSelector: { kind: 'NO_GROUP' },
          priceRef: pricedRef,
          priceRevision: {
            effectiveFrom: '2026-09-01T00:00:00.000Z',
            monetaryAmount: { amount: '120.500000000', currencyCode: 'CZK' },
            monetaryBoundary: 'PRE_TAX',
            revision: 2,
            revisionId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          },
        },
        { kind: 'NO_APPLICABLE_PRICE', retryable: false },
        { kind: 'PRICING_CONFLICT', reason: 'COMPETING_CURRENT_EXACT_PRICES', retryable: false },
        {
          channelId: 'B2C',
          kind: 'PRICE_FOUND',
          priceGroupSelector: { kind: 'NO_GROUP' },
          priceRef: tieredRef,
          priceRevision: {
            effectiveFrom: '2026-09-01T00:00:00.000Z',
            monetaryAmount: { amount: '100.000000000', currencyCode: 'CZK' },
            monetaryBoundary: 'PRE_TAX',
            revision: 2,
            revisionId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
          },
        },
      ]);
      expect(tiersOf(nth(prices, 0))).toEqual({ kind: 'CURRENT', tiers: [] });
      // An anonymous visitor is the owner's Guest: only the exact no-group key of the trusted company is read.
      expect(lookups).toHaveLength(4);
      for (const lookup of lookups) {
        expect(lookup.effectiveAt).toBe(effectiveAt);
        expect(lookup.exactKey.priceGroupSelector).toEqual({ kind: 'NO_GROUP' });
        expect(lookup.exactKey.commercialScope).toEqual({
          channelId: 'B2C',
          marketId: 'cz',
          sellingLegalEntityId: legalEntityId,
        });
        expect(lookup.exactKey.currencyCode).toBe('CZK');
      }
    }),
  );

  it('asks for base states of each variant in one unit basis only: they name no other key', () => {
    const accepts = Schema.is(CatalogPagePricesRequestSchema);
    const [item] = request.items;
    assert.isOk(item);
    const inTens = { ...item, unitBasis: { ...item.unitBasis, quantity: '10' } };
    expect(accepts({ ...request, items: [item, inTens] })).toBe(true);
    expect(accepts({ ...request, baseStates: true, items: [item, inTens] })).toBe(false);
    expect(accepts({ ...request, baseStates: true })).toBe(true);
  });

  it.effect('tells a copy which absent Prices had ended, asking only about those proven absent', () =>
    Effect.gen(function* baseStates() {
      const asked: string[][] = [];
      const endedPrice = { priceId: pricedRef.resourceId, revision: 3 };
      const page = yield* harness().read(guestCatalogPageVariants(request, trusted), (absent) =>
        Effect.sync(() => {
          asked.push(absent.map(({ exactKey }) => exactKey.catalogSelection.variantRef.resourceId));
          return new Map([[variantIds.absent, endedPrice]]);
        }),
      );
      assert.isOk('baseStates' in page);
      expect(asked).toEqual([[variantIds.absent]]);
      // The conflicting Price is no proof of either, so nothing is said of it.
      expect(page.baseStates).toEqual([
        { variantId: variantIds.priced },
        { ended: endedPrice, variantId: variantIds.absent },
        { variantId: variantIds.tiered },
      ]);
      expect(yield* harness().read()).not.toHaveProperty('baseStates');
    }),
  );

  it.effect('lists the Current Quantity Tiers of the used Price, lowest threshold first', () =>
    Effect.gen(function* listsTiers() {
      const prices = pricesOf(yield* harness().read());
      expect(tiersOf(nth(prices, 3))).toEqual({
        kind: 'CURRENT',
        tiers: [
          {
            monetaryBoundary: 'PRE_TAX',
            thresholdQuantity: '10',
            unitPrice: { amount: '90.000000000', currencyCode: 'CZK' },
          },
          {
            monetaryBoundary: 'PRE_TAX',
            thresholdQuantity: '50',
            unitPrice: { amount: '80.000000000', currencyCode: 'CZK' },
          },
        ],
      });
      const unavailable = pricesOf(yield* harness({ tiers: 'unavailable' }).read());
      expect(answerOf(nth(unavailable, 3))).toMatchObject({ kind: 'PRICE_FOUND', priceRef: tieredRef });
      expect(tiersOf(nth(unavailable, 3))).toEqual({ kind: 'UNAVAILABLE', retryable: true });
    }),
  );

  it.effect('prices nothing when Tenant Currency Support has no Current proof at the instant', () =>
    Effect.gen(function* noCurrentSupport() {
      const { lookups, read } = harness({ support: 'absent' });
      const answer = Match.value(yield* read()).pipe(
        Match.tag('CURRENCY_SUPPORT_NOT_CURRENT', ({ currencySupport, effectiveAt: evaluatedAt }) => ({
          evaluatedAt,
          outcome: currencySupport.outcome,
        })),
        Match.tag('CATALOG_PAGE_PRICED', () => ({ evaluatedAt: effectiveAt, outcome: 'PRICED' })),
        Match.exhaustive,
      );
      expect(answer).toEqual({ evaluatedAt: effectiveAt, outcome: 'SUPPORTED_CURRENCIES_UNAVAILABLE' });
      expect(lookups).toHaveLength(0);
    }),
  );

  it.effect('gives each variant exactly the answer the one-item exact resolution gives for the same inputs', () =>
    Effect.gen(function* equivalence() {
      const { exactDependencies, read } = harness();
      const prices = pricesOf(yield* read());
      const oneItem = makeExactPriceResolutionService(exactDependencies);
      const currencySupport = {
        completenessEvidence: {
          observedAt,
          ownerRevision: supportRevisionId,
          scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: storedSupport.predicateRef },
        },
        currentnessEvidence: storedSupport.currentnessEvidence,
        effectiveAt,
        effectivePeriod: storedSupport.effectivePeriod,
        factProofs: storedSupport.factProofs,
        generation: storedSupport.generation,
        observedAt,
        outcome: 'SUPPORTED_CURRENCIES_CURRENT' as const,
        pricingRevision: storedSupport.pricingRevision,
        scheduleRevision: storedSupport.scheduleRevision,
        supportedCurrencies: storedSupport.supportedCurrencies,
        supportRevisionRef,
        supportRootRef,
        tenantId,
        verificationRef,
      };
      const direct = yield* Effect.forEach(
        request.items,
        (item) => oneItem.resolve(guestInputFor(item, currencySupport), trusted),
        { concurrency: 1 },
      );
      expect(prices.map(answerOf)).toEqual(direct.map(oneItemAnswerOf));
      expect(direct.map(oneItemAnswerOf).map(({ kind }) => kind)).toEqual([
        'PRICE_FOUND',
        'NO_APPLICABLE_PRICE',
        'PRICING_CONFLICT',
        'PRICE_FOUND',
      ]);
    }),
  );
});

describe('signed-in customer catalogue page Prices', () => {
  it.effect('prices a customer Commerce assigns no group exactly as a guest, asking Commerce for that profile', () =>
    Effect.gen(function* withoutAssignment() {
      const guest = pricesOf(yield* harness().read());
      const questions: CommerceQuestion[] = [];
      const signedIn = harness();
      const prices = pricesOf(yield* signedIn.read(yield* customerVariants(unassigned, questions)));
      expect(prices.map(answerOf)).toEqual(guest.map(answerOf));
      expect(signedIn.lookups.map(({ exactKey }) => exactKey.priceGroupSelector.kind)).toEqual([
        'NO_GROUP',
        'NO_GROUP',
        'NO_GROUP',
        'NO_GROUP',
      ]);
      expect(questions).toHaveLength(1);
      for (const question of questions) {
        expect(question).toEqual({
          request: { authorizationSubject: { kind: 'RETAIL' }, effectiveAt, profile: customer.profile },
          sellingLegalEntityId: legalEntityId,
        });
      }
    }),
  );

  it.effect('blocks a page when Commerce returns Catalog evidence outside its effective period', () =>
    Effect.gen(function* expiredCatalog() {
      const response = assigned();
      const { resolution } = response;
      const variants = yield* customerVariants({
        ...response,
        resolution: {
          ...resolution,
          compatibility: {
            ...resolution.compatibility,
            definitionEffectivePeriod: {
              ...resolution.compatibility.definitionEffectivePeriod,
              effectiveTo: effectiveAt,
            },
          },
        },
      });
      const owner = harness();
      const prices = pricesOf(yield* owner.read(variants));
      expect(prices.map(answerOf)).toEqual(
        request.items.map(() => ({
          kind: 'PRICING_INDETERMINATE',
          reason: 'OWNER_STATE_UNVERIFIABLE',
          retryable: true,
        })),
      );
      expect(owner.lookups).toHaveLength(0);
    }),
  );

  it.effect(
    'prices an assigned customer with the group Price, and with the no-group Price where the group has none',
    () =>
      Effect.gen(function* withAssignment() {
        const signedIn = harness();
        const questions: CommerceQuestion[] = [];
        const prices = pricesOf(yield* signedIn.read(yield* customerVariants(assigned(), questions)));
        expect(questions).toHaveLength(1);
        expect(prices.map(answerOf)).toEqual([
          {
            channelId: 'B2C',
            kind: 'PRICE_FOUND',
            priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef },
            priceRef: groupPricedRef,
            priceRevision: {
              effectiveFrom: '2026-09-01T00:00:00.000Z',
              monetaryAmount: { amount: '95.000000000', currencyCode: 'CZK' },
              monetaryBoundary: 'PRE_TAX',
              revision: 2,
              revisionId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9',
            },
          },
          { kind: 'NO_APPLICABLE_PRICE', retryable: false },
          { kind: 'PRICING_CONFLICT', reason: 'COMPETING_CURRENT_EXACT_PRICES', retryable: false },
          {
            channelId: 'B2C',
            kind: 'PRICE_FOUND',
            priceGroupSelector: { kind: 'NO_GROUP' },
            priceRef: tieredRef,
            priceRevision: {
              effectiveFrom: '2026-09-01T00:00:00.000Z',
              monetaryAmount: { amount: '100.000000000', currencyCode: 'CZK' },
              monetaryBoundary: 'PRE_TAX',
              revision: 2,
              revisionId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
            },
          },
        ]);
        // The group key is read first for every variant; the no-group key only once the group key is proven absent.
        expect(
          signedIn.lookups.map(({ exactKey }) => [
            exactKey.catalogSelection.variantRef.resourceId,
            exactKey.priceGroupSelector.kind,
          ]),
        ).toEqual([
          [variantIds.priced, 'PRICE_GROUP'],
          [variantIds.absent, 'PRICE_GROUP'],
          [variantIds.absent, 'NO_GROUP'],
          [variantIds.conflict, 'PRICE_GROUP'],
          [variantIds.conflict, 'NO_GROUP'],
          [variantIds.tiered, 'PRICE_GROUP'],
          [variantIds.tiered, 'NO_GROUP'],
        ]);
      }),
  );

  it.effect("never prices with another Tenant's group or with Commerce's answer for another profile", () =>
    Effect.gen(function* noLeak() {
      const blocked = { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNVERIFIABLE', retryable: true };
      const otherTenant = '99999999-9999-4999-8999-999999999999';
      const foreignGroup = harness();
      const foreign = pricesOf(
        yield* foreignGroup.read(yield* customerVariants(assigned({ ...priceGroupRef, tenantId: otherTenant }))),
      );
      expect(foreign.map(answerOf)).toEqual(request.items.map(() => blocked));
      expect(foreignGroup.lookups).toHaveLength(0);
      const otherProfile = harness();
      const answered = pricesOf(
        yield* otherProfile.read(
          yield* customerVariants(
            assigned(priceGroupRef, { ...customer.profile, resourceId: '67676767-6767-4767-8767-676767676767' }),
          ),
        ),
      );
      expect(answered.map(answerOf)).toEqual(request.items.map(() => blocked));
      expect(otherProfile.lookups).toHaveLength(0);
    }),
  );
});

describe('staff catalogue page group Price classification', () => {
  type Owner = Parameters<typeof readStaffGroupCatalogPagePrices>[3];
  type NativeLookupResult = Effect.Success<ReturnType<Owner['lookupExact']>>;
  const staffRequest = { ...request, priceGroupRef };

  it.effect('requires Current Tenant Currency Support before any group lookup', () =>
    Effect.gen(function* requireCurrentSupport() {
      const supports: readonly Effect.Success<ReturnType<Owner['loadCurrencySupport']>>[] = [
        { _tag: 'absent', observedAt },
        { _tag: 'gap', observedAt },
        { _tag: 'conflict', observedAt },
        {
          _tag: 'current',
          current: {
            ...storedSupport,
            currentnessEvidence: { ...storedSupport.currentnessEvidence, evaluationMode: 'HISTORICAL_AS_OF' },
          },
        },
      ];
      for (const support of supports) {
        const result = yield* readStaffGroupCatalogPagePrices(staffRequest, priceGroupRef, trusted, {
          loadCurrencySupport: () => Effect.succeed(support),
          lookupExact: () => Effect.die('Non-Current Currency Support must block every exact lookup'),
        });
        expect(Schema.is(CatalogPageCurrencySupportNotCurrentSchema)(result)).toBe(true);
      }
    }),
  );

  it.effect('reports unsupported currency as configuration error without looking up or falling back', () =>
    Effect.gen(function* unsupportedCurrency() {
      const result = yield* readStaffGroupCatalogPagePrices(
        { ...staffRequest, currencyCode: 'EUR' },
        priceGroupRef,
        trusted,
        {
          loadCurrencySupport: () => Effect.succeed({ _tag: 'current', current: storedSupport }),
          lookupExact: () => Effect.die('Unsupported currency must not be read as a missing group Price'),
        },
      );
      expect(pricesOf(result).map(answerOf)).toEqual(
        request.items.map(() => ({
          kind: 'PRICING_CONFIGURATION_ERROR',
          reason: 'UNSUPPORTED_CURRENCY',
          retryable: false,
        })),
      );
    }),
  );

  it.effect(
    'preserves terminal native outcomes and rejects corrupt or misbound group records without base fallback',
    () =>
      Effect.gen(function* preserveNativeTerminals() {
        const fixtures: readonly {
          readonly expected: { readonly kind: string; readonly reason?: string; readonly retryable: boolean };
          readonly lookup: Owner['lookupExact'];
        }[] = [
          {
            expected: { kind: 'NO_APPLICABLE_PRICE', retryable: false },
            lookup: (lookup) => Effect.succeed<NativeLookupResult>({ _tag: 'ABSENT', evidence, request: lookup }),
          },
          {
            expected: { kind: 'PRICING_CONFLICT', reason: 'COMPETING_CURRENT_EXACT_PRICES', retryable: false },
            lookup: (lookup) =>
              Effect.succeed<NativeLookupResult>({
                _tag: 'EXACT_PRICE_CONFLICT_DIAGNOSTIC',
                claimants: [
                  claimant(
                    lookup,
                    'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
                    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
                    '10101010-1010-4010-8010-101010101010',
                  ),
                  claimant(
                    lookup,
                    'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
                    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
                    '20202020-2020-4020-8020-202020202020',
                  ),
                ],
                evidence,
                reason: 'COMPETING_CURRENT_EXACT_PRICES',
                request: lookup,
                verification: 'OWNER_VERIFIED_COMPLETE_CURRENT_SET',
              }),
          },
          {
            expected: { kind: 'PRICING_CONFLICT', reason: 'COMPETING_CURRENT_EXACT_PRICES', retryable: false },
            lookup: (lookup) =>
              Effect.succeed<NativeLookupResult>({
                _tag: 'CONFLICT',
                currentTruthRefs: [
                  { priceRef: pricedRef, revisionId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1' },
                  { priceRef: groupPricedRef, revisionId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9' },
                ],
                evidence,
                reason: 'COMPETING_CURRENT_EXACT_PRICES',
                request: lookup,
              }),
          },
          {
            expected: { kind: 'PRICING_CONFIGURATION_ERROR', reason: 'INVALID_CANONICAL_PRICE', retryable: false },
            lookup: (lookup) =>
              Effect.succeed<NativeLookupResult>({
                _tag: 'INVALID',
                reason: 'INVALID_CANONICAL_PRICE',
                request: lookup,
              }),
          },
          {
            expected: { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNAVAILABLE', retryable: true },
            lookup: (lookup) =>
              Effect.succeed<NativeLookupResult>({
                _tag: 'UNAVAILABLE',
                reason: 'OWNER_STATE_UNAVAILABLE',
                request: lookup,
              }),
          },
          {
            expected: { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNVERIFIABLE', retryable: true },
            lookup: (lookup) =>
              Effect.succeed<NativeLookupResult>({
                _tag: 'UNVERIFIABLE',
                reason: 'CURRENTNESS_UNVERIFIABLE',
                request: lookup,
              }),
          },
          {
            expected: { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNVERIFIABLE', retryable: true },
            // This statically valid native shape contains a corrupt negative price; native decoding must reject it.
            lookup: (lookup) =>
              Effect.succeed(found(lookup, groupPricedRef, '-1', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9')),
          },
          {
            expected: { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNVERIFIABLE', retryable: true },
            lookup: (lookup) =>
              Effect.succeed<NativeLookupResult>({
                _tag: 'ABSENT',
                evidence,
                request: { ...lookup, exactKey: { ...lookup.exactKey, priceGroupSelector: { kind: 'NO_GROUP' } } },
              }),
          },
          {
            expected: { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNAVAILABLE', retryable: true },
            lookup: () => Effect.fail(new PricePersistenceUnavailable({ reason: 'Fixture storage unavailable' })),
          },
        ];
        for (const fixture of fixtures) {
          const lookups: ExactPriceLookupRequest[] = [];
          const result = yield* readStaffGroupCatalogPagePrices(staffRequest, priceGroupRef, trusted, {
            loadCurrencySupport: () => Effect.succeed({ _tag: 'current', current: storedSupport }),
            lookupExact: (lookup) => {
              lookups.push(lookup);
              return fixture.lookup(lookup);
            },
          });
          expect(pricesOf(result).map(answerOf)).toEqual(request.items.map(() => fixture.expected));
          expect(lookups).toHaveLength(request.items.length);
          expect(
            lookups.every(
              ({ exactKey }) =>
                exactKey.priceGroupSelector.kind === 'PRICE_GROUP' &&
                exactKey.priceGroupSelector.priceGroupRef.resourceId === priceGroupRef.resourceId,
            ),
          ).toBe(true);
        }
      }),
  );

  it('only accepts bounded staff lists and unambiguous single-SKU comparisons', () => {
    const valid = Schema.is(CatalogPagePricesRequestSchema);
    const list = { groups: [priceGroupRef], unitBasis: itemFor(variantIds.priced).unitBasis };
    const browse = { ...request, items: [], priceLists: list };
    expect(valid(browse)).toBe(true);
    expect(valid({ ...browse, customer })).toBe(false);
    expect(valid({ ...browse, priceGroupRef })).toBe(false);
    expect(valid({ ...browse, priceLists: { ...list, groups: [priceGroupRef, priceGroupRef] } })).toBe(false);
    expect(valid({ ...browse, priceLists: { ...list, page: { limit: 51, offset: 0, sort: 'recent' } } })).toBe(false);
    expect(valid({ ...request, compareGroups: [priceGroupRef] })).toBe(false);
  });

  it.effect('compares one SKU against exact group keys, in order, never using a guest price for a miss', () =>
    Effect.gen(function* compareGroups() {
      const lookups: ExactPriceLookupRequest[] = [];
      const first = { ...priceGroupRef, resourceId: '64cc6324-0de4-418d-bbec-7fe26077db8c' };
      const result = yield* readStaffGroupCatalogPagePrices(
        { ...request, compareGroups: [first, priceGroupRef], items: [itemFor(variantIds.priced)] },
        first,
        trusted,
        {
          loadCurrencySupport: () => Effect.succeed({ _tag: 'current', current: storedSupport }),
          lookupExact: lookupExact(lookups),
        },
      );
      expect(pricesOf(result).map((price) => answerOf(price).kind)).toEqual(['NO_APPLICABLE_PRICE', 'PRICE_FOUND']);
      expect(lookups.map(({ exactKey }) => exactKey.priceGroupSelector)).toEqual(
        [first, priceGroupRef].map((group) => ({ kind: 'PRICE_GROUP', priceGroupRef: group })),
      );
    }),
  );

  it.effect('still returns a valid Current group Price under exactly its own key', () =>
    Effect.gen(function* currentGroupPrice() {
      const lookups: ExactPriceLookupRequest[] = [];
      const result = yield* readStaffGroupCatalogPagePrices(staffRequest, priceGroupRef, trusted, {
        loadCurrencySupport: () => Effect.succeed({ _tag: 'current', current: storedSupport }),
        lookupExact: lookupExact(lookups),
      });
      const price = nth(pricesOf(result), 0);
      expect(Schema.is(CatalogPagePriceFoundSchema)(price)).toBe(true);
      expect(price).toMatchObject({
        priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef },
        priceRef: groupPricedRef,
      });
      expect(lookups).toHaveLength(request.items.length);
    }),
  );
});

/*
 * Who may run the read is answered by Core's own decision service over the read's real carriers; only its identity,
 * workload registry and role-cell ports are scripted.
 */
const gateCompany = LegalEntityIdSchema.make('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab');
const otherCompany = LegalEntityIdSchema.make('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaac');
const now = at('2026-11-21T09:00:00.000Z');
const carrier: GateInput['carrier'] = {
  accessDeclaration: catalogPagePricesRead.descriptor.accessDeclaration,
  accessWorkload: catalogPagePricesRead.descriptor.accessWorkload,
};
const capability = 'commerce.pricing.price.read-catalog-page';
const callerScope = (kind: 'api_key' | 'session', legalEntity: string = gateCompany) => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '44444444-4444-4444-8444-444444444444',
    authContextRef: `${kind}:catalog-page-prices`,
    authMethod: kind,
    legalEntityId: legalEntity,
    principalId: person,
    tenantId: tenant,
  }),
  correlationId: 'catalog-page-prices-admission',
});
const gateFor = (options: {
  readonly cells?: readonly string[];
  readonly companies?: readonly string[];
  readonly keys?: readonly string[];
  readonly kind: AccessPrincipalKind;
}) => {
  const authority = {
    cells: (options.cells ?? []).map((key) => cell({ capability: key })),
    legalEntityScope: { _tag: 'LegalEntity' as const, legalEntityId: gateCompany, tenantId: tenant },
  };
  return makeAccessDecisionService({
    authorityFor: () => makeAuthority(authority).port,
    check: makeCheck({ authority }).port,
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [gateCompany] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(options.kind)) },
    workloadBindings: {
      readWorkloadAuthority: () =>
        Effect.succeed({
          activeCompanyIds: new Set((options.companies ?? [gateCompany]).map((id) => LegalEntityIdSchema.make(id))),
          workloadKeys: new Set(options.keys),
        }),
    },
  });
};
const decide = (options: Parameters<typeof gateFor>[0], scope: ReturnType<typeof callerScope>) =>
  gateFor(options)
    .decide({ carrier, legalEntityScope: 'required', now, scope })
    .pipe(Effect.map((decision) => ({ codes: decision.reasons.map(({ code }) => code), outcome: decision.outcome })));

/** A call another module makes for the Storefront client, as the Shell seals its calling module beside the subject. */
const delegatedCarrier: GateInput['carrier'] = {
  ...carrier,
  accessActor: catalogPagePricesRead.descriptor.accessActor,
};
const calledBy = (appId: string) => {
  const verified = trustVerifiedGatewayPrincipalContext(callerScope('api_key'), 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'catalog-page-prices-caller-build',
    principalId: '66666666-6666-4666-8666-666666666666',
  });
  return preserveSystemPrincipalContextTrust(verified, { ...verified, correlationId: 'catalog-page-prices-call' });
};
const decideCall = (keys: readonly string[], appId: string) =>
  gateFor({ keys, kind: 'service' })
    .decide({ carrier: delegatedCarrier, legalEntityScope: 'required', now, scope: calledBy(appId) })
    .pipe(Effect.map((decision) => ({ codes: decision.reasons.map(({ code }) => code), outcome: decision.outcome })));

describe('catalogue page Price admission', () => {
  it('declares the storefront and Symmy copy workloads beside the staff capability, in one required company', () => {
    const { descriptor } = catalogPagePricesRead;
    expect(descriptor.accessWorkload?.workloads).toEqual([
      'commerce.storefront-client',
      'commerce.symmy-demo-catalog-copy',
    ]);
    expect(descriptor.accessDeclaration).toMatchObject({
      key: capability,
      kind: 'read',
      modes: ['run'],
      risk: 'sensitive',
    });
    expect(descriptor.legalEntityScope).toBe('required');
    // The signed-in variant: only Customer Context, for the Storefront client whose session its portal admitted.
    expect(descriptor.accessActor).toMatchObject({
      callers: ['commerce-customer-context'],
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    });
  });

  it.layer(NodeCrypto.layerSecureRandom)((suite) => {
    suite.effect(
      'judges the page of a copy at the instant of the database, wherever the clock of the process stands',
      () =>
        Effect.gen(function* databaseInstant() {
          const { exactDependencies, lookups, owner } = harness();
          const input = { ...request, baseStates: true as const };
          const prepared = yield* prepareCatalogPagePrices(input, {
            readKey: catalogPagePricesRead.descriptor.readKey,
            scope: { ...callerScope('api_key', legalEntityId), tenantId },
          });
          const { result } = yield* loadCatalogPagePrices(input, {
            prepared,
            services: {
              ...owner,
              endedPrices: () => Effect.succeed(new Map()),
              legalEntityId,
              lookupExact: exactDependencies.lookupExact,
              staffLists: () => Effect.die('unused'),
              tenantId,
            },
          });
          expect(result.effectiveAt).toBe(effectiveAt);
          expect(result).toHaveProperty('baseStates');
          expect(new Set(lookups.map((lookup) => lookup.effectiveAt))).toEqual(new Set([effectiveAt]));
        }).pipe(Effect.provideService(TrustedClock, Effect.succeed(DateTime.makeUnsafe(effectiveAt)))),
    );

    suite.effect(
      'leaves the Quantity Tiers unread only for a customer the Commerce portal names, when it says so',
      () =>
        Effect.gen(function* tiersLeftUnread() {
          const named = { ...request, customer };
          const prepared = (appId: string, input: typeof request, use: Option.Option<'amounts'>) => {
            const caller = calledBy(appId);
            return prepareCatalogPagePrices(input, {
              compositionRevision: 'c'.repeat(64),
              readKey: catalogPagePricesRead.descriptor.readKey,
              scope: preserveSystemPrincipalContextTrust(caller, { ...caller, legalEntityId, tenantId }),
            }).pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(
                  new Request('https://pricing.example.test', {
                    headers: Option.match(use, {
                      onNone: () => ({}),
                      onSome: (stated) => ({ [CATALOG_PAGE_PRICES_USE_HEADER]: stated }),
                    }),
                  }),
                ),
              ),
            );
          };
          const read = Effect.fnUntraced(function* read(
            appId: string,
            input: typeof request,
            use: Option.Option<'amounts'>,
          ) {
            const { exactDependencies, owner } = harness();
            const asked: string[] = [];
            const { result } = yield* loadCatalogPagePrices(input, {
              // Commerce's answer is scripted; whether the use counts is the real preparation's decision.
              prepared: { ...(yield* prepared(appId, input, use)), variants: yield* customerVariants(assigned()) },
              services: {
                ...owner,
                endedPrices: () => Effect.die('unused'),
                legalEntityId,
                lookupExact: exactDependencies.lookupExact,
                readCurrentQuantityTierSet: ({ priceRef }) => {
                  asked.push(priceRef.resourceId);
                  return Effect.succeed(tierSetFor(priceRef));
                },
                staffLists: () => Effect.die('unused'),
                tenantId,
              },
            });
            return { asked, prices: pricesOf(result) };
          });
          const portal = 'commerce-customer-context';
          const whole = yield* read(portal, named, Option.none());
          const amounts = yield* read(portal, named, Option.some('amounts'));
          const unnamed = yield* read(portal, request, Option.some('amounts'));
          expect(whole.asked).toHaveLength(2);
          expect(whole.prices.map((price) => tiersOf(price).kind)).toContain('CURRENT');
          expect(amounts.asked).toEqual([]);
          expect(amounts.prices.map((price) => tiersOf(price).kind)).not.toContain('CURRENT');
          expect(amounts.prices.map(answerOf)).toEqual(whole.prices.map(answerOf));
          expect(unnamed).toEqual(whole);
          for (const appId of ['commerce-storefront-api', 'merchandise']) {
            expect(yield* prepared(appId, named, Option.some('amounts')).pipe(Effect.flip)).toMatchObject({
              code: 'read_permission_denied',
            });
          }
        }).pipe(Effect.provideService(TrustedClock, Effect.succeed(DateTime.makeUnsafe(effectiveAt)))),
    );
  });

  it.effect('admits each bound service principal only in its own company', () =>
    Effect.gen(function* boundService() {
      for (const key of ['commerce.storefront-client', 'commerce.symmy-demo-catalog-copy']) {
        const service = { keys: [key], kind: 'service' } satisfies Parameters<typeof gateFor>[0];
        expect(yield* decide(service, callerScope('api_key'))).toEqual({
          codes: ['allow.workload'],
          outcome: 'ALLOWED',
        });
        expect(yield* decide(service, callerScope('api_key', otherCompany))).toEqual({
          codes: ['deny.workload_unbound'],
          outcome: 'DENIED',
        });
      }
    }),
  );

  it.effect('refuses an unbound service principal or an unrelated workload', () =>
    Effect.gen(function* unboundService() {
      const refused = { codes: ['deny.workload_unbound'], outcome: 'DENIED' };
      expect(yield* decide({ kind: 'service' }, callerScope('api_key'))).toEqual(refused);
      expect(yield* decide({ keys: ['demo.storefront-client'], kind: 'service' }, callerScope('api_key'))).toEqual(
        refused,
      );
    }),
  );

  it.effect(
    'admits the Storefront client only as the subject of the Commerce portal call, never of another module',
    () =>
      Effect.gen(function* portalCall() {
        expect(yield* decideCall(['commerce.storefront-client'], 'commerce-customer-context')).toMatchObject({
          outcome: 'ALLOWED',
        });
        expect(yield* decideCall(['commerce.storefront-client'], 'catalog')).toMatchObject({ outcome: 'DENIED' });
        for (const key of ['demo.storefront-client', 'commerce.symmy-demo-catalog-copy']) {
          expect(yield* decideCall([key], 'commerce-customer-context')).toMatchObject({ outcome: 'DENIED' });
        }
      }),
  );

  it.effect('admits a staff member holding the capability and refuses one without it', () =>
    Effect.gen(function* staffMember() {
      expect(yield* decide({ cells: [capability], kind: 'human' }, callerScope('session'))).toEqual({
        codes: ['allow.granted'],
        outcome: 'ALLOWED',
      });
      expect(
        yield* decide({ cells: ['commerce.pricing.price.read-schedule'], kind: 'human' }, callerScope('session')),
      ).toEqual({ codes: ['deny.insufficient_grant'], outcome: 'DENIED' });
      // A binding never admits a person: the workload path is for machines only.
      expect(
        yield* decide({ keys: ['commerce.storefront-client'], kind: 'human' }, callerScope('session')),
      ).toMatchObject({ outcome: 'DENIED' });
    }),
  );
});

/*
 * The stage run of the Akros storefront: the demo customer's Retail profile holds VELKOOBCHOD, whose Price of the screw
 * on the key B2C / the Akros market / CZK / one unit is 2.25. Commerce's resolution and the Price Group Catalog answer
 * through Pricing's own ports, each with all of its checks; only the transport under them is scripted.
 */
/** The owner's Current Tenant Currency Support proof. */
const currentSupport = () => Effect.succeed({ _tag: 'current' as const, current: storedSupport });
/** A live owner connection; the owner call under it is scripted. */
const ownerConnection = () =>
  Effect.succeed({ baseUrl: new URL('https://owner.example.test'), credential: Redacted.make('credential') });

it.effect('a page never prices an unreadable owner answer, or one given for another key', () =>
  Effect.gen(function* untrustedAnswers() {
    const lookupOf = (item: CatalogPagePriceItem, marketId = request.marketId): ExactPriceLookupRequest => ({
      effectiveAt,
      exactKey: {
        ...item,
        commercialScope: { channelId: request.channelId, marketId, sellingLegalEntityId: legalEntityId },
        currencyCode: request.currencyCode,
        priceGroupSelector: { kind: 'NO_GROUP' },
      },
    });
    const otherMarket = lookupOf(itemFor(variantIds.conflict), 'sk');
    const payload = [
      found(lookupOf(itemFor(variantIds.priced)), pricedRef, '120.500000000', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'),
      // No canonical decimal, so the owner's answer cannot be read.
      found(lookupOf(itemFor(variantIds.absent)), pricedRef, '1e3', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'),
      {
        _tag: 'EXACT_PRICE_CONFLICT_DIAGNOSTIC',
        claimants: ['1', '2'].map((last) =>
          claimant(
            otherMarket,
            `dddddddd-dddd-4ddd-8ddd-ddddddddddd${last}`,
            `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${last}`,
            `10101010-1010-4010-8010-10101010101${last}`,
          ),
        ),
        evidence,
        reason: 'COMPETING_CURRENT_EXACT_PRICES',
        request: otherMarket,
        verification: 'OWNER_VERIFIED_COMPLETE_CURRENT_SET',
      },
      found(
        lookupOf(itemFor(variantIds.tiered), 'sk'),
        tieredRef,
        '100.000000000',
        'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
      ),
    ];
    const { owner } = harness();
    const { lookupExact: pageLookup } = catalogPageReadsForScope(
      scopedRoutineInvokerFromTransaction(() => Effect.succeed([{ payload }]), {
        ...callerScope('api_key'),
        legalEntityId,
      }),
    );
    const { resolve } = makeExactPriceResolutionService({
      loadCurrencySupport: owner.loadCurrencySupport,
      lookupExact: pageLookup,
    });
    const prices = pricesOf(
      yield* readCatalogPagePrices(
        trusted,
        { ...owner, resolveExactPrice: resolve },
        guestCatalogPageVariants(request, trusted),
      ),
    );
    expect(prices.map(answerOf)).toMatchObject([
      { kind: 'PRICE_FOUND', priceRef: pricedRef },
      { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNAVAILABLE', retryable: true },
      { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNVERIFIABLE', retryable: true },
      { kind: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNVERIFIABLE', retryable: true },
    ]);
  }),
);

const pricedAt = (lookup: ExactPriceLookupRequest, amount = '100') =>
  found(lookup, pricedRef, amount, 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1');

it.effect('every page path refuses a corrupt or misbound answer of an owner port that did not check it', () =>
  Effect.gen(function* uncheckedPort() {
    const unusable = [
      (lookup: ExactPriceLookupRequest) => pricedAt(lookup, '-1'),
      (lookup: ExactPriceLookupRequest) => ({ ...pricedAt(lookup), evidence: { ...evidence, ownerRevision: '' } }),
      (lookup: ExactPriceLookupRequest) =>
        pricedAt({ ...lookup, exactKey: { ...lookup.exactKey, currencyCode: 'EUR' } }),
      (lookup: ExactPriceLookupRequest) =>
        pricedAt({
          ...lookup,
          exactKey: { ...lookup.exactKey, unitBasis: { ...lookup.exactKey.unitBasis, quantity: '10' } },
        }),
    ];
    const paths = [
      { unusableFor: 'NO_GROUP', variants: guestCatalogPageVariants(request, trusted) },
      { unusableFor: 'NO_GROUP', variants: yield* customerVariants(unassigned) },
      { unusableFor: 'PRICE_GROUP', variants: yield* customerVariants(assigned()) },
      // The group proves it has no Price; only then is the unusable no-group answer read.
      { unusableFor: 'NO_GROUP', variants: yield* customerVariants(assigned()) },
    ] as const;
    const { owner } = harness();
    for (const { unusableFor, variants } of paths) {
      for (const answer of unusable) {
        const { resolve } = makeExactPriceResolutionService({
          loadCurrencySupport: owner.loadCurrencySupport,
          lookupExact: (lookup) =>
            Effect.succeed(
              lookup.exactKey.priceGroupSelector.kind === unusableFor
                ? answer(lookup)
                : { _tag: 'ABSENT' as const, evidence, request: lookup },
            ),
        });
        const prices = pricesOf(
          yield* readCatalogPagePrices(trusted, { ...owner, resolveExactPrice: resolve }, variants),
        );
        expect(prices.map(answerOf)).toEqual(
          request.items.map(() => ({
            kind: 'PRICING_INDETERMINATE',
            reason: 'OWNER_STATE_UNVERIFIABLE',
            retryable: true,
          })),
        );
      }
    }
  }),
);

describe("the Akros storefront's signed-in demo customer", () => {
  const stageMarket = 'e57c614d-3911-5a52-941e-29168b1db5e4';
  const velkoobchod = { ...priceGroupRef, resourceId: '64cc6324-0de4-418d-bbec-7fe26077db8c' };
  const stageCustomer = {
    ...customer,
    profile: { ...customer.profile, resourceId: '14604891-d3c2-4def-b165-5c889e8885ab' },
  } as const;
  const screw = variantIds.priced;
  const withoutGroupPrice = variantIds.tiered;
  const stageRequest = Schema.decodeUnknownSync(CatalogPagePricesRequestSchema)({
    channelId: 'B2C',
    currencyCode: 'CZK',
    items: [itemFor(screw), itemFor(withoutGroupPrice)],
    marketId: stageMarket,
  });
  const screwGroupRef = priceRefFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb25');
  const screwRef = priceRefFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb75');
  /** VELKOOBCHOD prices only the screw; both variants have a no-group Price. */
  const stageLookup =
    (lookups: ExactPriceLookupRequest[]): ExactPriceResolutionDependencies['lookupExact'] =>
    (lookup) => {
      lookups.push(lookup);
      const variantId = lookup.exactKey.catalogSelection.variantRef.resourceId;
      const selector = lookup.exactKey.priceGroupSelector;
      if (selector.kind === 'PRICE_GROUP') {
        return Effect.succeed(
          variantId === screw && selector.priceGroupRef.resourceId === velkoobchod.resourceId
            ? found(lookup, screwGroupRef, '2.250000000', 'cccccccc-cccc-4ccc-8ccc-cccccccccc25')
            : { _tag: 'ABSENT' as const, evidence, request: lookup },
        );
      }
      return Effect.succeed(
        variantId === screw
          ? found(lookup, screwRef, '2.750000000', 'cccccccc-cccc-4ccc-8ccc-cccccccccc75')
          : found(lookup, tieredRef, '10.500000000', 'cccccccc-cccc-4ccc-8ccc-cccccccccc10'),
      );
    };
  const stageOwner = (lookups: ExactPriceLookupRequest[]): CatalogPagePricesOwnerReads => ({
    loadCurrencySupport: currentSupport,
    readCurrentQuantityTierSet: ({ priceRef }) => Effect.succeed(tierSetFor(priceRef)),
    resolveExactPrice: makeExactPriceResolutionService({
      loadCurrencySupport: currentSupport,
      lookupExact: stageLookup(lookups),
    }).resolve,
  });
  const owners = {
    compositionRevision: 'c'.repeat(64),
    legalEntityId,
    requestCorrelation: 'stage-customer-page',
    scope: { ...callerScope('api_key'), legalEntityId },
    tenantId,
  };
  /** Commerce answers VELKOOBCHOD for the profile; the Catalog proves it on its own clock, after the instant. */
  const commerce = makeCommerceResolutionPort({
    acquire: ownerConnection,
    context: owners,
    execute: () => Effect.succeed(assigned(velkoobchod, stageCustomer.profile)),
  });

  it.effect('pays 2.25 for the screw with VELKOOBCHOD, and the no-group Price where the group has none', () =>
    Effect.gen(function* stageCustomerPage() {
      const lookups: ExactPriceLookupRequest[] = [];
      const variants = yield* customerCatalogPageVariants(stageRequest, stageCustomer, trusted, commerce);
      const prices = pricesOf(yield* readCatalogPagePrices(trusted, stageOwner(lookups), variants));
      expect(prices.map(answerOf)).toEqual([
        {
          channelId: 'B2C',
          kind: 'PRICE_FOUND',
          priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: velkoobchod },
          priceRef: screwGroupRef,
          priceRevision: {
            effectiveFrom: '2026-09-01T00:00:00.000Z',
            monetaryAmount: { amount: '2.250000000', currencyCode: 'CZK' },
            monetaryBoundary: 'PRE_TAX',
            revision: 2,
            revisionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc25',
          },
        },
        {
          channelId: 'B2C',
          kind: 'PRICE_FOUND',
          priceGroupSelector: { kind: 'NO_GROUP' },
          priceRef: tieredRef,
          priceRevision: {
            effectiveFrom: '2026-09-01T00:00:00.000Z',
            monetaryAmount: { amount: '10.500000000', currencyCode: 'CZK' },
            monetaryBoundary: 'PRE_TAX',
            revision: 2,
            revisionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc10',
          },
        },
      ]);
      // The group key first; the no-group key only for the variant the group proves it does not price.
      expect(
        lookups.map(({ exactKey }) => [
          exactKey.catalogSelection.variantRef.resourceId,
          exactKey.priceGroupSelector.kind,
        ]),
      ).toEqual([
        [screw, 'PRICE_GROUP'],
        [withoutGroupPrice, 'PRICE_GROUP'],
        [withoutGroupPrice, 'NO_GROUP'],
      ]);
      for (const { exactKey } of lookups) {
        expect(exactKey.commercialScope).toEqual({
          channelId: 'B2C',
          marketId: stageMarket,
          sellingLegalEntityId: legalEntityId,
        });
        expect(exactKey.currencyCode).toBe('CZK');
        expect(exactKey.unitBasis).toEqual({ quantity: '1', unitRef });
      }
    }),
  );
});
