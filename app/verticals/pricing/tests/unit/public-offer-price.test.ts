import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { PackageDefinitionRefSchema } from '@app/catalog-selection-contracts/resources/package-definition';
import { PublicOfferPriceQuestionSchema } from '@app/pricing-contracts/public-offer-price';
import {
  QuantityTierIdentityKeySchema,
  ScheduledQuantityTierRevisionSchema,
} from '@app/pricing-contracts/domain/quantity-tier';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readPublicOfferPrice } from '../../src/api/public-offer-price.read.ts';
import { resolvePublicOfferPrice } from '../../src/services/public-offer-price.service.ts';
import type { PublicOfferPriceSources } from '../../src/services/public-offer-price.service.ts';

const PackageOptionIdSchema = PackageDefinitionRefSchema.fields.resourceId;
const unavailable = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'storage' });
const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const tenantId = uuid('c1000000');
const unitId = uuid('c2000000');
const variantId = uuid('c3000000');
const productId = uuid('c4000000');
const at = '2026-12-13T10:00:00.000Z';
const scope = { sellingLegalEntityId: uuid('c5000000'), tenantId };

const priceRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: uuid('c6000000'),
  resourceType: 'commerce.pricing.price' as const,
  tenantId,
};
const unitRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: unitId,
  resourceType: 'commerce.catalog.product-unit' as const,
  tenantId,
};

const request = (quantity: string, unitRuleRevision = 3) =>
  Schema.decodeUnknownSync(PublicOfferPriceQuestionSchema)({
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketId: 'cz-launch',
    productId,
    quantity,
    unitId,
    unitRuleRevision,
    variantId,
  });

const tierFromTen = Schema.decodeSync(ScheduledQuantityTierRevisionSchema)({
  definition: {
    identityKey: {
      ...Schema.decodeSync(QuantityTierIdentityKeySchema)({
        priceRef,
        quantityBasis: {
          catalogQuantityBasis: {
            targetDivisibilityRevision: 1,
            targetRef: {
              moduleId: 'commerce.catalog',
              resourceId: variantId,
              resourceType: 'commerce.catalog.variant',
              tenantId,
            },
            unitRef,
            unitRuleRevision: 3,
          },
          priceUnitBasis: { quantity: '1', unitRef },
        },
        thresholdQuantity: '10',
      }),
    },
    revision: {
      effectiveFrom: '2026-09-01T00:00:00.000Z',
      monetaryBoundary: 'PRE_TAX',
      resultingUnitPrice: { amount: '8', currencyCode: 'CZK' },
      revision: 1,
      revisionId: uuid('c7000000'),
    },
  },
  effectivePeriod: { effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveTo: null },
  lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
});

const fee = (kind: 'FIXED_PER_LINE' | 'FIXED_PER_UNIT', amount: string) => ({
  definition: {
    identityKey: { calculationBasis: { kind } },
    revision: { configuredAmount: { amount, currencyCode: 'CZK' } },
  },
});

const sources = (changes: Partial<PublicOfferPriceSources> = {}): PublicOfferPriceSources => ({
  exactLookup: () =>
    Effect.succeed({
      _tag: 'FOUND',
      evidence: { observedAt: at, ownerRevision: 'price-set-1' },
      priceRef,
      priceRevision: { monetaryAmount: { amount: '10.005' }, revisionId: uuid('c8000000') },
    }),
  priceHistory: () => Effect.succeed({ fees: [], price: [], tiers: [] }),
  priceReduction: () => Effect.succeed(Option.none()),
  readFeeSet: () =>
    Effect.succeed({ feeSet: { completenessEvidence: {}, fees: [] }, outcome: 'COMMERCIAL_FEE_SET_CURRENT' }),
  readTierSet: () =>
    Effect.succeed({
      outcome: 'QUANTITY_TIER_SET_CURRENT',
      tierSet: { completenessEvidence: {}, currentTiers: [tierFromTen] },
    }),
  supportedCurrencies: () =>
    Effect.succeed({
      completenessEvidence: {},
      outcome: 'SUPPORTED_CURRENCIES_CURRENT',
      supportedCurrencies: ['CZK'],
    }),
  ...changes,
});

const price = (quantity: string, changes: Partial<PublicOfferPriceSources> = {}, unitRuleRevision = 3) =>
  resolvePublicOfferPrice(request(quantity, unitRuleRevision), scope, at, sources(changes));

describe('Pricing public offer price', () => {
  it.effect('looks up a whole pack under its own Package Option key, and a Variant tier says nothing of it', () =>
    Effect.gen(function* packPrice() {
      const packageDefinitionId = uuid('cb000000');
      const keys: unknown[] = [];
      const response = yield* resolvePublicOfferPrice(
        {
          ...request('10'),
          packageOption: { packageDefinitionId: PackageOptionIdSchema.make(packageDefinitionId), revision: 2 },
        },
        scope,
        at,
        sources({
          exactLookup: (lookup) => {
            keys.push(lookup.exactKey.catalogSelection.packageOption);
            return sources().exactLookup(lookup);
          },
        }),
      );
      expect(response).toEqual({ outcome: 'INDETERMINATE', reason: 'QUANTITY_TIER_UNVERIFIED' });
      expect(keys).toMatchObject([
        { contentRevision: { revision: 2 }, optionRef: { resourceId: packageDefinitionId } },
      ]);
    }),
  );

  it.effect('prices the whole quantity before Tax and rounds once, as a published line', () =>
    Effect.gen(function* basePrice() {
      expect(yield* price('3')).toEqual({
        currencyCode: 'CZK',
        monetaryBoundary: 'PRE_TAX',
        netAmount: '30.02',
        observedAt: at,
        outcome: 'PRICED',
        ownerRevision: 'price-set-1',
      });
    }),
  );

  it.effect('adds a fee per line once and applies the reached tier under the same Unit rule only', () =>
    Effect.gen(function* feesAndTiers() {
      const withFee: Partial<PublicOfferPriceSources> = {
        readFeeSet: () =>
          Effect.succeed({
            feeSet: { completenessEvidence: {}, fees: [fee('FIXED_PER_LINE', '5')] },
            outcome: 'COMMERCIAL_FEE_SET_CURRENT',
          }),
      };
      expect(yield* price('10', withFee)).toMatchObject({ netAmount: '85', outcome: 'PRICED' });
      expect(yield* price('10', {}, 4)).toEqual({ outcome: 'INDETERMINATE', reason: 'QUANTITY_TIER_UNVERIFIED' });
    }),
  );

  it.effect('states what it cannot prove and never a base price in its place', () =>
    Effect.gen(function* unproven() {
      expect(yield* price('1', { exactLookup: () => Effect.succeed({ _tag: 'ABSENT' }) })).toEqual({
        outcome: 'NO_PRICE',
        reason: 'PRICE_ABSENT',
      });
      expect(
        yield* price('1', { exactLookup: () => Effect.succeed({ _tag: 'EXACT_PRICE_CONFLICT_DIAGNOSTIC' }) }),
      ).toEqual({ outcome: 'CONFLICT', reason: 'PRICE_CONFLICT' });
      expect(yield* price('1', { readTierSet: () => Effect.fail(unavailable) })).toEqual({
        outcome: 'INDETERMINATE',
        reason: 'QUANTITY_TIER_UNVERIFIED',
      });
      expect(
        yield* price('1', { readFeeSet: () => Effect.succeed({ outcome: 'COMMERCIAL_FEE_SET_MISSING' }) }),
      ).toEqual({ outcome: 'INDETERMINATE', reason: 'COMMERCIAL_FEE_UNVERIFIED' });
      expect(
        yield* price('2', {
          readFeeSet: () =>
            Effect.succeed({
              feeSet: { completenessEvidence: {}, fees: [fee('FIXED_PER_UNIT', '1')] },
              outcome: 'COMMERCIAL_FEE_SET_CURRENT',
            }),
        }),
      ).toEqual({ outcome: 'INDETERMINATE', reason: 'UNSUPPORTED_FEE_BASIS' });
      expect(
        yield* price('1', {
          supportedCurrencies: () =>
            Effect.succeed({
              completenessEvidence: {},
              outcome: 'SUPPORTED_CURRENCIES_CURRENT',
              supportedCurrencies: ['EUR'],
            }),
        }),
      ).toEqual({ outcome: 'NO_PRICE', reason: 'CURRENCY_NOT_SUPPORTED' });
    }),
  );
});

const systemScope: OperationalScope = {
  authBindingId: uuid('ca000000'),
  authContextRef: 'public-offer-price-admission',
  authMethod: 'api_key',
  correlationId: 'public-offer-price-admission',
  legalEntityId: scope.sellingLegalEntityId,
  principalId: uuid('c8000000'),
  tenantId,
};

const admitted = (operationalScope: OperationalScope) =>
  readPublicOfferPrice(
    { items: [request('1')] },
    {
      prepared: DateTime.makeUnsafe(at),
      readKey: 'commerce.pricing.api.public-offer-price',
      scope: operationalScope,
      services: sources(),
    },
  ).pipe(Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'admitted' as const }));

it.layer(NodeCrypto.layer)('Pricing public offer price admission', (suite) => {
  suite.effect('admits a person and the storefront edge, and no machine key of its own', () =>
    Effect.gen(function* admission() {
      expect(yield* admitted({ ...systemScope, authMethod: 'session' })).toBe('admitted');
      expect(
        yield* admitted(
          trustVerifiedGatewayPrincipalContext(systemScope, 'a'.repeat(64), undefined, {
            appId: 'commerce-storefront-api',
            buildMarker: 'test-build',
            principalId: uuid('c9000000'),
          }),
        ),
      ).toBe('admitted');
      expect(yield* admitted(systemScope)).toBe('ReadPermissionDenied');
    }),
  );
});

it.effect('prices a mixed page in order with the same evidence as independent offers and one currency proof', () =>
  Effect.gen(function* mixed() {
    const items = [request('1'), request('10', 4), request('10'), request('1', 4), request('1')];
    const single = yield* Effect.forEach(items, (item) => resolvePublicOfferPrice(item, scope, at, sources()), {
      concurrency: 1,
    });
    let proofs = 0;
    const services = sources({
      supportedCurrencies: (instant) => {
        proofs += 1;
        return sources().supportedCurrencies(instant);
      },
    });
    const answer = yield* readPublicOfferPrice(
      { items },
      {
        prepared: DateTime.makeUnsafe(at),
        readKey: 'commerce.pricing.api.public-offer-price',
        scope: { ...systemScope, authMethod: 'session' },
        services,
      },
    );
    expect(answer).toEqual({ evidence: { resultCount: 4 }, result: { items: single } });
    expect(answer.result.items[0]).toMatchObject({
      schedule: { baseNetAmount: '10.005', tiers: [{ netAmount: '8', thresholdQuantity: '10' }] },
    });
    expect(answer.result.items[3]).not.toHaveProperty('schedule');
    expect(proofs).toBe(1);
  }),
);
