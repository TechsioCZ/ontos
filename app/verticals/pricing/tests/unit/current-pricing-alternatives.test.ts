import { PricingPurchaseContextVerificationResponseSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { sumQuantityTierNormalizedQuantities } from '@app/pricing-contracts/domain/quantity-tier-aggregation';
import { PricingLineSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingLine } from '@app/pricing-contracts/pricing-decision';
import { NodeCrypto } from '@effect/platform-node';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import {
  makeCurrentPricingDecisionAttemptSource,
  makeCurrentPricingDecisionWholeComposition,
} from '../../src/integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import { currentPricingDecisionCustomerContextSubjectAuthorityForIssuer } from '../../src/integrations/customer-context-subject-authority.ts';
import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope } from '../../src/integrations/current-pricing-decision-owner-final-fence.ts';
import {
  PricingCatalogMaterialEvidenceFenceGateway,
  PricingCustomerContextMaterialEvidenceFenceGateway,
  PricingMarketMaterialEvidenceFenceGateway,
  PricingPromotionMaterialEvidenceFenceGateway,
  pricingOrdinaryCurrentPublicationLive,
} from '../../src/integrations/material-evidence-owner-final-fence.ts';
import { currentPricingDecisionRequirements } from '../../src/integrations/pricing-operation-requirements.ts';
import {
  makeCurrentPricingAlternativesEvaluator,
  evaluateCurrentPricingAlternatives,
} from '../../src/services/current-pricing-alternatives.service.ts';
import {
  CurrentPricingDecisionEvaluationFactory,
  currentPricingDecisionEvaluationFactoryLive,
  makeCurrentPricingDecisionEvaluationFactory,
} from '../../src/services/current-pricing-decision-evaluation.service.ts';
import {
  CurrentPricingDecisionOwnerReadFailure,
  makeCurrentPricingDecisionWholeEvaluationService,
} from '../../src/services/current-pricing-decision-whole-evaluation.service.ts';
import { makeExactPriceResolutionService } from '../../src/services/exact-price-resolution.service.ts';
import { testCompositionRevision, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import {
  unitPriceCalculationAttempt,
  unitPriceFixtureEffectiveAt,
  unitPriceFixtureTenantId,
} from './support/unit-price-calculation.fixture.ts';

const sellingLegalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scope = verifiedTestScope({
  correlationId: 'alternatives:1696',
  legalEntityId: sellingLegalEntityId,
  principalId: '11111111-2222-4333-8444-555555555555',
  tenantId: unitPriceFixtureTenantId,
});
const authority = currentPricingDecisionCustomerContextSubjectAuthorityForIssuer(
  {
    issue: () => Effect.succeed({ baseUrl: new URL('https://owner.example.test'), credential: Redacted.make('test') }),
  },
  scope.correlationId,
  testCompositionRevision,
  (request) =>
    Effect.succeed(
      Schema.decodeSync(PricingPurchaseContextVerificationResponseSchema)({
        evidence: {
          currentness: {
            evaluatedAt: request.operationTime,
            observedAt: request.operationTime,
            validFrom: request.operationTime,
            validTo: null,
          },
          ownerRef: request.purchasingContext.contextRef,
          ownerRevisionRef: request.purchasingContext.contextRevision,
          subjectAuthority: {
            guestEvidenceAuthorityRef: 'guest-evidence:1696',
            guestSessionAuthorityRef: 'guest-session:1696',
            kind: 'GUEST',
            subject: request.subject,
            subjectAuthorityRevisionRef: 'guest-revision:1696',
          },
          verificationRef: 'verification:1696',
          verifiedScope: {
            channelId: request.purchasingContext.channelId,
            legalEntityId: sellingLegalEntityId,
            marketId: request.purchasingContext.marketId,
            tenantId: request.tenantId,
          },
        },
        outcome: 'PURCHASE_CONTEXT_VERIFIED',
        request,
      }),
    ),
);

const verify = (lines: readonly PricingLine[], guestSessionRef = 'guest:one') => {
  const subject = { guestEvidenceRef: 'guest-evidence:1696', guestSessionRef, kind: 'GUEST' as const };
  const request = Schema.decodeSync(CurrentPricingDecisionRequestSchema)({
    decision: {
      commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId },
      currencyCode: 'CZK',
      lines,
      monetaryBoundary: 'PRE_TAX',
      operationTime: unitPriceFixtureEffectiveAt,
      purchasingContext: {
        accessDecision: { decisionRef: 'access:1696', decisionRevision: '1' },
        actor: subject,
        commercialSettingsDecision: { decisionRef: 'settings:1696', decisionRevision: '1' },
        contextRef: 'purchase:1696',
        contextRevision: '1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency:1696', resolutionRevision: '1' },
        subject,
      },
      tenantId: scope.tenantId,
    },
    subject,
  });
  return authority.verify({ request, scope: { principal: scope, sellingLegalEntityId } });
};

const unexpected = () => Effect.die('No publication without the remaining owner proofs');
const noOwner = { confirmObservedGenerationsThrough: unexpected, verifyOpaqueProofsAgainstCurrentState: unexpected };
const owners = Layer.mergeAll(
  NodeCrypto.layer,
  pricingOrdinaryCurrentPublicationLive,
  Layer.succeed(PricingCatalogMaterialEvidenceFenceGateway, noOwner),
  Layer.succeed(PricingCustomerContextMaterialEvidenceFenceGateway, noOwner),
  Layer.succeed(PricingMarketMaterialEvidenceFenceGateway, noOwner),
  Layer.succeed(PricingPromotionMaterialEvidenceFenceGateway, noOwner),
);
// Install a real Core-scoped executor on a scripted in-memory connection. No Pricing SQL or owner calls.
const connection = testSqlConnection((sql) => {
  if (sql.includes('current_user')) {
    return Effect.succeed([
      { legal_entity_id: sellingLegalEntityId, role: 'pricing_test_admin', tenant_id: scope.tenantId },
    ]);
  }
  return sql.includes('set_config') || /^(?:begin|commit|rollback)/iu.test(sql) ? Effect.succeed([]) : unexpected();
});
const withTransaction = <E, R>(run: (tx: ScopedTransactionExecutor) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* transactionForPurchase() {
    const db = yield* makeWithDefaults();
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(Effect.flatMap(run)),
    );
  });

const choice = (occurrenceId: string) =>
  unitPriceCalculationAttempt({
    occurrenceId,
    priceAmount: '100',
    quantity: '6',
    tiers: [{ amount: '75', revisionId: '77777777-7777-4777-8777-777777777777', thresholdQuantity: '10' }],
  });

const services = Layer.merge(
  scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
  currentPricingDecisionEvaluationFactoryLive.pipe(Layer.provideMerge(owners)),
);

const compareTiers = withTransaction((transaction) =>
  Effect.gen(function* independentTiers() {
    // Distinct occurrences of one exact Price are the case that really aggregates in a purchase.
    const { exactPrice, line: a, quantityBasis, tierSelection } = yield* choice('A');
    const { line: b } = yield* choice('B');
    assert('usedPrice' in exactPrice.path);
    assert(quantityBasis.outcome === 'NO_CONVERSION_REQUIRED');
    assert(tierSelection.outcome === 'BASE_PRICE_RETAINED');
    const { usedPrice } = exactPrice.path;
    const { currencySupport } = exactPrice;
    const { input } = tierSelection.evidence;
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(currencySupport.observedAt)));
    const loadCurrencySupport = () =>
      Effect.succeed({
        _tag: 'current' as const,
        current: { ...currencySupport, predicateRef: currencySupport.completenessEvidence.scope.predicateRef },
      });
    const otherVariant = '33333333-3333-4333-8333-333333333334';
    const exactLookups: string[] = [];
    const source = makeCurrentPricingDecisionAttemptSource({
      catalogQuantity: { assess: () => Effect.succeed(quantityBasis.evidence) },
      exactPrice: makeExactPriceResolutionService({
        loadCurrencySupport,
        lookupExact: (request) => {
          const { resourceId } = request.exactKey.catalogSelection.variantRef;
          exactLookups.push(resourceId);
          return resourceId === otherVariant
            ? Effect.succeed({ _tag: 'UNAVAILABLE' as const, reason: 'EXACT_LOOKUP_UNAVAILABLE' as const, request })
            : Effect.succeed(usedPrice);
        },
      }),
      interpreter: { interpret: unexpected },
      loadCurrencySupport,
      priceCandidateSets: {
        readExactCandidateSet: (query) =>
          Effect.succeed({
            authority: {
              generation: 1,
              kind: 'PERSISTENT',
              observedAt: usedPrice.evidence.observedAt,
              ownerRevision: usedPrice.evidence.ownerRevision,
              ownerRootRef: 'price-set:1696',
              predicateRef: 'price-predicate:1696',
              verificationRef: 'price-proof:1696',
            },
            candidateSet: {
              ...query,
              candidates: [
                {
                  effectivePeriod: { effectiveFrom: usedPrice.priceRevision.effectiveFrom, effectiveTo: null },
                  exactKey: query.exactKey,
                  priceRef: usedPrice.priceRef,
                  priceRevision: usedPrice.priceRevision,
                  priceScheduleRevisionId: '77777777-7777-4777-8777-777777777790',
                  provenanceRefs: ['price-source:1696'],
                  scheduleRevision: 1,
                },
              ],
            },
            factProofs: [
              {
                factRef: usedPrice.priceRef.resourceId,
                factRevisionRef: usedPrice.priceRevision.revisionId,
                verificationRef: 'price-proof:1696',
              },
            ],
            lookupEvidence: usedPrice.evidence,
            outcome: 'EXACT_PRICE_CANDIDATE_SET_CURRENT',
          }),
      },
    });
    const stop = new CurrentPricingDecisionOwnerReadFailure({
      kind: 'UNAVAILABLE',
      ownerRefs: ['remaining-owner:1696'],
      reason: 'No downstream owner evidence in this test',
    });
    const tierPrices = new Set<string>();
    const unitPrices: string[] = [];
    const whole = makeCurrentPricingDecisionWholeEvaluationService({
      attemptSource: {
        ...source,
        reassessForTier: (_attempt, tier) => {
          tierPrices.add(tier.revision.resultingUnitPrice.amount);
          return Effect.fail(stop);
        },
      },
      composition: makeCurrentPricingDecisionWholeComposition(),
      discountReader: { loadCurrent: unexpected },
      externalOwnerEvidence: { loadFresh: unexpected },
      feeReader: {
        loadCurrent: (_request, _attempt, calculated) => {
          unitPrices.push(`${calculated.input.line.occurrenceId}:${calculated.unitPrice.amount}`);
          return Effect.fail(stop);
        },
      },
      floorReader: { loadCurrent: unexpected },
      tierReader: {
        loadCurrent: (_request, _attempt, _line, _price, group) => {
          const normalizedQuantity = sumQuantityTierNormalizedQuantities(
            group.map(({ line }) => {
              assert(line.lineQuantity !== undefined);
              return line.lineQuantity;
            }),
          );
          assert(normalizedQuantity !== undefined);
          return Effect.succeed({
            authority: input.tierSet.authority,
            request: {
              input: { ...input, attempt: { ...input.attempt, normalizedQuantity } },
              outcome: 'TIER_SET_CURRENT',
            },
          });
        },
      },
    });
    const constructions: string[] = [];
    const evaluate = makeCurrentPricingAlternativesEvaluator(
      (tx, principal, revision, requirements) => {
        expect(tx).toBe(transaction);
        expect(principal).toBe(scope);
        expect(revision).toBe(testCompositionRevision);
        expect(requirements).toBe(currentPricingDecisionRequirements);
        constructions.push('source');
        return Effect.succeed(whole);
      },
      (tx, principal, revision) => {
        expect(tx).toBe(transaction);
        expect(principal).toBe(scope);
        expect(revision).toBe(testCompositionRevision);
        constructions.push('fence');
        return pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope(tx, principal, revision);
      },
    );
    const left = yield* verify([a]);
    const right = yield* verify([b]);
    const combined = yield* verify([a, b]);
    const otherGuest = yield* verify([b], 'guest:other');
    const run = (purchases: readonly (typeof left)[]) =>
      evaluate(purchases, transaction, scope, testCompositionRevision);
    for (const invalid of [[], [left, otherGuest], [combined], [left, left]]) {
      expect(yield* run(invalid)).toEqual({ kind: 'incomplete' });
    }
    expect(constructions).toEqual([]);
    expect(unitPrices).toEqual([]);
    expect(yield* run([left, right])).toEqual({
      kind: 'unavailable',
    });
    expect(constructions.toSorted()).toEqual(['fence', 'source']);
    expect(unitPrices).toEqual(['A:100', 'A:100', 'B:100', 'B:100']);
    expect([...tierPrices]).toEqual([]);
    const factory = yield* CurrentPricingDecisionEvaluationFactory;
    const fence = yield* pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope(
      transaction,
      scope,
      testCompositionRevision,
    );
    const evaluation = factory.make(whole, fence, testCompositionRevision, scope, currentPricingDecisionRequirements);
    yield* evaluation.evaluate(combined.input.request, {
      purchaseContextEvidence: combined.evidence,
      sellingLegalEntityId,
      tenantId: scope.tenantId,
    });
    expect([...tierPrices]).toEqual(['75']);

    // A genuinely different Variant needs its own exact lookup. Neither sibling can supply a missing proof.
    const codec = Schema.fromJsonString(PricingLineSchema);
    const variant = a.catalog.selection.variantRef.resourceId;
    const distinct = yield* Schema.decodeEffect(codec)(
      (yield* Schema.encodeEffect(codec)(b)).replaceAll(variant, otherVariant),
    );
    const other = yield* verify([distinct]);
    exactLookups.length = 0;
    expect(yield* run([left, other])).toEqual({ kind: 'unavailable' });
    expect(exactLookups).toEqual([variant, variant, otherVariant, otherVariant]);

    const { validUntil } = a.catalog.evidence;
    assert(validUntil !== undefined);
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(validUntil)));
    expect(yield* run([left, right])).toEqual({ kind: 'incomplete' });
  }),
);

it.layer(services)('Current Pricing alternatives', (suite) => {
  suite.effect('refuses a different transaction scope or composition before reading owner material', () =>
    withTransaction((transaction) =>
      Effect.gen(function* wrongScope() {
        const { line } = yield* choice('A');
        const purchase = yield* verify([line]);
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(unitPriceFixtureEffectiveAt)));
        expect(
          yield* evaluateCurrentPricingAlternatives([purchase], transaction, scope, testCompositionRevision).pipe(
            Effect.provideService(
              CurrentPricingDecisionEvaluationFactory,
              makeCurrentPricingDecisionEvaluationFactory(unexpected),
            ),
          ),
        ).toEqual({ kind: 'unavailable' });
        const otherScope = verifiedTestScope({ ...scope, legalEntityId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
        for (const [principal, revision] of [
          [otherScope, testCompositionRevision],
          [{ ...scope }, testCompositionRevision],
          [scope, 'b'.repeat(64)],
          [scope, undefined],
        ] as const) {
          expect(yield* evaluateCurrentPricingAlternatives([purchase], transaction, principal, revision)).toEqual({
            kind: 'unavailable',
          });
        }
      }),
    ),
  );

  suite.effect(
    'two independent six-unit choices never receive the ten-unit tier of a joint purchase',
    () => compareTiers,
  );
});
