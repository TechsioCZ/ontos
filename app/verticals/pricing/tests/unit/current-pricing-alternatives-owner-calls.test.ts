import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { PRICING_CZK_PUBLICATION_PROFILE_VERSION } from '@app/pricing-contracts/domain/exact-decimal';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import { makeCurrentPricingDecisionExternalOwnerEvidenceLivePort } from '../../src/integrations/current-pricing-decision-external-owner-evidence-live.ts';
import {
  makePricingCurrentDecisionCatalogOwnerFinalFenceGateway,
  makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway,
  makePricingCurrentDecisionMarketOwnerFinalFenceGateway,
} from '../../src/integrations/current-pricing-decision-owner-final-fence.ts';
import { makePricingMaterialEvidenceOwnerFinalFenceFromGateways } from '../../src/integrations/material-evidence-owner-final-fence.ts';
import { openFenceOwnerReads } from '../../src/integrations/shared-owner-read.ts';
import { calculatePricingCommercialTotals } from '../../src/services/commercial-totals.service.ts';
import { makePricingExternalOwnerEvidenceValidationService } from '../../src/services/external-owner-evidence-validation.service.ts';
import { publishPricingLineValues } from '../../src/services/line-value-publication.service.ts';
import { testCompositionRevision, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import {
  composition,
  countingOwners,
  evidenceBinding,
  evidenceOwners,
  expectationOf,
  noOwner,
  verifiedPurchaseContext,
} from './support/counting-owners.fixture.ts';
import type { Owners } from './support/counting-owners.fixture.ts';
import { afterCalculation } from './support/external-owner-evidence.fixture.ts';
import { candidateRef, makeIssue779PreRoundScenario } from './support/issue-779-line-value.fixture.ts';
import { makeIssue788Attempt, makeIssue788MaterialEvidence } from './support/issue-788-confirmation.fixture.ts';
import { unitPriceFixtureEffectiveAt, unitPriceFixtureTenantId } from './support/unit-price-calculation.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const evidencePort = (
  owners: Owners,
  snapshot: Parameters<typeof evidenceBinding>[0],
  scope: Parameters<typeof evidenceBinding>[1],
  legalEntityId: string,
) =>
  makeCurrentPricingDecisionExternalOwnerEvidenceLivePort(evidenceBinding(snapshot, scope, legalEntityId), {
    ...evidenceOwners(owners, snapshot),
    validation: makePricingExternalOwnerEvidenceValidationService(),
  });

const sellingLegalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const principalId = Schema.decodeSync(PrincipalIdSchema)('77777777-7777-4777-8777-777777777777');
const scope = verifiedTestScope({
  correlationId: 'alternatives:owner-calls',
  legalEntityId: sellingLegalEntityId,
  principalId,
  tenantId: unitPriceFixtureTenantId,
});
const start = DateTime.makeUnsafe(unitPriceFixtureEffectiveAt).pipe(DateTime.toEpochMillis);

/** One priced alternative with the exact owner material its evidence is asked about. */
const alternative = Effect.fn('test.pricedAlternative')(function* alternative(occurrenceId: string) {
  const { fixture, preRound } = yield* makeIssue779PreRoundScenario({ occurrenceId });
  const { quantityBasis } = fixture.unitPrice.input;
  assert(quantityBasis.outcome === 'NO_CONVERSION_REQUIRED');
  const input = {
    candidateRef,
    decision: preRound.decision,
    // Promotion is not installed here, so its owner has nothing to be asked.
    preRound: {
      ...preRound,
      rawComposition: { ...preRound.rawComposition, promotionComposition: { kind: 'PROMOTION_NOT_SELECTED' as const } },
    },
  };
  const published = yield* publishPricingLineValues({
    ...input,
    preRound,
    publicationProfileVersion: PRICING_CZK_PUBLICATION_PROFILE_VERSION,
  });
  assert(published.outcome === 'LINE_VALUES_PUBLISHED');
  const total = yield* calculatePricingCommercialTotals({
    ...input,
    preRound,
    publishedLines: published.publishedLines,
  });
  assert(total.outcome === 'COMMERCIAL_TOTAL_READY');
  const commercialTotal = { ...total, sourceEvidence: { ...total.sourceEvidence, preRound: input.preRound } };
  const { decision } = commercialTotal;
  const { purchasingContext } = decision;
  const purchaseContextEvidence = yield* verifiedPurchaseContext(decision, principalId);
  const attempt = makeIssue788Attempt(total, makeIssue788MaterialEvidence(total));
  return {
    compatibility: quantityBasis.evidence,
    input: {
      attempt: { ...attempt, snapshot: { ...attempt.snapshot, decision, requestedAt: decision.operationTime } },
      commercialTotal,
      purchaseContextEvidence,
      request: yield* Schema.decodeEffect(CurrentPricingDecisionRequestSchema)({
        decision,
        subject: purchasingContext.subject,
      }),
    },
  };
});
type Alternative = Effect.Success<ReturnType<typeof alternative>>;

const ownersOf = ([first]: readonly Alternative[]) => {
  assert(first !== undefined);
  const { path } =
    first.input.commercialTotal.sourceEvidence.preRound.rawComposition.lines[0]?.unitPriceCalculation.input
      .exactPrice ?? assert.fail('The fixture prices one line');
  const assignment = 'interpretation' in path.resolutionInput ? path.resolutionInput.interpretation : undefined;
  assert(assignment !== undefined && 'assignmentResolution' in assignment);
  return countingOwners({
    compatibility: first.compatibility,
    purchaseContextEvidence: first.input.purchaseContextEvidence,
    resolution: assignment.assignmentResolution,
  });
};

/** Evidence and both fence phases of every alternative, asked together or, as before, each for itself. */
const evaluate = Effect.fn('test.evaluateOwnerCalls')(function* evaluate(
  alternatives: readonly Alternative[],
  together: boolean,
) {
  const owners = ownersOf(alternatives);
  const snapshot = yield* composition;
  const port = evidencePort(owners, snapshot, scope, sellingLegalEntityId);
  const evidence = yield* Effect.forEach(
    alternatives,
    ({ input }) =>
      (together ? port : evidencePort(owners, snapshot, scope, sellingLegalEntityId)).loadFresh(
        afterCalculation(input),
      ),
    { concurrency: 3 },
  );
  const evidenceCalls = owners.asked();
  let phases = 0;
  const makeFence = () =>
    makePricingMaterialEvidenceOwnerFinalFenceFromGateways(
      {
        'commerce.catalog': makePricingCurrentDecisionCatalogOwnerFinalFenceGateway(owners),
        'commerce.customer-context': makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway({
          acquire: owners.acquire,
          execute: owners.priceGroup,
          executePurchaseContext: owners.purchaseContext,
        }),
        'commerce.market-catalog': makePricingCurrentDecisionMarketOwnerFinalFenceGateway({
          acquire: owners.acquire,
          execute: owners.market,
        }),
        'commerce.pricing': noOwner,
        'commerce.promotion': {
          ...noOwner,
          confirmObservedGenerationsThrough: (request) => {
            phases += 1;
            return noOwner.confirmObservedGenerationsThrough(request);
          },
        },
      },
      testCompositionRevision,
    );
  const fence = makeFence();
  const fenced = yield* Effect.forEach(
    evidence,
    ({ fenceSources, retained }) =>
      (together ? fence : makeFence()).verifyImmediatelyBeforePublication({
        candidateRef,
        scope,
        sources: fenceSources.flatMap(expectationOf),
        verificationRequest: {
          candidateRef,
          decision: retained.decision,
          effectiveAt: retained.decision.operationTime,
          evaluatedAt: retained.validatedAt,
          requestedAt: retained.requestedAt,
          sources: fenceSources,
          subject: retained.subject,
        },
      }),
    { concurrency: 3 },
  );
  expect(phases).toBe(alternatives.length);
  return { answers: { evidence, fenced }, evidenceCalls, fenceCalls: owners.asked() };
});

const total = ({ equivalence, market, priceGroup, purchaseContext, quantity }: ReturnType<Owners['asked']>) =>
  equivalence + market + priceGroup + purchaseContext + quantity;

it.effect('calls each owner operation once per phase for three alternatives, with equal answers', () =>
  Effect.gen(function* countsOwnerCalls() {
    yield* TestClock.setTime(start);
    const alternatives = [yield* alternative('A'), yield* alternative('B'), yield* alternative('C')];
    const separate = yield* evaluate(alternatives, false);
    const together = yield* evaluate(alternatives, true);
    expect(together.answers).toEqual(separate.answers);

    expect(separate.evidenceCalls).toEqual({
      credentials: 12,
      equivalence: 3,
      market: 3,
      priceGroup: 3,
      purchaseContext: 0,
      quantity: 3,
    });
    expect(together.evidenceCalls).toEqual({
      credentials: 4,
      equivalence: 1,
      market: 1,
      priceGroup: 1,
      purchaseContext: 0,
      quantity: 1,
    });
    // Both phases are asked in full: every owner is called once for each question in each.
    expect(separate.fenceCalls).toEqual({
      credentials: 30,
      equivalence: 6,
      market: 6,
      priceGroup: 6,
      purchaseContext: 6,
      quantity: 6,
    });
    expect(together.fenceCalls).toEqual({
      credentials: 10,
      equivalence: 2,
      market: 2,
      priceGroup: 2,
      purchaseContext: 2,
      quantity: 2,
    });
    expect([separate, together].map((run) => total(run.evidenceCalls) + total(run.fenceCalls))).toEqual([42, 14]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('closes the owner evidence at one instant after the calculation, however early the owners answered', () =>
  Effect.gen(function* closesAfterCalculation() {
    yield* TestClock.setTime(start);
    const { input, ...rest } = yield* alternative('A');
    const owners = ownersOf([{ input, ...rest }]);
    const port = evidencePort(owners, yield* composition, scope, sellingLegalEntityId);
    const ready = afterCalculation(input);
    const calculated = yield* Deferred.make<Effect.Success<typeof ready.calculated>>();
    const reading = yield* Effect.forkChild(port.loadFresh({ ...ready, calculated: Deferred.await(calculated) }));
    yield* Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true });
    // Every owner has answered; the snapshot waits.
    expect(owners.asked()).toMatchObject({ equivalence: 1, market: 1, priceGroup: 1, quantity: 1 });
    expect(reading.pollUnsafe()).toBeUndefined();
    yield* TestClock.setTime(start + 250);
    yield* Deferred.succeed(calculated, yield* ready.calculated);
    const { retained } = yield* Fiber.join(reading);
    expect(retained.validatedAt).toBe(DateTime.formatIso(DateTime.makeUnsafe(start + 250)));
    expect(owners.asked()).toMatchObject({ equivalence: 0, market: 0, priceGroup: 0, quantity: 0 });
  }).pipe(withStandInDatabaseClock),
);

it.effect('confirms the Market of each alternative through its own cut when the cuts differ', () =>
  Effect.gen(function* separateCuts() {
    yield* TestClock.setTime(start);
    const alternatives = [yield* alternative('A'), yield* alternative('B')];
    const owners = ownersOf(alternatives);
    const port = evidencePort(owners, yield* composition, scope, sellingLegalEntityId);
    const evidence = yield* Effect.forEach(alternatives, ({ input }) => port.loadFresh(afterCalculation(input)), {
      concurrency: 2,
    });
    owners.asked();
    yield* TestClock.setTime(start + 10);
    const market = makePricingCurrentDecisionMarketOwnerFinalFenceGateway({
      acquire: owners.acquire,
      execute: owners.market,
    });
    const ownerReads = openFenceOwnerReads();
    const confirm = (throughs: readonly number[]) =>
      Effect.forEach(
        throughs,
        (after, index) => {
          const typedSources = (evidence[index]?.fenceSources ?? []).filter(
            ({ verificationMaterial }) => verificationMaterial.kind === 'MARKET_CONTEXT_AUTHORITY',
          );
          return market.confirmObservedGenerationsThrough({
            candidateRef,
            compositionRevision: testCompositionRevision,
            observations: typedSources.flatMap(expectationOf).map((expected) => ({
              currentFacts: expected.currentFacts,
              currentInvalidationGenerationRef: '1',
              currentOwnerSetRevisionRef: expected.ownerSetRevisionRef,
              evidenceInvalidationGenerationRef: '1',
              evidenceVerificationRef: expected.evidenceVerificationRef,
              family: expected.family,
              observedAt: expected.evidenceObservedAt,
              ownerModuleId: expected.ownerModuleId,
              ownerRootRef: expected.ownerRootRef,
              predicateRef: expected.predicateRef,
              tenantId: expected.tenantId,
            })),
            ownerReads,
            scope,
            through: DateTime.formatIso(DateTime.makeUnsafe(start + after)),
            typedSources,
          });
        },
        { concurrency: 2 },
      );
    yield* confirm([5, 6]);
    expect(owners.asked().market).toBe(2);
    yield* confirm([6, 6]);
    expect(owners.asked().market).toBe(1);
  }).pipe(withStandInDatabaseClock),
);
