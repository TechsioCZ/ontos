import { PricingPurchaseContextVerificationRequestSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { ReadOwnerTransaction } from '@app/core-runtime';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import {
  PricingCommercialFeeCalculationInputSchema,
  pricingCommercialFeeCurrentSetPredicateRef,
} from '@app/pricing-contracts/domain/commercial-fee';
import { PriceGroupAssignmentResolutionResponseSchema } from '@app/pricing-contracts/domain/price-group-interpretation';
import { QuantityTierSelectionInputSchema } from '@app/pricing-contracts/domain/quantity-tier';
import { PricingLineSchema } from '@app/pricing-contracts/pricing-decision';
import { performance } from 'node:perf_hooks';

import { NodeCrypto } from '@effect/platform-node';
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Redacted, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import { makeCatalogQuantityBasisCompatibilityPort } from '../../src/integrations/catalog-quantity-basis-compatibility.ts';
import { resolveAlternativeAssignments } from '../../src/integrations/commerce-price-group-resolution.ts';
import { alternativeCurrencyReads } from '../../src/integrations/current-pricing-decision-owner-state.ts';
import { makeCurrentPricingDecisionExternalOwnerEvidenceLivePort } from '../../src/integrations/current-pricing-decision-external-owner-evidence-live.ts';
import {
  makePricingCurrentDecisionCatalogOwnerFinalFenceGateway,
  makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway,
  makePricingCurrentDecisionMarketOwnerFinalFenceGateway,
} from '../../src/integrations/current-pricing-decision-owner-final-fence.ts';
import {
  makeCurrentPricingDecisionAttemptSource,
  makeCurrentPricingDecisionWholeComposition,
} from '../../src/integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import {
  PricingCatalogMaterialEvidenceFenceGateway,
  PricingCustomerContextMaterialEvidenceFenceGateway,
  PricingMarketMaterialEvidenceFenceGateway,
  PricingOwnerMaterialEvidenceFenceGatewayUnavailable,
  PricingPromotionMaterialEvidenceFenceGateway,
  pricingOrdinaryCurrentPublicationLive,
} from '../../src/integrations/material-evidence-owner-final-fence.ts';
import type { PricingOwnerMaterialEvidenceFenceGateway } from '../../src/integrations/material-evidence-owner-final-fence.ts';
import {
  makeCurrentPricingAlternativesEvaluator,
  prepareCurrentPricingAlternatives,
} from '../../src/services/current-pricing-alternatives.service.ts';
import {
  CurrentPricingDecisionEvaluationFactory,
  currentPricingDecisionEvaluationFactoryLive,
} from '../../src/services/current-pricing-decision-evaluation.service.ts';
import { CurrentPricingDecisionCustomerContextGatewayIssuer } from '../../src/services/current-pricing-decision-subject-authority.service.ts';
import { makeCurrentPricingDecisionWholeEvaluationService } from '../../src/services/current-pricing-decision-whole-evaluation.service.ts';
import { makeExactPriceResolutionService } from '../../src/services/exact-price-resolution.service.ts';
import { makePricingExternalOwnerEvidenceValidationService } from '../../src/services/external-owner-evidence-validation.service.ts';
import { makePriceGroupInterpretationService } from '../../src/services/price-group-interpretation.service.ts';
import { testCompositionRevision } from '../support/owner-gateway-connection.fixture.ts';
import { execution, scope, sellingLegalEntityId } from './support/alternatives-execution.fixture.ts';
import {
  composition,
  countingOwners,
  evidenceBinding,
  evidenceOwners,
  instantNow,
  noOwner,
  verifiedPurchaseContext,
} from './support/counting-owners.fixture.ts';
import type { Composition, OwnerCall, Owners } from './support/counting-owners.fixture.ts';
import { authorizationSetFor, makeIssue779PreRoundScenario } from './support/issue-779-line-value.fixture.ts';
import { unitPriceCalculationAttempt, unitPriceFixtureEffectiveAt } from './support/unit-price-calculation.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const start = DateTime.makeUnsafe(unitPriceFixtureEffectiveAt).pipe(DateTime.toEpochMillis);
const unpricedVariantId = '33333333-3333-4333-8333-333333333334';
const decodeVerification = Schema.decodeUnknownSync(
  Schema.fromJsonString(PricingPurchaseContextVerificationRequestSchema),
);
const tierInputJson = Schema.fromJsonString(QuantityTierSelectionInputSchema);
const unexpected = () => Effect.die('Not asked in this Read');

const internalAuthority = (name: string, ownerRevision: string, predicateRef: string) =>
  instantNow.pipe(
    Effect.map((observedAt) => ({
      generation: 1,
      observedAt,
      ownerRevision,
      ownerRootRef: `${name}-root:waves`,
      predicateRef,
      verificationRef: `${name}-proof:waves`,
    })),
  );

const evidencePort = (owners: Owners, snapshot: Composition) =>
  makeCurrentPricingDecisionExternalOwnerEvidenceLivePort(evidenceBinding(snapshot, scope, sellingLegalEntityId), {
    ...evidenceOwners(owners, snapshot),
    validation: makePricingExternalOwnerEvidenceValidationService(),
  });

/** One question put to an owner, or one phase of Pricing's own fence, in order, and the wave it belongs to. */
interface PacedCall {
  readonly call: OwnerCall | 'pricing-confirm' | 'pricing-verify';
  readonly wave: number;
}

/**
 * Releases owner answers one wave at a time: a wave is everything the Read asks before it can go no further without
 * an answer. So the number of waves is the number of owner answers the Read must wait for one after another.
 */
const pacedWaves = (waveMs: number) => {
  const log: PacedCall[] = [];
  let waiting: Deferred.Deferred<boolean>[] = [];
  let wave = 1;
  const note = (call: PacedCall['call']) => {
    log.push({ call, wave });
  };
  const pace = (call: OwnerCall) =>
    Effect.gen(function* awaitWave() {
      const answered = yield* Deferred.make<boolean>();
      note(call);
      waiting.push(answered);
      yield* Deferred.await(answered);
    });
  const drive = <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.gen(function* releaseWaves() {
      const reading = yield* Effect.forkChild(read);
      while (reading.pollUnsafe() === undefined) {
        // Everything that needs no owner settles first. A slow machine may need any time for it, so a wave ends only
        // once the event loop had nothing to do.
        let settled = false;
        while (!settled) {
          const asked = waiting.length;
          const before = performance.eventLoopUtilization();
          yield* TestClock.withLive(Effect.sleep('5 millis'));
          const idle = performance.eventLoopUtilization(before).utilization < 0.5;
          settled = reading.pollUnsafe() !== undefined || (idle && asked > 0 && asked === waiting.length);
        }
        const answering = waiting;
        waiting = [];
        wave += 1;
        yield* TestClock.adjust(waveMs);
        yield* Effect.forEach(answering, (answered) => Deferred.succeed(answered, true), { discard: true });
      }
      return yield* Fiber.join(reading);
    });
  return { drive, log, note, pace };
};

// Pricing's own state answers from fixtures; opening an owner transaction is unexpected.
const noOwnerTransaction: ReadOwnerTransaction = () => Effect.die('No Pricing statement is expected');

/**
 * A whole alternatives Read as production composes it: the real evaluator, attempt source, composition, evidence
 * reader and both fences. Only owners answer from fixtures, and Pricing's own statements answer at once.
 */
const readAlternatives = Effect.fn('test.readAlternatives')(function* readAlternatives({
  absent = [],
  priced,
  refusedVerification,
}: {
  readonly absent?: readonly string[];
  readonly priced: readonly string[];
  /** Which verification of Pricing's own fence is refused, counted from one. */
  readonly refusedVerification?: number;
}) {
  yield* TestClock.setTime(start);
  const fixtures = yield* Effect.forEach([...priced, ...absent], (occurrenceId) =>
    unitPriceCalculationAttempt({ occurrenceId, priceAmount: '100', quantity: '1' }),
  );
  const [first] = fixtures;
  assert(first !== undefined && 'usedPrice' in first.exactPrice.path);
  assert(first.quantityBasis.outcome === 'NO_CONVERSION_REQUIRED');
  assert(first.tierSelection.outcome === 'BASE_PRICE_RETAINED');
  const { usedPrice } = first.exactPrice.path;
  const { currencySupport } = first.exactPrice;
  const tierInput = yield* Schema.encodeEffect(tierInputJson)(first.tierSelection.evidence.input);
  const { preRound } = yield* makeIssue779PreRoundScenario({ occurrenceId: 'context' });
  const { purchasingContext } = preRound.decision;
  const lineCodec = Schema.fromJsonString(PricingLineSchema);
  const purchases = yield* Effect.forEach(
    fixtures,
    ({ line }) =>
      Effect.gen(function* purchase() {
        const encoded = yield* Schema.encodeEffect(lineCodec)(line);
        const offered = absent.includes(line.occurrenceId)
          ? encoded
              .replaceAll(line.catalog.completeness.scope.predicateRef, `catalog-predicate:${line.occurrenceId}`)
              .replaceAll(line.catalog.selection.variantRef.resourceId, unpricedVariantId)
          : encoded;
        return yield* Schema.decodeEffect(CurrentPricingDecisionRequestSchema)({
          decision: {
            commercialScope: preRound.decision.commercialScope,
            currencyCode: 'CZK',
            lines: [yield* Schema.decodeEffect(lineCodec)(offered)],
            monetaryBoundary: 'PRE_TAX',
            operationTime: unitPriceFixtureEffectiveAt,
            purchasingContext,
            tenantId: scope.tenantId,
          },
          subject: purchasingContext.subject,
        });
      }),
    { concurrency: 1 },
  );
  const [reference] = purchases;
  assert(reference !== undefined);
  const paced = pacedWaves(100);
  const owners = countingOwners(
    {
      compatibility: first.quantityBasis.evidence,
      purchaseContextEvidence: yield* verifiedPurchaseContext(reference.decision, scope.principalId),
      resolution: { _tag: 'NONE' },
    },
    paced.pace,
  );

  let currencyReads = 0;
  const loadCurrencySupport = () =>
    instantNow.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          currencyReads += 1;
        }),
      ),
      Effect.map((observedAt) => ({
        _tag: 'current' as const,
        current: {
          ...currencySupport,
          completenessEvidence: { ...currencySupport.completenessEvidence, observedAt },
          currentnessEvidence: { ...currencySupport.currentnessEvidence, observedAt, revalidatedAt: observedAt },
          observedAt,
          predicateRef: currencySupport.completenessEvidence.scope.predicateRef,
        },
      })),
    );
  const currency = alternativeCurrencyReads(loadCurrencySupport, scope, testCompositionRevision);
  const priceEvidence = instantNow.pipe(Effect.map((observedAt) => ({ ...usedPrice.evidence, observedAt })));
  const isAbsent = (key: typeof usedPrice.request.exactKey) =>
    key.catalogSelection.variantRef.resourceId === unpricedVariantId;
  const attemptSource = makeCurrentPricingDecisionAttemptSource({
    catalogQuantity: makeCatalogQuantityBasisCompatibilityPort({
      acquire: owners.acquire,
      context: {
        compositionRevision: testCompositionRevision,
        legalEntityId: sellingLegalEntityId,
        requestCorrelation: scope.correlationId,
        scope,
        tenantId: scope.tenantId,
      },
      execute: owners.quantity,
    }),
    exactPrice: makeExactPriceResolutionService({
      loadCurrencySupport: currency.recheck,
      lookupExact: (request) =>
        priceEvidence.pipe(
          Effect.map((evidence) =>
            isAbsent(request.exactKey)
              ? { _tag: 'ABSENT' as const, evidence, request }
              : { ...usedPrice, evidence, request },
          ),
        ),
    }),
    interpreter: makePriceGroupInterpretationService({
      commerce: resolveAlternativeAssignments({
        resolve: ({ request }) =>
          owners
            .priceGroup(request)
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(PriceGroupAssignmentResolutionResponseSchema)),
              Effect.orDie,
            ),
      }),
      compatibility: { validate: unexpected },
    }),
    loadCurrencySupport: currency.initial,
    priceCandidateSets: {
      readExactCandidateSet: (query) =>
        priceEvidence.pipe(
          Effect.map((lookupEvidence) => ({
            authority: {
              generation: 1,
              kind: 'PERSISTENT' as const,
              observedAt: lookupEvidence.observedAt,
              ownerRevision: lookupEvidence.ownerRevision,
              ownerRootRef: 'price-set:waves',
              predicateRef: `price-predicate:waves:${isAbsent(query.exactKey) ? 'absent' : 'priced'}`,
              verificationRef: `price-proof:waves:${isAbsent(query.exactKey) ? 'absent' : 'priced'}`,
            },
            candidateSet: {
              ...query,
              candidates: isAbsent(query.exactKey)
                ? []
                : [
                    {
                      effectivePeriod: { effectiveFrom: usedPrice.priceRevision.effectiveFrom, effectiveTo: null },
                      exactKey: query.exactKey,
                      priceRef: usedPrice.priceRef,
                      priceRevision: usedPrice.priceRevision,
                      priceScheduleRevisionId: '77777777-7777-4777-8777-777777777790',
                      provenanceRefs: ['price-source:waves'],
                      scheduleRevision: 1,
                    },
                  ],
            },
            factProofs: isAbsent(query.exactKey)
              ? []
              : [
                  {
                    factRef: usedPrice.priceRef.resourceId,
                    factRevisionRef: usedPrice.priceRevision.revisionId,
                    verificationRef: 'price-proof:waves:priced',
                  },
                ],
            lookupEvidence,
            outcome: 'EXACT_PRICE_CANDIDATE_SET_CURRENT' as const,
          })),
        ),
    },
  });
  const snapshot = yield* composition;
  let verifications = 0;
  const pricingOwner: PricingOwnerMaterialEvidenceFenceGateway = {
    confirmObservedGenerationsThrough: ({ observations }) =>
      instantNow.pipe(
        Effect.map((verifiedThrough) => {
          paced.note('pricing-confirm');
          return { confirmations: observations, verifiedThrough };
        }),
      ),
    verifyOpaqueProofsAgainstCurrentState: ({ sources }) =>
      Effect.gen(function* verifyPricing() {
        paced.note('pricing-verify');
        verifications += 1;
        if (verifications === refusedVerification) {
          return yield* new PricingOwnerMaterialEvidenceFenceGatewayUnavailable({
            ownerModuleId: 'commerce.pricing',
            reason: 'Refused once',
            retryable: true,
          });
        }
        const completedAt = yield* instantNow;
        return {
          completedAt,
          observations: sources.map((source) => ({
            ...source,
            currentInvalidationGenerationRef: '1',
            currentOwnerSetRevisionRef: source.ownerSetRevisionRef,
            evidenceInvalidationGenerationRef: '1',
            observedAt: completedAt,
          })),
        };
      }),
  };
  const whole = makeCurrentPricingDecisionWholeEvaluationService({
    attemptSource,
    composition: makeCurrentPricingDecisionWholeComposition(),
    discountReader: { loadCurrent: () => Effect.succeed({ applicabilityInputs: [], currentSets: [] }) },
    externalOwnerEvidence: evidencePort(owners, snapshot),
    feeReader: {
      loadCurrent: ({ decision }, _attempt, unit) =>
        Effect.gen(function* noFees() {
          assert('usedPrice' in unit.input.exactPrice.path);
          const { line } = unit.input;
          const target = { variantRef: line.catalog.selection.variantRef };
          const { commercialScope } = decision;
          const predicateRef = pricingCommercialFeeCurrentSetPredicateRef({
            commercialScope,
            currencyCode: 'CZK',
            target,
          });
          const authority = yield* internalAuthority('fee', 'fee-set:waves', predicateRef);
          const { observedAt, ownerRevision } = authority;
          const input = yield* Schema.decodeUnknownEffect(PricingCommercialFeeCalculationInputSchema)({
            baseLineValue: unit.baseLineValue,
            currencySupport: unit.input.exactPrice.currencySupport,
            decision,
            feeSet: {
              commercialScope,
              completenessEvidence: {
                observedAt,
                ownerRevision,
                scope: { kind: 'EXACT_PREDICATE', predicateRef },
              },
              currencyCode: 'CZK',
              currentnessEvidence: {
                observedAt,
                ownerRevision,
                predicateRef,
                revalidatedAt: observedAt,
                verificationMode: 'OWNER_CURRENT_SET_REVALIDATED',
              },
              fees: [],
              observedAt,
              target,
            },
            occurrenceId: line.occurrenceId,
            pricePath: {
              priceRef: usedPrice.priceRef,
              priceRevisionId: usedPrice.priceRevision.revisionId,
              source: 'NO_GROUP_PRICE',
            },
          });
          return { authority, factProofs: [], input };
        }).pipe(Effect.orDie),
    },
    floorReader: {
      loadCurrent: (_request, _attempt, raw) =>
        Effect.forEach(
          raw.lines,
          (line) =>
            internalAuthority('floor', 'floor-set:waves', 'floor-predicate:waves').pipe(
              Effect.map((authority) => ({
                authority,
                authorizationSet: authorizationSetFor(line, { authorizations: [] }),
                factProofs: [],
                occurrenceId: line.occurrenceId,
              })),
            ),
          { concurrency: 1 },
        ),
    },
    tierReader: {
      loadCurrent: () =>
        Effect.gen(function* noTiers() {
          const input = yield* Schema.decodeEffect(tierInputJson)(
            tierInput.replaceAll('2026-09-28T12:00:00.100Z', yield* instantNow),
          ).pipe(Effect.orDie);
          return { authority: input.tierSet.authority, request: { input, outcome: 'TIER_SET_CURRENT' as const } };
        }),
    },
  });

  // Customer Context answers the first question over HTTP; the wave belongs to its credential.
  let contextObservedAt = unitPriceFixtureEffectiveAt;
  const issuer = CurrentPricingDecisionCustomerContextGatewayIssuer.of({
    issue: () =>
      owners.ask('purchase-context').pipe(
        Effect.map((observedAt) => {
          contextObservedAt = observedAt;
          return { baseUrl: new URL('https://owner.example.test'), credential: Redacted.make('Bearer grant') };
        }),
      ),
  });
  const answerContext: typeof globalThis.fetch = (_input, init) => {
    const body = init?.body;
    const request = decodeVerification(ArrayBuffer.isView(body) ? new TextDecoder().decode(body) : body);
    return Promise.resolve(Response.json(owners.purchaseContextAnswer(request, contextObservedAt)));
  };
  const gateways = Layer.mergeAll(
    pricingOrdinaryCurrentPublicationLive,
    Layer.succeed(
      PricingCatalogMaterialEvidenceFenceGateway,
      makePricingCurrentDecisionCatalogOwnerFinalFenceGateway(owners),
    ),
    Layer.succeed(
      PricingCustomerContextMaterialEvidenceFenceGateway,
      makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway({
        acquire: owners.acquire,
        execute: owners.priceGroup,
        executePurchaseContext: owners.purchaseContext,
      }),
    ),
    Layer.succeed(
      PricingMarketMaterialEvidenceFenceGateway,
      makePricingCurrentDecisionMarketOwnerFinalFenceGateway({ acquire: owners.acquire, execute: owners.market }),
    ),
    Layer.succeed(PricingPromotionMaterialEvidenceFenceGateway, noOwner),
  );
  const { make, makeScoped } = yield* Layer.build(
    currentPricingDecisionEvaluationFactoryLive.pipe(Layer.provide(gateways)),
  ).pipe(Effect.map(Context.get(CurrentPricingDecisionEvaluationFactory)));
  assert(makeScoped !== undefined);
  const evaluate = makeCurrentPricingAlternativesEvaluator(
    () => Effect.succeed(whole),
    () => pricingOwner,
  );
  const result = yield* paced.drive(
    prepareCurrentPricingAlternatives(purchases, scope, testCompositionRevision).pipe(
      Effect.flatMap((prepared) => evaluate(prepared, noOwnerTransaction, scope)),
      // Which owner operations are installed is another test's subject.
      Effect.provideService(CurrentPricingDecisionEvaluationFactory, {
        make,
        makeScoped: (source, pricing, revision, principal) => makeScoped(source, pricing, revision, principal),
      }),
      Effect.provideService(CurrentPricingDecisionCustomerContextGatewayIssuer, issuer),
      Effect.provideService(FetchHttpClient.Fetch, answerContext),
    ),
  );
  return { calls: paced.log, currencyReads, result };
});

const services = Layer.mergeAll(NodeCrypto.layer, pricingOrdinaryCurrentPublicationLive);
type ReadOptions = Parameters<typeof readAlternatives>[0];

/** What each wave asked, by question. */
const byWave = (calls: readonly PacedCall[]) => {
  const waves: Partial<Record<PacedCall['call'], number>>[] = [];
  for (const { call, wave } of calls) {
    const asked = waves[wave - 1] ?? {};
    waves[wave - 1] = asked;
    asked[call] = (asked[call] ?? 0) + 1;
  }
  return waves;
};

const scenario = (options: ReadOptions, judge: (read: Effect.Success<ReturnType<typeof readAlternatives>>) => void) =>
  withModuleOperationExecution(execution, readAlternatives(options).pipe(Effect.map(judge)));

const lastOf = (calls: readonly PacedCall[], call: PacedCall['call']) =>
  calls.findLastIndex((asked) => asked.call === call);

it.layer(services)('owner waves of one alternatives Read', (suite) => {
  // Before the owners were asked beside the calculation, and absences beside the price fences, this Read waited for
  // nine answers one after another. Before Catalog took the questions of one step together, it was called 22 times here
  // and all owners 34 times.
  suite.effect('answers three prices and one absence after five waves, with both fences for every price', () =>
    scenario({ absent: ['D'], priced: ['A', 'B', 'C'] }, ({ calls, currencyReads, result }) => {
      // Initial proof and fresh exact lookup, then both again for the absence replay.
      expect(currencyReads).toBe(4);
      assert(result.kind === 'verified');
      expect(result.prices.map(({ amount, occurrenceId }) => [occurrenceId, amount])).toEqual([
        ['A', '100'],
        ['B', '100'],
        ['C', '100'],
      ]);
      expect(result.noApplicablePrice.map(({ occurrenceId }) => occurrenceId)).toEqual(['D']);
      expect(byWave(calls)).toEqual([
        { 'purchase-context': 1 },
        { equivalence: 1, 'price-group': 1 },
        // The first attempts ask their quantities in one call, the evidence of the prices in another.
        { market: 1, 'price-group': 1, quantity: 2 },
        // Every price is verified, and D is proven absent again.
        { equivalence: 1, market: 1, 'price-group': 2, 'purchase-context': 1, quantity: 1 },
        // Pricing verifies last; then every owner confirms, and D's subject with them.
        { equivalence: 1, market: 1, 'price-group': 1, 'pricing-verify': 3, 'purchase-context': 2, quantity: 1 },
        { 'pricing-confirm': 3 },
      ]);
      expect(calls.filter(({ call }) => call === 'equivalence' || call === 'quantity')).toHaveLength(7);
      expect(calls.filter(({ call }) => !call.startsWith('pricing-'))).toHaveLength(19);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('asks a set without any price for no price evidence and no fence', () =>
    scenario({ absent: ['D', 'E'], priced: [] }, ({ calls, result }) => {
      assert(result.kind === 'verified');
      expect(result.prices).toEqual([]);
      expect(result.noApplicablePrice.map(({ occurrenceId }) => occurrenceId)).toEqual(['D', 'E']);
      expect(byWave(calls)).toEqual([
        { 'purchase-context': 1 },
        { equivalence: 1, 'price-group': 1 },
        { 'purchase-context': 1 },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('proves an absence and its subject again when a repeated price moves the cut past them', () =>
    scenario({ absent: ['D'], priced: ['A', 'B'], refusedVerification: 1 }, ({ calls, result }) => {
      assert(result.kind === 'verified');
      const [absent] = result.noApplicablePrice;
      assert(absent !== undefined);
      expect(result.prices.map(({ occurrenceId }) => occurrenceId)).toEqual(['A', 'B']);
      const cut = result.prices
        .map(({ observedAt }) => observedAt)
        .toSorted()
        .at(-1);
      assert(cut !== undefined);
      expect(new Set(result.prices.map(({ observedAt }) => observedAt)).size).toBe(2);
      expect(absent.observedAt >= cut).toBe(true);
      // The subject is confirmed after everything it covers, and nothing is asked after it.
      expect(lastOf(calls, 'purchase-context')).toBe(calls.length - 1);
      expect(calls.at(-1)?.wave).toBeGreaterThan(calls[lastOf(calls, 'price-group')]?.wave ?? Infinity);
      // A is verified again after the refusal; then both fences, which began before the moved cut, repeat in full.
      expect(calls.filter(({ call }) => call === 'pricing-verify')).toHaveLength(5);
      expect(calls.filter(({ call }) => call === 'pricing-confirm')).toHaveLength(4);
    }).pipe(withStandInDatabaseClock),
  );
});
