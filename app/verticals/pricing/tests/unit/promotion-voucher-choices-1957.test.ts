/**
 * Pricing states the customer's real Voucher choices on the candidate (#1957) and never invents one. The display
 * pair refuses a candidate that holds a choice (ADR-0035 amendment, #898); the owner contract for a future
 * owner-authorized purchase path is characterised through the unguarded request builder `...WithChoices`.
 */
import { currentPricingDecisionCandidateRef } from '@app/pricing-contracts/current-pricing-decision';
import { pricingQuotationMatchesCurrentDecision } from '@app/pricing-contracts/quotation-verification';
import { PricingDecisionSchema, PricingVoucherIdSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import {
  VerifyPromotionProofDomainConflictProblemSchema,
  VerifyPromotionProofDomainPolicyProblemSchema,
  VerifyPromotionProofDomainUnavailableProblemSchema,
  VerifyPromotionProofInternalProblemSchema,
} from '@app/promotion-contracts/verify-promotion-proof';
import { Effect, Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { makePricingPromotionOwner } from '../../src/integrations/promotion-owner.ts';
import {
  evaluatePricingPromotion,
  pricingPromotionAbsenceIsCurrent,
  pricingPromotionOwnerRequest,
  pricingPromotionOwnerRequestWithChoices,
  PricingPromotionUnavailable,
  PricingPromotionUnverifiable,
  PricingPromotionVoucherRejected,
} from '../../src/services/promotion-application.service.ts';
import { composePricingDiscounts } from '../../src/services/discount-composition.service.ts';
import { composePricingDiscountFeeAllocations } from '../../src/services/discount-fee-allocation-composition.service.ts';
import { ownerConnectionStub, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import { makeIssue779Scenario } from './support/issue-779-line-value.fixture.ts';
import { noApplicableOffer } from './support/promotion-application-set.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const voucherA = '00000000-0000-4000-8000-0000000019a1';
const voucherB = '00000000-0000-4000-8000-0000000019b2';
const voucherCart = '00000000-0000-4000-8000-0000000019c3';
const voucherShipping = '00000000-0000-4000-8000-0000000019d4';

const twoLineDecision = Effect.gen(function* twoLineDecisionScenario() {
  const noDiscount = { discounts: ['0', '0', '0'], feeAmount: '0' } as const;
  const a = yield* makeIssue779Scenario({ ...noDiscount, occurrenceId: 'line-a', priceAmount: '100' });
  const b = yield* makeIssue779Scenario({ ...noDiscount, occurrenceId: 'line-b', priceAmount: '50' });
  const decision: PricingDecision = {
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
  return { allocation, decision };
});

const withChoices = (
  decision: PricingDecision,
  voucherChoices: NonNullable<PricingDecision['voucherChoices']>,
): PricingDecision => ({ ...decision, voucherChoices });

const decodesVoucherId = (value: string) => Exit.isSuccess(Schema.decodeUnknownExit(PricingVoucherIdSchema)(value));
const OwnerRequestPartsSchema = Schema.Struct({ purchase: Schema.Json, voucherChoices: Schema.Json });
const ownerRequestParts = (decision: PricingDecision) =>
  pricingPromotionOwnerRequestWithChoices(decision).pipe(
    Effect.flatMap(({ ownerRequest }) => Schema.decodeUnknownEffect(OwnerRequestPartsSchema)(ownerRequest)),
  );
const requestFor = ownerRequestParts;

describe('the candidate states its Voucher choices (#1957)', () => {
  it.effect('asks with exactly the held choices, A then B then removed, and none for a choice-free candidate', () =>
    Effect.gen(function* carriesChoices() {
      const { decision } = yield* twoLineDecision;
      expect((yield* requestFor(decision)).voucherChoices).toEqual({ product: [] });

      const selectedA = withChoices(decision, {
        cartVoucherId: voucherCart,
        product: [{ occurrenceId: 'line-a', voucherId: voucherA }],
        shippingVoucherId: voucherShipping,
      });
      expect((yield* requestFor(selectedA)).voucherChoices).toEqual({
        cartVoucherId: voucherCart,
        product: [{ occurrenceId: 'line-a', voucherId: voucherA }],
        shippingVoucherId: voucherShipping,
      });

      // Replacement is an explicit removal followed by a new choice: the new candidate states B, never A.
      const selectedB = withChoices(decision, { product: [{ occurrenceId: 'line-a', voucherId: voucherB }] });
      expect((yield* requestFor(selectedB)).voucherChoices).toEqual({
        product: [{ occurrenceId: 'line-a', voucherId: voucherB }],
      });
      // Removal leaves the candidate without the field, and the owner is then asked with no choice at all.
      const { voucherChoices: _removed, ...removed } = selectedB;
      expect((yield* requestFor(removed)).voucherChoices).toEqual({ product: [] });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a choice for a foreign occurrence, a second product slot and an empty statement', () =>
    Effect.gen(function* refusesForeignChoices() {
      const { decision } = yield* twoLineDecision;
      const accepts = Schema.is(PricingDecisionSchema);
      expect(accepts(withChoices(decision, { product: [{ occurrenceId: 'line-b', voucherId: voucherA }] }))).toBe(true);
      expect(
        accepts(withChoices(decision, { product: [{ occurrenceId: 'someone-elses', voucherId: voucherA }] })),
      ).toBe(false);
      expect(
        accepts(
          withChoices(decision, {
            product: [
              { occurrenceId: 'line-a', voucherId: voucherA },
              { occurrenceId: 'line-a', voucherId: voucherB },
            ],
          }),
        ),
      ).toBe(false);
      expect(accepts(withChoices(decision, { product: [] }))).toBe(false);
      // A Voucher identity is the owner-issued canonical id, never a typed code.
      expect(decodesVoucherId(voucherA)).toBe(true);
      expect(decodesVoucherId('SHOUTED-CODE')).toBe(false);
      expect(decodesVoucherId(voucherA.toUpperCase())).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never turns a held choice into a confirmed absence of offers', () =>
    Effect.gen(function* heldChoiceIsNeverAbsent() {
      yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00.000Z'));
      const { allocation, decision } = yield* twoLineDecision;
      const held = withChoices(decision, { product: [{ occurrenceId: 'line-a', voucherId: voucherA }] });
      const offer = yield* noApplicableOffer(decision.tenantId);
      const owner = { ask: () => Effect.succeed(offer) };

      expect(pricingPromotionAbsenceIsCurrent(offer, decision)).toBe(true);
      expect(pricingPromotionAbsenceIsCurrent(offer, held)).toBe(false);
      expect(
        yield* evaluatePricingPromotion({ allocation, candidate: { candidateRef: 'c:1957', decision }, owner }),
      ).toEqual({
        kind: 'PROMOTION_NOT_SELECTED',
      });
      // The display pair refuses the held choice before it asks, so absence is never even in question.
      const failure = yield* evaluatePricingPromotion({
        allocation,
        candidate: { candidateRef: 'c:1957', decision: held },
        owner: { ask: () => Effect.die('A held Voucher choice must never reach the owner') },
      }).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(PricingPromotionVoucherRejected);
    }).pipe(withStandInDatabaseClock),
  );
});

const compositionRevision = 'a'.repeat(64);

const askerFor = (
  scope: ReturnType<typeof verifiedTestScope>,
  execute: Parameters<typeof makePricingPromotionOwner>[0]['execute'],
) =>
  makePricingPromotionOwner({
    acquire: ownerConnectionStub('promotion-credential'),
    environment: { compositionRevision, requestCorrelation: 'voucher-choices-1957', scope },
    execute,
  });

describe('the owner question carries the held choices and only those (#1957)', () => {
  const setup = Effect.gen(function* setup() {
    const { decision } = yield* twoLineDecision;
    const held = withChoices(decision, {
      cartVoucherId: voucherCart,
      product: [{ occurrenceId: 'line-a', voucherId: voucherA }],
    });
    const scope = verifiedTestScope({
      correlationId: 'voucher-choices-1957',
      legalEntityId: decision.commercialScope.sellingLegalEntityId,
      principalId: '44444444-4444-4444-8444-444444444444',
      tenantId: decision.tenantId,
    });
    return { decision, held, scope };
  });
  it.effect('refuses an owner request that adds, drops, swaps or moves a choice before calling the owner', () =>
    Effect.gen(function* refusesAlteredChoices() {
      const { decision, held, scope } = yield* setup;
      const ask = askerFor(scope, () => Effect.die('An altered choice set must never reach the owner'));
      const { purchase } = yield* ownerRequestParts(held);
      const altered = [
        { product: [] },
        {
          cartVoucherId: voucherCart,
          product: [{ occurrenceId: 'line-a', voucherId: voucherA }],
          shippingVoucherId: voucherShipping,
        },
        { cartVoucherId: voucherCart, product: [{ occurrenceId: 'line-a', voucherId: voucherB }] },
        { cartVoucherId: voucherCart, product: [{ occurrenceId: 'line-b', voucherId: voucherA }] },
        { product: [{ occurrenceId: 'line-a', voucherId: voucherA }] },
      ];
      for (const voucherChoices of altered) {
        const failure = yield* ask({ ownerRequest: { purchase, voucherChoices } }, held).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingPromotionUnverifiable);
      }
      // A choice-free decision cannot send a held choice either.
      const heldRequest = yield* ownerRequestParts(held);
      const choiceFree = yield* ask({ ownerRequest: heldRequest }, decision).pipe(Effect.flip);
      expect(choiceFree).toBeInstanceOf(PricingPromotionUnverifiable);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'names a known Voucher rejection, and keeps every other refusal unverifiable and every outage unavailable',
    () =>
      Effect.gen(function* distinguishesRejection() {
        const { decision, held, scope } = yield* setup;
        const problem = { detail: 'owner answered', title: 'owner answered', type: 'urn:test:owner-answer' };
        const policy = (reasonCode: string) =>
          Schema.decodeUnknownEffect(VerifyPromotionProofDomainPolicyProblemSchema)({
            ...problem,
            _tag: 'VerifyPromotionProofDomainPolicyProblem',
            reasonCode,
            status: 422,
          });
        const conflict = yield* Schema.decodeUnknownEffect(VerifyPromotionProofDomainConflictProblemSchema)({
          ...problem,
          _tag: 'VerifyPromotionProofDomainConflictProblem',
          reasonCode: 'INACTIVE_PROMOTION',
          status: 409,
        });
        const outages = [
          yield* Schema.decodeUnknownEffect(VerifyPromotionProofDomainUnavailableProblemSchema)({
            ...problem,
            _tag: 'VerifyPromotionProofDomainUnavailableProblem',
            reasonCode: 'OWNER_UNVERIFIABLE',
            retryable: true,
            status: 503,
          }),
          yield* Schema.decodeUnknownEffect(VerifyPromotionProofInternalProblemSchema)({
            ...problem,
            _tag: 'VerifyPromotionProofInternalProblem',
            status: 500,
          }),
        ];
        const inactive = yield* policy('INACTIVE_PROMOTION');
        const unrelated = yield* policy('SOMETHING_ELSE');
        const heldQuestion = { ownerRequest: yield* ownerRequestParts(held) };
        const freeQuestion = { ownerRequest: yield* ownerRequestParts(decision) };

        const rejected = yield* askerFor(scope, () => Effect.fail(inactive))(heldQuestion, held).pipe(Effect.flip);
        expect(rejected).toBeInstanceOf(PricingPromotionVoucherRejected);
        expect(rejected).toMatchObject({ reasonCode: 'INACTIVE_PROMOTION', retryable: false });

        // The same refusal for a candidate that holds no choice is not a Voucher fact.
        expect(
          yield* askerFor(scope, () => Effect.fail(inactive))(freeQuestion, decision).pipe(Effect.flip),
        ).toBeInstanceOf(PricingPromotionUnverifiable);
        // A refusal that is not a Voucher rejection, and a conflict, stay unverifiable.
        for (const cause of [unrelated, conflict]) {
          expect(yield* askerFor(scope, () => Effect.fail(cause))(heldQuestion, held).pipe(Effect.flip)).toBeInstanceOf(
            PricingPromotionUnverifiable,
          );
        }
        // An owner that cannot answer (the owner publishes OWNER_UNVERIFIABLE as 503) is an outage, never a rejection.
        for (const cause of outages) {
          expect(yield* askerFor(scope, () => Effect.fail(cause))(heldQuestion, held).pipe(Effect.flip)).toBeInstanceOf(
            PricingPromotionUnavailable,
          );
        }
      }).pipe(withStandInDatabaseClock),
  );
});

const scopeFor = (decision: PricingDecision) =>
  verifiedTestScope({
    correlationId: 'voucher-choices-1957',
    legalEntityId: decision.commercialScope.sellingLegalEntityId,
    principalId: '44444444-4444-4444-8444-444444444444',
    tenantId: decision.tenantId,
  });

const policyProblem = (reasonCode: string) =>
  Schema.decodeUnknownEffect(VerifyPromotionProofDomainPolicyProblemSchema)({
    _tag: 'VerifyPromotionProofDomainPolicyProblem',
    detail: 'owner answered',
    reasonCode,
    status: 422,
    title: 'owner answered',
    type: 'urn:test:owner-answer',
  });

describe('the display pair carries no Voucher choice (ADR-0035 amendment, #898)', () => {
  const heldChoices = {
    cartVoucherId: voucherCart,
    product: [{ occurrenceId: 'line-a', voucherId: voucherA }],
  };
  it.effect('refuses a delegated display call that holds a choice before any owner call', () =>
    Effect.gen(function* refusesBeforeAnyOwnerCall() {
      yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00.000Z'));
      const { allocation, decision } = yield* twoLineDecision;
      const held = withChoices(decision, heldChoices);
      const notAdmitted = { reasonCode: 'CHOICES_NOT_ADMITTED', retryable: false };

      // 1. the request builder of the pair
      const built = yield* pricingPromotionOwnerRequest(held).pipe(Effect.flip);
      expect(built).toBeInstanceOf(PricingPromotionVoucherRejected);
      expect(built).toMatchObject(notAdmitted);

      // 2. the application service, whose owner port must never be asked
      let asked = 0;
      const evaluated = yield* evaluatePricingPromotion({
        allocation,
        candidate: { candidateRef: 'c:1957', decision: held },
        owner: {
          ask: () => {
            asked += 1;
            return Effect.die('A held Voucher choice must never reach the owner');
          },
        },
      }).pipe(Effect.flip);
      expect(evaluated).toMatchObject(notAdmitted);
      expect(asked).toBe(0);

      // A choice-free candidate still asks as before.
      expect(yield* pricingPromotionOwnerRequest(decision)).toMatchObject({ purchaseRef: expect.any(String) });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'classes INVALID_CONTEXT as a caller or context error, never as a Voucher rejection, held choice or not',
    () =>
      Effect.gen(function* invalidContextIsNotARejection() {
        const { decision } = yield* twoLineDecision;
        const held = withChoices(decision, heldChoices);
        const heldQuestion = { ownerRequest: yield* ownerRequestParts(held) };
        const freeQuestion = { ownerRequest: yield* ownerRequestParts(decision) };
        const scope = scopeFor(decision);
        const cause = yield* policyProblem('INVALID_CONTEXT');
        const heldFailure = yield* askerFor(scope, () => Effect.fail(cause))(heldQuestion, held).pipe(Effect.flip);
        expect(heldFailure).toBeInstanceOf(PricingPromotionUnverifiable);
        expect(heldFailure).not.toBeInstanceOf(PricingPromotionVoucherRejected);
        expect(
          yield* askerFor(scope, () => Effect.fail(cause))(freeQuestion, decision).pipe(Effect.flip),
        ).toBeInstanceOf(PricingPromotionUnverifiable);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('classes every published 422 Voucher rejection code, and only for a candidate that holds a choice', () =>
    Effect.gen(function* classesEveryCode() {
      const { decision } = yield* twoLineDecision;
      const held = withChoices(decision, heldChoices);
      const heldQuestion = { ownerRequest: yield* ownerRequestParts(held) };
      const freeQuestion = { ownerRequest: yield* ownerRequestParts(decision) };
      const scope = scopeFor(decision);
      for (const reasonCode of [
        'UNKNOWN_CODE',
        'INACTIVE_PROMOTION',
        'INELIGIBLE_CONTEXT',
        'MALFORMED_CHOICE',
        'INELIGIBLE_CHOICE',
      ]) {
        const cause = yield* policyProblem(reasonCode);
        const rejected = yield* askerFor(scope, () => Effect.fail(cause))(heldQuestion, held).pipe(Effect.flip);
        expect(rejected).toBeInstanceOf(PricingPromotionVoucherRejected);
        expect(rejected).toMatchObject({ reasonCode, retryable: false });
        expect(
          yield* askerFor(scope, () => Effect.fail(cause))(freeQuestion, decision).pipe(Effect.flip),
        ).toBeInstanceOf(PricingPromotionUnverifiable);
      }
    }).pipe(withStandInDatabaseClock),
  );
});

const unavailableProblem = (reasonCode: string) =>
  Schema.decodeUnknownEffect(VerifyPromotionProofDomainUnavailableProblemSchema)({
    _tag: 'VerifyPromotionProofDomainUnavailableProblem',
    detail: 'owner answered',
    reasonCode,
    retryable: true,
    status: 503,
    title: 'owner answered',
    type: 'urn:test:owner-answer',
  });

describe('a missing monetary basis is its own class (#1957, #1808)', () => {
  it.effect('classes the owner BASIS_MISSING answer as a known non-retryable gap, with or without a held choice', () =>
    Effect.gen(function* basisMissing() {
      const { decision } = yield* twoLineDecision;
      const held = withChoices(decision, { cartVoucherId: voucherCart, product: [] });
      const scope = scopeFor(decision);
      const cause = yield* unavailableProblem('BASIS_MISSING');
      for (const candidate of [held, decision]) {
        const question = { ownerRequest: yield* ownerRequestParts(candidate) };
        const failure = yield* askerFor(scope, () => Effect.fail(cause))(question, candidate).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(PricingPromotionVoucherRejected);
        expect(failure).toMatchObject({ reasonCode: 'BASIS_MISSING', retryable: false });
      }
      // An outage that is not a missing basis stays a retryable outage.
      const outage = yield* unavailableProblem('UNAVAILABLE');
      const question = { ownerRequest: yield* ownerRequestParts(held) };
      expect(yield* askerFor(scope, () => Effect.fail(outage))(question, held).pipe(Effect.flip)).toBeInstanceOf(
        PricingPromotionUnavailable,
      );
    }).pipe(withStandInDatabaseClock),
  );
});

describe('the display pair states exactly why a held Voucher choice is refused (#1957, #898)', () => {
  it.effect('names the display pair and ADR-0035, and not the sign-off as the gate of a Voucher choice', () =>
    Effect.gen(function* precise() {
      const { decision } = yield* twoLineDecision;
      const held = withChoices(decision, { cartVoucherId: voucherCart, product: [] });
      const refused = yield* pricingPromotionOwnerRequest(held).pipe(Effect.flip);
      expect(refused).toMatchObject({ reasonCode: 'CHOICES_NOT_ADMITTED', retryable: false });
      expect(refused).toMatchObject({ reason: expect.stringContaining('ADR-0035') });
      expect(refused).toMatchObject({ reason: expect.stringContaining('purchase-purpose Read') });
      expect(refused).toMatchObject({ reason: expect.not.stringContaining('#1808') });
    }).pipe(withStandInDatabaseClock),
  );
});

const choices = (...voucherIds: readonly [string, string]) => ({
  product: [
    { occurrenceId: 'line-a', voucherId: voucherIds[0] },
    { occurrenceId: 'line-b', voucherId: voucherIds[1] },
  ],
});
type QuotationUnderMatch = Parameters<typeof pricingQuotationMatchesCurrentDecision>[0];
const currentRequestFor = (candidate: PricingDecision) => ({
  decision: candidate,
  subject: candidate.purchasingContext.subject,
});

describe('Voucher choices are canonical, so equal choices are one candidate (#1957)', () => {
  it.effect('states product slots in ascending occurrence order and refuses any other order', () =>
    Effect.gen(function* canonicalOrder() {
      const { decision } = yield* twoLineDecision;
      const accepts = Schema.is(PricingDecisionSchema);
      const slotA = { occurrenceId: 'line-a', voucherId: voucherA };
      const slotB = { occurrenceId: 'line-b', voucherId: voucherB };
      expect(accepts(withChoices(decision, { product: [slotA, slotB] }))).toBe(true);
      expect(accepts(withChoices(decision, { product: [slotB, slotA] }))).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('matches a Quotation only for the very choices it was issued for', () =>
    Effect.gen(function* quotationBindsChoices() {
      const { decision } = yield* twoLineDecision;
      const issuedFor = withChoices(decision, choices(voucherA, voucherB));
      // The match reads only the candidate binding and the quoted decision, so only those are stated.
      const quotation: QuotationUnderMatch = Object.assign(Object.create(null), {
        binding: { candidateRef: currentPricingDecisionCandidateRef(currentRequestFor(issuedFor)) },
        quotedResult: { decision: issuedFor },
      });

      // The same choices, rebuilt, are the same candidate.
      expect(
        pricingQuotationMatchesCurrentDecision(
          quotation,
          currentRequestFor(withChoices(decision, choices(voucherA, voucherB))),
        ),
      ).toBe(true);
      // A changed, added or removed choice is not.
      expect(
        pricingQuotationMatchesCurrentDecision(
          quotation,
          currentRequestFor(withChoices(decision, choices(voucherA, voucherA))),
        ),
      ).toBe(false);
      expect(
        pricingQuotationMatchesCurrentDecision(
          quotation,
          currentRequestFor(withChoices(decision, { product: [{ occurrenceId: 'line-a', voucherId: voucherA }] })),
        ),
      ).toBe(false);
      expect(pricingQuotationMatchesCurrentDecision(quotation, currentRequestFor(decision))).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );
});
