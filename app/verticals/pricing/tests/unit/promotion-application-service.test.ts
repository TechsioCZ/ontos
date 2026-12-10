/** Pricing x Promotion application set (#1808): applied once, attributed, current, never guessed. */
import { PricingPromotionCompositionReadySchema } from '@app/pricing-contracts/domain/promotion-composition';
import { composePricingDiscounts } from '../../src/services/discount-composition.service.ts';
import { composePricingDiscountFeeAllocations } from '../../src/services/discount-fee-allocation-composition.service.ts';
import {
  evaluatePricingPromotion,
  PRICING_PROMOTION_ISSUER_UNAVAILABLE,
  PricingPromotionOwnerEvidenceChanged,
  PricingPromotionUnavailable,
  PricingPromotionUnverifiable,
  unavailablePricingPromotionProof,
} from '../../src/services/promotion-application.service.ts';
import type { PricingPromotionOwnerPort } from '../../src/services/promotion-application.service.ts';
import { makePricingPromotionReplay } from '../../src/integrations/promotion-owner.ts';
import { Effect, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { ownerConnectionStub, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import { makeIssue779Scenario } from './support/issue-779-line-value.fixture.ts';
import {
  promotionOwnerFixture,
  PROMOTION_PROOF_ID,
  verifiedPromotionSet,
} from './support/promotion-application-set.fixture.ts';
import type { PromotionOwnerFixtureInput } from './support/promotion-application-set.fixture.ts';

const money = (amount: string) => ({ amount, currencyCode: 'CZK' });
const productApplicationId = '00000000-0000-4000-8000-000000000911';
const cartApplicationId = '00000000-0000-4000-8000-000000000912';
const applications: PromotionOwnerFixtureInput['applications'] = [
  {
    allocations: [{ amount: '10', occurrenceId: 'line-a' }],
    applicationId: productApplicationId,
    appliedBenefit: '10',
    layer: 'PRODUCT',
    promotionId: '00000000-0000-4000-8000-000000000921',
  },
  {
    allocations: [
      { amount: '9', occurrenceId: 'line-a' },
      { amount: '5', occurrenceId: 'line-b' },
    ],
    applicationId: cartApplicationId,
    appliedBenefit: '14',
    layer: 'CART',
    promotionId: '00000000-0000-4000-8000-000000000922',
  },
];

const twoLines = Effect.gen(function* twoLinePrecursor() {
  const noDiscount = { discounts: ['0', '0', '0'], feeAmount: '0' } as const;
  const a = yield* makeIssue779Scenario({ ...noDiscount, occurrenceId: 'line-a', priceAmount: '100' });
  const b = yield* makeIssue779Scenario({ ...noDiscount, occurrenceId: 'line-b', priceAmount: '50' });
  const decision = {
    ...a.compositionRequest.decision,
    lines: [...a.compositionRequest.decision.lines, ...b.compositionRequest.decision.lines],
  };
  const { request: first } = a.compositionRequest.discountComposition;
  const { request: second } = b.compositionRequest.discountComposition;
  const discountComposition = yield* composePricingDiscounts({
    ...first,
    candidates: second.candidates,
    decision,
    lineBases: [...first.lineBases, ...second.lineBases],
  });
  if (discountComposition.outcome !== 'DISCOUNT_COMPOSITION_READY') {
    return yield* Effect.die('Expected a ready two-line Discount composition');
  }
  const allocation = yield* composePricingDiscountFeeAllocations({
    discountComposition,
    feeResults: [...a.compositionRequest.feeResults, ...b.compositionRequest.feeResults].flatMap((fee) =>
      fee.outcome === 'COMMERCIAL_FEES_APPLIED' ? [{ ...fee, input: { ...fee.input, decision } }] : [],
    ),
    precision: {
      allocationScale: 18,
      amountPrecision: 76,
      contractVersion: 'pricing-allocation-v1',
      remainderRule: 'LARGEST_FRACTION_THEN_STABLE_OCCURRENCE_ID_ASC',
    },
    recipientClassifications: decision.lines.map(({ occurrenceId }) => ({
      occurrenceId,
      recipientKind: 'MERCHANDISE',
    })),
  });
  if (allocation.outcome !== 'ALLOCATION_COMPOSITION_READY') {
    return yield* Effect.die('Expected a ready two-line allocation');
  }
  return { allocation, candidate: { candidateRef: 'candidate:1808', decision } };
});

// After the fixture's Pricing operation time, so the owner verification is Current for it.
const evaluationTime = Date.parse('2026-12-01T00:00:00.000Z');
const evaluateWith = (owner: PricingPromotionOwnerPort) =>
  TestClock.setTime(evaluationTime).pipe(
    Effect.andThen(twoLines),
    Effect.flatMap((precursor) => evaluatePricingPromotion({ ...precursor, owner })),
  );

describe('Pricing applies the Promotion application set (#1808)', () => {
  it.effect('applies every application once and keeps each application attributable', () =>
    Effect.gen(function* appliesOnce() {
      const owner = promotionOwnerFixture({ applications });
      const first = yield* evaluateWith(owner);
      const retried = yield* evaluateWith(owner);

      expect(first.lines.map(({ rawPreTaxValue }) => rawPreTaxValue.amount)).toEqual(['81', '45']);
      expect(first.promotion).toMatchObject({ contribution: money('-24'), outcome: 'PROMOTION_APPLIED' });
      expect(first.promotion.applicationSet.applications.map(({ applicationId }) => applicationId)).toEqual([
        productApplicationId,
        cartApplicationId,
      ]);
      // A retry states the same Pricing basis, so the owner proof never becomes a second deduction.
      expect(retried.currentnessEvidence.pricingCompositionRef).toBe(first.currentnessEvidence.pricingCompositionRef);
      expect(retried.currentnessEvidence.pricingCompositionRevision).toBe(
        first.currentnessEvidence.pricingCompositionRevision,
      );
      expect(retried.lines).toEqual(first.lines);
    }),
  );

  it.effect('publishes no composition that deducts a line twice or drops an application', () =>
    Effect.gen(function* refusesTamperedComposition() {
      const composed = yield* evaluateWith(promotionOwnerFixture({ applications }));
      const accepts = Schema.is(PricingPromotionCompositionReadySchema);
      const { promotion } = composed;
      expect(promotion.outcome).toBe('PROMOTION_APPLIED');

      expect(accepts(composed)).toBe(true);
      expect(
        accepts({
          ...composed,
          lines: composed.lines.map((line) => ({ ...line, rawPreTaxValue: line.prePromotionValue })),
        }),
      ).toBe(false);
      expect(accepts({ ...composed, promotion: { ...promotion, contribution: money('-48') } })).toBe(false);
      expect(
        accepts({
          ...composed,
          promotion: {
            ...promotion,
            applicationSet: {
              ...promotion.applicationSet,
              applications: promotion.applicationSet.applications.slice(0, 1),
            },
          },
        }),
      ).toBe(false);
    }),
  );

  it.effect('keeps a proven empty set NOT_APPLICABLE with unchanged line values', () =>
    Effect.gen(function* provenNone() {
      const composed = yield* evaluateWith(promotionOwnerFixture({ applications: [] }));

      expect(composed.promotion.outcome).toBe('PROMOTION_NOT_APPLICABLE');
      expect(composed.lines.map(({ rawPreTaxValue }) => rawPreTaxValue.amount)).toEqual(['100', '50']);
      expect(composed.lines.every(({ promotionAllocation }) => promotionAllocation === undefined)).toBe(true);
    }),
  );

  it.effect('refuses a GROSS answer instead of treating it as NET', () =>
    Effect.gen(function* refusesGross() {
      const failure = yield* evaluateWith(
        promotionOwnerFixture({ applications, basisMode: 'GROSS_TAX_INCLUSIVE' }),
      ).pipe(Effect.flip);

      expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
    }),
  );

  it.effect('refuses an answer for another proof', () =>
    Effect.gen(function* refusesForeignProof() {
      const owner = promotionOwnerFixture({ applications });
      const failure = yield* evaluateWith({
        ...owner,
        replay: (replay, decision) =>
          verifiedPromotionSet(
            { applications, proofId: '00000000-0000-4000-8000-000000000999' },
            replay,
            decision,
          ).pipe(Effect.orDie),
      }).pipe(Effect.flip);

      expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
    }),
  );

  it.effect('obtains once more after a changed proof and never merges the discarded attempt', () =>
    Effect.gen(function* retriesOnce() {
      const owner = promotionOwnerFixture({ applications });
      const changed = Effect.fail(
        new PricingPromotionOwnerEvidenceChanged({ reason: 'No longer Current', retryable: true }),
      );
      let obtained = 0;
      let changes = 1;
      const flaky: PricingPromotionOwnerPort = {
        obtainProof: (candidate) =>
          Effect.suspend(() => {
            obtained += 1;
            return owner.obtainProof(candidate);
          }),
        replay: (replay, decision) =>
          Effect.suspend(() => {
            changes -= 1;
            return changes >= 0 ? changed : owner.replay(replay, decision);
          }),
      };
      const composed = yield* evaluateWith(flaky);
      expect(composed.promotion.outcome).toBe('PROMOTION_APPLIED');
      expect(obtained).toBe(2);

      changes = 2;
      const failure = yield* evaluateWith(flaky).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
      expect(obtained).toBe(4);
    }),
  );

  it.effect('stays unavailable without a governed issuer and never reports no Promotion', () =>
    Effect.gen(function* failsClosedWithoutIssuer() {
      const failure = yield* evaluateWith({
        obtainProof: unavailablePricingPromotionProof,
        replay: () => Effect.die('Nothing was issued to replay'),
      }).pipe(Effect.flip);

      expect(failure).toBeInstanceOf(PricingPromotionUnavailable);
      expect(failure).toMatchObject({ reason: PRICING_PROMOTION_ISSUER_UNAVAILABLE });
    }),
  );
});

const compositionRevision = 'a'.repeat(64);

/** The owner request an issuer would have retained for exactly this decision. */
const retainedReplay = Effect.gen(function* retainedPromotionReplay() {
  const { candidate } = yield* twoLines;
  const { decision } = candidate;
  const purchaseRef = 'commerce.cart:purchase:1808';
  const ownerPurchase = {
    commercialScope: decision.commercialScope,
    currencyCode: decision.currencyCode,
    occurrences: decision.lines.map(({ catalog, occurrenceId }) => ({
      occurrenceId,
      quantity: { amount: catalog.quantity.resulting, unitRef: catalog.unitRef },
      selection: catalog.selection,
    })),
    purchaseRef,
    purchasingContext: decision.purchasingContext,
    tenantId: decision.tenantId,
  };
  const replayFor = (purchase: Partial<typeof ownerPurchase>) => ({
    ownerRequest: { purchase: { ...ownerPurchase, ...purchase }, voucherChoices: { product: [] } },
    pricingBasis: {
      amountBasis: 'NET_TAX_EXCLUSIVE' as const,
      currencyCode: 'CZK' as const,
      lines: decision.lines.map(({ occurrenceId }) => ({ amount: '1', occurrenceId })),
      observedAt: decision.operationTime,
      pricingCompositionRef: 'pricing-composition:1808',
      pricingCompositionRevision: 'pricing-composition-r1808',
      purchaseRef,
      validUntil: '2030-01-01T00:00:00.000Z',
    },
    proofId: PROMOTION_PROOF_ID,
  });
  const scope = verifiedTestScope({
    correlationId: 'promotion-replay-1808',
    legalEntityId: decision.commercialScope.sellingLegalEntityId,
    principalId: '44444444-4444-4444-8444-444444444444',
    tenantId: decision.tenantId,
  });
  return { decision, ownerPurchase, replayFor, scope };
});

describe('Promotion owner replay binding (#1808)', () => {
  it.effect('refuses a retained request for another purchase before calling the owner', () =>
    Effect.gen(function* refusesForeignPurchase() {
      const { decision, ownerPurchase, replayFor, scope } = yield* retainedReplay;
      const replay = makePricingPromotionReplay({
        acquire: ownerConnectionStub('promotion-credential'),
        environment: { compositionRevision, requestCorrelation: 'promotion-replay-1808', scope },
        execute: () => Effect.die('A foreign purchase must never reach the owner'),
      });
      for (const foreign of [
        { purchaseRef: 'commerce.cart:purchase:other' },
        { occurrences: ownerPurchase.occurrences.slice(1) },
        { purchasingContext: { ...ownerPurchase.purchasingContext, contextRevision: 'other-revision' } },
        { commercialScope: { ...ownerPurchase.commercialScope, marketId: 'other-market' } },
      ]) {
        const failure = yield* replay(replayFor(foreign), decision).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
      }
    }),
  );

  it.effect('sends the bound proof to the owner and keeps an unreachable owner unavailable', () =>
    Effect.gen(function* callsTheOwner() {
      const { decision, replayFor, scope } = yield* retainedReplay;
      let presented: string | undefined;
      const replay = makePricingPromotionReplay({
        acquire: ownerConnectionStub('promotion-credential'),
        environment: { compositionRevision, requestCorrelation: 'promotion-replay-1808', scope },
        execute: (payload, credential) =>
          Effect.suspend(() => {
            presented = `${payload.handle.proofId} ${Redacted.value(credential)}`;
            return Effect.die('owner transport stub');
          }),
      });
      yield* replay(replayFor({}), decision).pipe(Effect.exit);
      expect(presented).toBe(`${PROMOTION_PROOF_ID} promotion-credential`);

      const offline = makePricingPromotionReplay({
        acquire: ownerConnectionStub('promotion-credential'),
        environment: {
          compositionRevision,
          requestCorrelation: 'promotion-replay-1808',
          scope: { ...scope },
        },
        execute: () => Effect.die('No credential, no call'),
      });
      const failure = yield* offline(replayFor({}), decision).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(PricingPromotionUnavailable);
    }),
  );
});
