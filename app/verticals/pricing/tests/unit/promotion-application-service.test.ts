/** Pricing x Promotion application set (#1808): applied once, attributed, current, never guessed. */
import type { PricingGrossBasisEvidence } from '@app/pricing-contracts/domain/promotion-application-set';
import { purchasePurposeDecisionContextRef } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PricingGrossBasisEvidenceService } from '../../src/services/pricing-gross-basis-evidence.ts';
import { PricingPromotionCompositionReadySchema } from '@app/pricing-contracts/domain/promotion-composition';
import type { PricingPromotionCompositionReady } from '@app/pricing-contracts/domain/promotion-composition';
import { composePricingDiscounts } from '../../src/services/discount-composition.service.ts';
import { composePricingDiscountFeeAllocations } from '../../src/services/discount-fee-allocation-composition.service.ts';
import {
  evaluatePricingPromotion,
  PricingPromotionUnavailable,
  PricingPromotionUnverifiable,
  PricingPromotionVoucherRejected,
} from '../../src/services/promotion-application.service.ts';
import type {
  PricingPromotionOwnerPort,
  PricingPromotionOwnerQuestion,
} from '../../src/services/promotion-application.service.ts';
import { makePricingPromotionOwner } from '../../src/integrations/promotion-owner.ts';
import { DateTime, Effect, Redacted, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { ownerConnectionStub, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import { makeIssue779Scenario } from './support/issue-779-line-value.fixture.ts';
import {
  noApplicableOffer,
  promotionOwnerFixture,
  PROMOTION_PROOF_ID,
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
const composedWith = (owner: PricingPromotionOwnerPort) =>
  evaluateWith(owner).pipe(
    Effect.flatMap((selection) =>
      selection.kind === 'PROMOTION_SELECTED'
        ? Effect.succeed(selection.composition)
        : Effect.die('Expected a selected Promotion composition'),
    ),
  );

const absentOwner = (change: { readonly expired?: true; readonly tenantId?: string }): PricingPromotionOwnerPort => ({
  ask: (_question, decision) =>
    noApplicableOffer(change.tenantId ?? decision.tenantId).pipe(
      Effect.map((offer) => (change.expired === true ? { ...offer, currentThrough: offer.verifiedAt } : offer)),
    ),
});

describe('Pricing applies the Promotion application set (#1808)', () => {
  it.effect('applies every application once and keeps each application attributable', () =>
    Effect.gen(function* appliesOnce() {
      const owner = promotionOwnerFixture({ applications });
      const first = yield* composedWith(owner);
      const retried = yield* composedWith(owner);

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
      const composed = yield* composedWith(promotionOwnerFixture({ applications }));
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
      const composed = yield* composedWith(promotionOwnerFixture({ applications: [] }));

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

  it.effect('composes without Promotion only when the owner answers that no offer reaches', () =>
    Effect.gen(function* composesWithoutPromotion() {
      expect(yield* evaluateWith(absentOwner({}))).toEqual({ kind: 'PROMOTION_NOT_SELECTED' });
      for (const foreign of [{ tenantId: '99999999-9999-4999-8999-999999999999' }, { expired: true as const }]) {
        expect(yield* evaluateWith(absentOwner(foreign)).pipe(Effect.flip)).toBeInstanceOf(
          PricingPromotionUnverifiable,
        );
      }
    }),
  );

  it.effect('never reports no Promotion when the owner is unavailable', () =>
    Effect.gen(function* failsClosedWithoutOwner() {
      const failure = yield* evaluateWith({
        ask: () => Effect.fail(new PricingPromotionUnavailable({ reason: 'owner down', retryable: true })),
      }).pipe(Effect.flip);

      expect(failure).toBeInstanceOf(PricingPromotionUnavailable);
    }),
  );
});

const candidateDigest = 'c'.repeat(64);
const evidenceRef = `tax:gross-basis:${'d'.repeat(64)}`;
const grossLines = (occurrenceIds: readonly string[]) =>
  occurrenceIds.map((occurrenceId, index) =>
    index === 0
      ? { amount: '121', netAmount: '100', occurrenceId, taxAmount: '21' }
      : { amount: '60.5', netAmount: '50', occurrenceId, taxAmount: '10.5' },
  );

/** Evaluates the two-line candidate of a purchase-purpose context, with what the Read set, and records what Promotion was asked. */
const askWith = (evidence: (occurrenceIds: readonly string[]) => PricingGrossBasisEvidence | undefined) =>
  Effect.gen(function* asked() {
    yield* TestClock.setTime(evaluationTime);
    const precursor = yield* twoLines;
    const { decision } = precursor.candidate;
    const purposeDecision = {
      ...decision,
      purchasingContext: {
        ...decision.purchasingContext,
        contextRef: purchasePurposeDecisionContextRef(candidateDigest),
      },
    };
    const questions: PricingPromotionOwnerQuestion[] = [];
    const owner: PricingPromotionOwnerPort = {
      ask: (question, forDecision) => {
        questions.push(question);
        return noApplicableOffer(forDecision.tenantId);
      },
    };
    const gross = evidence(purposeDecision.lines.map(({ occurrenceId }) => occurrenceId));
    const evaluated = evaluatePricingPromotion({
      ...precursor,
      candidate: { ...precursor.candidate, decision: purposeDecision },
      owner,
    });
    const outcome = yield* (
      gross === undefined ? evaluated : evaluated.pipe(Effect.provideService(PricingGrossBasisEvidenceService, gross))
    ).pipe(Effect.result);
    return { outcome, questions };
  });

const evidenceOf =
  (change: Partial<PricingGrossBasisEvidence> = {}) =>
  (occurrenceIds: readonly string[]): PricingGrossBasisEvidence => ({
    candidateDigest,
    evidenceRef,
    lines: grossLines(occurrenceIds),
    validUntil: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
    ...change,
  });

describe("Pricing hands TAX's GROSS basis to Promotion without deriving it (PO decision H4, #1957, #894, #1808)", () => {
  it.effect("states TAX's evidence and TAX's lines as the GROSS basis, and never a NET line relabelled", () =>
    Effect.gen(function* statesGross() {
      const { outcome, questions } = yield* askWith(evidenceOf());
      expect(Result.isSuccess(outcome)).toBe(true);
      const [question] = questions;
      const basis = question?.pricingBasis;
      expect(basis).toMatchObject({
        amountBasis: 'GROSS',
        grossEvidence: { candidateDigest, evidenceRef },
        lines: [
          { amount: '121', occurrenceId: expect.any(String) },
          { amount: '60.5', occurrenceId: expect.any(String) },
        ],
      });
      // Pricing's own NET values of these lines are 100 and 50: none of them is stated as the GROSS basis.
      expect(basis?.lines.map(({ amount }) => amount)).not.toContain('100');
    }),
  );

  it.effect('states the NET basis unchanged when the candidate holds no GROSS evidence', () =>
    Effect.gen(function* statesNet() {
      const { questions } = yield* askWith(() => {});
      expect(questions[0]?.pricingBasis).toMatchObject({ amountBasis: 'NET_TAX_EXCLUSIVE' });
      expect(questions[0]?.pricingBasis).not.toHaveProperty('grossEvidence');
    }),
  );

  it.effect(
    'refuses evidence for another candidate, a missing or foreign line or an expired window before asking Promotion',
    () =>
      Effect.gen(function* refuses() {
        const bad: ((occurrenceIds: readonly string[]) => PricingGrossBasisEvidence)[] = [
          evidenceOf({ candidateDigest: 'e'.repeat(64) }),
          (occurrenceIds) => ({ ...evidenceOf()(occurrenceIds), lines: grossLines(occurrenceIds).slice(0, 1) }),
          (occurrenceIds) => ({
            ...evidenceOf()(occurrenceIds),
            lines: grossLines(occurrenceIds).map((line) => ({ ...line, occurrenceId: `${line.occurrenceId}-other` })),
          }),
          evidenceOf({ validUntil: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z') }),
        ];
        for (const evidence of bad) {
          const { outcome, questions } = yield* askWith(evidence);
          expect(questions).toHaveLength(0);
          expect(Result.isFailure(outcome) && outcome.failure).toBeInstanceOf(PricingPromotionVoucherRejected);
        }
      }),
  );
});

/** A GROSS Voucher result of the two-line candidate (GROSS 121 / 60.5 over NET 100 / 50) composed through Pricing. */
const grossComposed = (
  grossApplications: PromotionOwnerFixtureInput['applications'],
  evidence: (occurrenceIds: readonly string[]) => PricingGrossBasisEvidence = evidenceOf(),
) =>
  Effect.gen(function* composedGross() {
    yield* TestClock.setTime(evaluationTime);
    const precursor = yield* twoLines;
    const { decision } = precursor.candidate;
    const purposeDecision = {
      ...decision,
      purchasingContext: {
        ...decision.purchasingContext,
        contextRef: purchasePurposeDecisionContextRef(candidateDigest),
      },
    };
    return yield* evaluatePricingPromotion({
      ...precursor,
      candidate: { ...precursor.candidate, decision: purposeDecision },
      owner: promotionOwnerFixture({ applications: grossApplications, basisMode: 'GROSS_TAX_INCLUSIVE' }),
    }).pipe(
      Effect.provideService(
        PricingGrossBasisEvidenceService,
        evidence(purposeDecision.lines.map(({ occurrenceId }) => occurrenceId)),
      ),
    );
  });

const grossCart = (a: string, b: string): PromotionOwnerFixtureInput['applications'] => [
  {
    allocations: [
      { amount: a, occurrenceId: 'line-a' },
      { amount: b, occurrenceId: 'line-b' },
    ],
    applicationId: cartApplicationId,
    appliedBenefit: String(Number(a) + Number(b)),
    layer: 'CART',
    promotionId: '00000000-0000-4000-8000-000000000922',
  },
];

const appliedGross = (composed: PricingPromotionCompositionReady) => {
  const { promotion } = composed;
  if (promotion.outcome !== 'PROMOTION_APPLIED' || promotion.grossConversion === undefined) {
    throw new Error('Expected an applied GROSS composition');
  }
  return { grossConversion: promotion.grossConversion, promotion };
};

const selectedGross = (applicationsOfSet: PromotionOwnerFixtureInput['applications']) =>
  grossComposed(applicationsOfSet).pipe(
    Effect.flatMap((selection) =>
      selection.kind === 'PROMOTION_SELECTED'
        ? Effect.succeed(selection.composition)
        : Effect.die('Expected a selected GROSS composition'),
    ),
  );

describe("Pricing composes a GROSS Voucher result as its NET effect, from TAX's amounts only (w81, H4)", () => {
  it.effect('turns a 10 % GROSS benefit into the NET benefit of the same share and keeps both numbers', () =>
    Effect.gen(function* tenPercent() {
      // 10 % of GROSS 121 and 60.5 is 12.1 and 6.05; NET 100 and 50 carry the same share: 10 and 5.
      const composed = yield* selectedGross(grossCart('12.1', '6.05'));
      expect(composed.lines.map(({ prePromotionValue }) => prePromotionValue.amount)).toEqual(['100', '50']);
      expect(composed.lines.map(({ rawPreTaxValue }) => rawPreTaxValue.amount)).toEqual(['90', '45']);
      expect(composed.promotion).toMatchObject({
        contribution: money('-15'),
        grossConversion: {
          evidenceRef,
          lines: [
            {
              grossAfter: '108.9',
              grossBefore: '121',
              grossBenefit: '12.1',
              netAfter: '90',
              netBefore: '100',
              netBenefit: '10',
            },
            {
              grossAfter: '54.45',
              grossBefore: '60.5',
              grossBenefit: '6.05',
              netAfter: '45',
              netBefore: '50',
              netBenefit: '5',
            },
          ],
        },
        outcome: 'PROMOTION_APPLIED',
      });
      // The owner's set stays attached verbatim: GROSS, Promotion's own amounts, never relabelled NET.
      expect(composed.promotion.applicationSet).toMatchObject({ basisMode: 'GROSS_TAX_INCLUSIVE' });
      expect(composed.promotion.applicationSet.applications[0]?.appliedBenefit).toBe('18.15');
      expect(Schema.is(PricingPromotionCompositionReadySchema)(composed)).toBe(true);
    }),
  );

  it.effect('gives the cent a rounding leaves to the first occurrence by id, so the NET lines add up exactly', () =>
    Effect.gen(function* remainder() {
      // 0.1 on each GROSS line is 0.0826 NET on each: the exact total 0.1653 is 0.17, one cent more than the cut lines.
      const composed = yield* selectedGross(grossCart('0.1', '0.1'));
      expect(
        composed.promotion.outcome === 'PROMOTION_APPLIED' &&
          composed.promotion.grossConversion?.lines.map(({ netBenefit }) => netBenefit),
      ).toEqual(['0.09', '0.08']);
      expect(composed.promotion).toMatchObject({ contribution: money('-0.17') });
      expect(composed.lines.map(({ rawPreTaxValue }) => rawPreTaxValue.amount)).toEqual(['99.91', '49.92']);
    }),
  );

  it.effect('a benefit of the whole GROSS line leaves a NET price of zero and never a negative one', () =>
    Effect.gen(function* whole() {
      const composed = yield* selectedGross(grossCart('121', '60.5'));
      expect(composed.lines.map(({ rawPreTaxValue }) => rawPreTaxValue.amount)).toEqual(['0', '0']);
      expect(composed.promotion).toMatchObject({ contribution: money('-150') });
    }),
  );

  it.effect('refuses a conversion the TAX amounts cannot carry instead of guessing a NET benefit', () =>
    Effect.gen(function* refuses() {
      const failures = [
        // TAX's NET is not the NET Pricing holds for the line: evidence for other terms is never converted.
        yield* grossComposed(grossCart('12.1', '6.05'), (ids) => ({
          ...evidenceOf()(ids),
          lines: grossLines(ids).map((line, index) =>
            index === 0 ? { amount: '122', netAmount: '101', occurrenceId: line.occurrenceId, taxAmount: '21' } : line,
          ),
        })).pipe(Effect.flip),
      ];
      for (const failure of failures) {
        expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
      }
    }),
  );

  it.effect('publishes no GROSS composition whose NET effect was edited, dropped or double counted', () =>
    Effect.gen(function* refusesTampering() {
      const composed = yield* selectedGross(grossCart('12.1', '6.05'));
      const accepts = Schema.is(PricingPromotionCompositionReadySchema);
      const { grossConversion, promotion } = appliedGross(composed);
      expect(accepts(composed)).toBe(true);
      // No conversion: the GROSS amounts would be subtracted from a NET price.
      const { grossConversion: _dropped, ...withoutConversion } = promotion;
      expect(accepts({ ...composed, promotion: withoutConversion })).toBe(false);
      // A NET benefit that is not what the conversion of TAX's numbers gives.
      expect(
        accepts({
          ...composed,
          promotion: {
            ...promotion,
            grossConversion: {
              ...grossConversion,
              lines: grossConversion.lines.map((line, index) =>
                index === 0 ? { ...line, netAfter: '89', netBenefit: '11' } : line,
              ),
            },
          },
        }),
      ).toBe(false);
      // The GROSS benefit taken as the NET reduction: a discount applied twice in two currencies of tax.
      expect(
        accepts({
          ...composed,
          lines: composed.lines.map((line) => ({ ...line, rawPreTaxValue: line.prePromotionValue })),
        }),
      ).toBe(false);
      expect(accepts({ ...composed, promotion: { ...promotion, contribution: money('-18.15') } })).toBe(false);
    }),
  );

  it.effect('keeps a GROSS set with no application as unchanged NET lines', () =>
    Effect.gen(function* none() {
      const selection = yield* grossComposed([]);
      expect(selection.kind).toBe('PROMOTION_SELECTED');
      if (selection.kind === 'PROMOTION_SELECTED') {
        expect(selection.composition.promotion.outcome).toBe('PROMOTION_NOT_APPLICABLE');
        expect(selection.composition.lines.map(({ rawPreTaxValue }) => rawPreTaxValue.amount)).toEqual(['100', '50']);
      }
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

describe('Promotion owner question binding (#1808)', () => {
  it.effect('refuses a request for another purchase before calling the owner', () =>
    Effect.gen(function* refusesForeignPurchase() {
      const { decision, ownerPurchase, replayFor, scope } = yield* retainedReplay;
      const ask = makePricingPromotionOwner({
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
        const failure = yield* ask(replayFor(foreign), decision).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
      }
    }),
  );

  it.effect('asks the owner without a handle and keeps an unreachable owner unavailable', () =>
    Effect.gen(function* callsTheOwner() {
      const { decision, replayFor, scope } = yield* retainedReplay;
      let presented: string | undefined;
      const ask = makePricingPromotionOwner({
        acquire: ownerConnectionStub('promotion-credential'),
        environment: { compositionRevision, requestCorrelation: 'promotion-replay-1808', scope },
        execute: (payload, credential) =>
          Effect.suspend(() => {
            presented = `${payload.handle === undefined} ${Redacted.value(credential)}`;
            return Effect.die('owner transport stub');
          }),
      });
      yield* ask(replayFor({}), decision).pipe(Effect.exit);
      expect(presented).toBe('true promotion-credential');

      const offline = makePricingPromotionOwner({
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
