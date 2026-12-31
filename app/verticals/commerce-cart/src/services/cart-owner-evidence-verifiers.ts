/**
 * The verification of each owner's evidence reference as the storefront workload of the request (E29 AD-1, ADR-0041).
 *
 * The Cart states the claim (candidate digest, operation, purpose and scope) and the context itself; the edge presents
 * only the references the owners issued. Each owner is asked once per reference, and every answer is required to be
 * `CURRENT`, bound to this candidate digest and this operation, issued to the holder of the claimed scope and still
 * inside its validity. Anything else is a typed refusal in the Cart's own vocabulary, and nothing here is ever a pass
 * the owner did not state.
 */
import { trustedNowAtLatest } from '@app/core-runtime';
import type { VerifyPurchaseEvidenceResponseSchema } from '@app/assortment-contracts/verify-purchase-evidence';
import type { VerifyCartAvailabilityEvidenceResponse } from '@app/availability-contracts/verify-cart-availability-evidence';
import type { VerifyCurrencyEvidenceResponse } from '@app/commerce-customer-context-contracts/verify-currency-evidence';
import type { VerifyPaymentTermsEvidenceResponse } from '@app/commerce-customer-context-contracts/verify-payment-terms-evidence';
import type { VerifyQuantityEvidenceResponse } from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import type { CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { VerifyChangeCandidateRequest } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { callAnswer } from '@app/core-runtime/sdk';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { amountIsSame, sameSelection } from './cart-candidate.ts';
import {
  assortmentSelectionIs,
  isStillValid,
  issuedToHolder,
  selectionVerdicts,
  subjectIsPurchasingSubject,
  sumAmounts,
} from './cart-owner-evidence.ts';
import type { EvidenceAnswer, EvidenceRules } from './cart-owner-evidence.ts';
import type { CandidateOwnerCalls } from './cart-candidate-verification.service.ts';
import type {
  CandidateOccurrence,
  CandidateRequest,
  OccurrenceVerdictsAnswer,
  WholeCandidateVerdictAnswer,
} from './cart-owner-ports.ts';

type AssortmentVerifyResponse = typeof VerifyPurchaseEvidenceResponseSchema.Type;

const toPurposeScope = Schema.decodeUnknownOption(PurchasePurposeScopeSchema);
const epochOf = (instant: DateTime.DateTime | string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(instant));

const assortmentRules = { negative: 'NOT_PURCHASABLE', owner: 'ASSORTMENT' } as const satisfies EvidenceRules;
const availabilityRules = { negative: 'NOT_AVAILABLE', owner: 'AVAILABILITY' } as const satisfies EvidenceRules;

export interface EvidenceVerifierInput {
  readonly candidateDigest: string;
  readonly contextRef: string;
  readonly evidence: VerifyChangeCandidateRequest['ownerEvidence'];
  readonly operation: 'PREPARE' | 'READ';
  readonly scope: CartScope;
}

const unavailableAnswer = { status: 'UNAVAILABLE' } as const satisfies OccurrenceVerdictsAnswer;
const unavailableEvidence = { status: 'UNAVAILABLE' } as const satisfies EvidenceAnswer;

/** What every answer is bound to: the candidate, the operation and the holder of the claimed scope, at one moment. */
interface AnswerBinding {
  readonly candidateDigest: string;
  readonly narrow: (moment: number) => void;
  readonly now: DateTime.DateTime;
  readonly operation: 'PREPARE' | 'READ';
  readonly scope: CartScope;
}

/** Bounds one answer to this candidate and moment; the validity of the evidence ends the receipt too. */
const refusalOf = (
  binding: AnswerBinding,
  answer: {
    readonly candidateDigest: string;
    readonly issuedTo: Parameters<typeof issuedToHolder>[0];
    readonly operation?: 'PREPARE' | 'READ';
    /** Whether this answer also proved the purchasing subject of the holder, which a bare Principal needs. */
    readonly subjectProven?: boolean;
    readonly validUntil: DateTime.DateTime | string;
  },
): EvidenceAnswer | undefined => {
  if (
    answer.candidateDigest !== binding.candidateDigest ||
    (answer.operation !== undefined && answer.operation !== binding.operation) ||
    !issuedToHolder(answer.issuedTo, binding.scope, answer.subjectProven === true)
  ) {
    return { status: 'MISMATCH' };
  }
  if (!isStillValid(answer.validUntil, binding.now)) {
    return { status: 'STALE' };
  }
  binding.narrow(epochOf(answer.validUntil));
  return undefined;
};

/** The stated demand is that of this candidate for the exact Selection: its occurrences' resulting amounts, summed. */
const demandIs =
  (
    stated: { readonly amount: string; readonly unitRef: { readonly resourceId: string } },
    selection: CatalogSelection,
  ) =>
  (occurrences: readonly CandidateOccurrence[]): boolean => {
    const mine = occurrences.filter((occurrence) => sameSelection(occurrence.selection, selection));
    return (
      mine.length > 0 &&
      mine.every(({ resulting }) => resulting.unitRef.resourceId === stated.unitRef.resourceId) &&
      amountIsSame(sumAmounts(mine.map(({ resulting }) => resulting.amount)), stated.amount)
    );
  };

const assortmentAnswerOf = (binding: AnswerBinding, response: AssortmentVerifyResponse | undefined): EvidenceAnswer => {
  if (response === undefined) {
    return unavailableEvidence;
  }
  if (response.status !== 'CURRENT') {
    return { status: response.status };
  }
  if (!subjectIsPurchasingSubject(response.subject, binding.scope)) {
    return { status: 'MISMATCH' };
  }
  return (
    refusalOf(binding, { ...response, subjectProven: true }) ?? {
      about: (selection) => assortmentSelectionIs(response.selection, selection),
      decided: response.outcome === 'ELIGIBLE' ? 'POSITIVE' : 'NEGATIVE',
      status: 'CURRENT',
    }
  );
};

/** What an Availability outcome says about stock: only AVAILABLE and UNAVAILABLE are statements, anything else is none. */
export const availabilityDecisionOf = (outcome: string): 'INDETERMINATE' | 'NEGATIVE' | 'POSITIVE' => {
  if (outcome === 'AVAILABLE') {
    return 'POSITIVE';
  }
  return outcome === 'UNAVAILABLE' ? 'NEGATIVE' : 'INDETERMINATE';
};

const availabilityAnswerOf = (
  binding: AnswerBinding,
  response: VerifyCartAvailabilityEvidenceResponse | undefined,
): EvidenceAnswer => {
  if (response === undefined) {
    return unavailableEvidence;
  }
  if (response.status !== 'CURRENT') {
    return { status: response.status };
  }
  return (
    refusalOf(binding, response) ?? {
      about: (selection) => sameSelection(response.selection, selection),
      decided: availabilityDecisionOf(response.outcome),
      sameDemand: demandIs(response.quantity, response.selection),
      status: 'CURRENT',
    }
  );
};

/**
 * Whether one verified Availability answer stands for a checkout submission (#2148): the reference is current and bound
 * to this candidate, operation and holder (`evidence`), states AVAILABLE, and was issued and decided again now for exactly
 * `CHECKOUT_SUBMISSION`. A Cart preparation's evidence, or an answer that states no use, never does.
 */
const availableForSubmission = (
  evidence: EvidenceAnswer,
  response: VerifyCartAvailabilityEvidenceResponse | undefined,
): boolean =>
  evidence.status === 'CURRENT' &&
  evidence.decided === 'POSITIVE' &&
  response?.status === 'CURRENT' &&
  response.outcome === 'AVAILABLE' &&
  response.requestedUse === 'CHECKOUT_SUBMISSION';

/**
 * The Availability verdicts, marked as a checkout submission's only when the candidate has occurrences, every occurrence
 * is positive (its exact Selection and summed demand, from the candidate's own resulting amounts) and every reference
 * presented stands for a submission. Anything less is the same verdicts without the mark.
 */
const markedForSubmission = (
  answer: OccurrenceVerdictsAnswer,
  occurrences: readonly CandidateOccurrence[],
  everyForSubmission: boolean,
): OccurrenceVerdictsAnswer =>
  answer.status === 'ANSWERED' &&
  everyForSubmission &&
  occurrences.length > 0 &&
  answer.verdicts.length === occurrences.length &&
  answer.verdicts.every(({ outcome }) => outcome === 'CURRENT')
    ? { ...answer, checkoutSubmission: true }
    : answer;

/** The refusal an owner's non-current answer is, in the Cart's own vocabulary, for one occurrence or the whole candidate. */
const refusalVerdictOf = (
  owner: CartOwnerVerdict['owner'],
  status: 'MISMATCH' | 'STALE' | 'UNAVAILABLE',
  occurrenceId?: string,
): CartOwnerVerdict => {
  const at = occurrenceId === undefined ? {} : { occurrenceId };
  if (status === 'MISMATCH') {
    // A reference of another candidate, context, operation or holder is a known refusal, not an outage.
    return { ...at, outcome: 'REJECTED', owner, reason: 'CONTEXT_MISMATCH' };
  }
  return { ...at, outcome: 'UNVERIFIABLE', owner, reason: status === 'STALE' ? 'EVIDENCE_STALE' : 'OWNER_UNAVAILABLE' };
};

/**
 * The Quantity verdicts of every occurrence from the owner's answer, which states the decision itself: a permission names
 * the resolved quantity of each group of lines, and the Cart accepts it only for an occurrence that is a named line whose
 * group sums, from the candidate's own resulting amounts, to exactly that quantity. A refusal is the owner's: the lines it
 * names are refused with the Quantity rule, and every other occurrence of the candidate is left unproven.
 */
export const quantityVerdictsOf = (
  binding: AnswerBinding,
  response: VerifyQuantityEvidenceResponse | undefined,
  occurrences: readonly CandidateOccurrence[],
): OccurrenceVerdictsAnswer => {
  const owner = 'QUANTITY_RESOLUTION';
  if (response === undefined) {
    return {
      status: 'ANSWERED',
      verdicts: occurrences.map(({ occurrenceId }) => refusalVerdictOf(owner, 'UNAVAILABLE', occurrenceId)),
    };
  }
  if (response.status !== 'CURRENT') {
    return {
      status: 'ANSWERED',
      verdicts: occurrences.map(({ occurrenceId }) => refusalVerdictOf(owner, response.status, occurrenceId)),
    };
  }
  const refusal = refusalOf(binding, response);
  if (refusal !== undefined && refusal.status !== 'CURRENT') {
    return {
      status: 'ANSWERED',
      verdicts: occurrences.map(({ occurrenceId }) => refusalVerdictOf(owner, refusal.status, occurrenceId)),
    };
  }
  const { outcome } = response;
  const unproven = (occurrenceId: string): CartOwnerVerdict => ({
    occurrenceId,
    outcome: 'UNVERIFIABLE',
    owner,
    reason: 'EVIDENCE_INDETERMINATE',
  });
  const byId = new Map(occurrences.map((occurrence) => [occurrence.occurrenceId, occurrence]));
  return Match.value(outcome).pipe(
    Match.tag('REFUSED', (refused): OccurrenceVerdictsAnswer => {
      const named = new Set(refused.occurrences);
      return {
        status: 'ANSWERED',
        verdicts: occurrences.map(({ occurrenceId }) =>
          named.has(occurrenceId)
            ? { occurrenceId, outcome: 'REJECTED', owner, reason: 'QUANTITY_RULE_VIOLATED' }
            : unproven(occurrenceId),
        ),
      };
    }),
    Match.tag('PERMITTED', (granted): OccurrenceVerdictsAnswer => {
      const groups = granted.lines.map((group) => ({ group, named: new Set(group.occurrences) }));
      return {
        status: 'ANSWERED',
        verdicts: occurrences.map(({ occurrenceId }): CartOwnerVerdict => {
          const lines = groups.filter(({ named }) => named.has(occurrenceId));
          const [entry] = lines;
          if (entry === undefined || lines.length !== 1) {
            return unproven(occurrenceId);
          }
          const line = entry.group;
          const members = line.occurrences.map((id) => byId.get(id));
          if (members.some((member) => member === undefined)) {
            // The owner decided about a line this candidate does not hold: it decided about another purchase.
            return { occurrenceId, outcome: 'UNVERIFIABLE', owner, reason: 'EVIDENCE_STALE' };
          }
          const resolved = sumAmounts(members.map((member) => member?.resulting.amount ?? '0'));
          return amountIsSame(resolved, line.normalizedQuantity)
            ? { occurrenceId, outcome: 'CURRENT', owner }
            : { occurrenceId, outcome: 'UNVERIFIABLE', owner, reason: 'EVIDENCE_STALE' };
        }),
      };
    }),
    Match.exhaustive,
  );
};

type WholeAnswer = WholeCandidateVerdictAnswer;
const answered = (verdict: CartOwnerVerdict, currencyCode?: string): WholeAnswer =>
  currencyCode === undefined ? { status: 'ANSWERED', verdict } : { currencyCode, status: 'ANSWERED', verdict };

/**
 * The Purchase Currency the owner resolved is stated with its verdict; the evaluation compares it with the currency
 * Pricing priced the candidate in, and a candidate priced in another currency is not the one the owner resolved.
 */
const currencyAnswerOf = (
  binding: AnswerBinding,
  response: VerifyCurrencyEvidenceResponse | undefined,
  evidenceRef: string,
): WholeAnswer => {
  const owner = 'PURCHASE_CURRENCY';
  if (response === undefined) {
    return { status: 'UNAVAILABLE' };
  }
  if (response.status !== 'CURRENT') {
    return answered(refusalVerdictOf(owner, response.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : response.status));
  }
  if (response.evidenceRef !== evidenceRef) {
    return answered(refusalVerdictOf(owner, 'MISMATCH'));
  }
  const refusal = refusalOf(binding, response);
  if (refusal !== undefined && refusal.status !== 'CURRENT') {
    return answered(refusalVerdictOf(owner, refusal.status));
  }
  return answered({ outcome: 'CURRENT', owner }, response.outcome.currencyCode);
};

/** The Payment Term the owner resolved must be the one the candidate holds: another is a held choice it does not accept. */
const paymentTermsAnswerOf = (
  binding: AnswerBinding,
  response: VerifyPaymentTermsEvidenceResponse | undefined,
  held: CartChoices['paymentTerm'],
): WholeAnswer => {
  const owner = 'PAYMENT_TERMS';
  if (response === undefined || held === undefined) {
    return { status: 'UNAVAILABLE' };
  }
  if (response.status !== 'CURRENT') {
    return answered(refusalVerdictOf(owner, response.status));
  }
  const refusal = refusalOf(binding, response);
  if (refusal !== undefined && refusal.status !== 'CURRENT') {
    return answered(refusalVerdictOf(owner, refusal.status));
  }
  const resolved = response.outcome.paymentTermRef;
  return answered(
    resolved.resourceId === held.resourceId && resolved.tenantId === held.tenantId
      ? { outcome: 'CURRENT', owner }
      : { outcome: 'REJECTED', owner, reason: 'MANDATORY_CHOICE_UNRESOLVED' },
  );
};

/**
 * `narrow` receives the end of every answer the Cart relies on, so that the receipt never outlives any of them. An owner
 * with no reference presented, or whose operation gave no usable answer, is `UNAVAILABLE`, never current.
 */
export const evidenceVerifiers = (
  calls: CandidateOwnerCalls,
  input: EvidenceVerifierInput,
  narrow: (moment: number) => void,
) => {
  const { candidateDigest, contextRef, evidence, operation, scope } = input;
  const claim: Option.Option<PurchasePurposeContextRequest> = toPurposeScope(scope).pipe(
    Option.map((purposeScope) => ({ candidateDigest, operation, purpose: 'PURCHASE', scope: purposeScope })),
  );
  const bindingAt = (now: DateTime.DateTime): AnswerBinding => ({ candidateDigest, narrow, now, operation, scope });

  const assortment = Effect.fn('cartOwnerEvidence.assortment')(function* verifyAssortment(request: CandidateRequest) {
    const refs = evidence.assortment;
    if (refs === undefined || Option.isNone(claim)) {
      return unavailableAnswer;
    }
    const now = yield* trustedNowAtLatest.pipe(Effect.option);
    if (Option.isNone(now)) {
      return unavailableAnswer;
    }
    const binding = bindingAt(now.value);
    const answers = yield* Effect.forEach(
      refs,
      ({ evidenceRef }) =>
        calls
          .assortment({ candidateDigest, claim: claim.value, contextRef, evidenceRef })
          .pipe(Effect.map((outcome) => assortmentAnswerOf(binding, Option.getOrUndefined(callAnswer(outcome))))),
      { concurrency: 4 },
    );
    return selectionVerdicts(assortmentRules, request.occurrences, answers);
  });

  const availability = Effect.fn('cartOwnerEvidence.availability')(function* verifyAvailability(
    request: CandidateRequest,
  ) {
    const refs = evidence.availability;
    if (refs === undefined || Option.isNone(claim)) {
      return unavailableAnswer;
    }
    const now = yield* trustedNowAtLatest.pipe(Effect.option);
    if (Option.isNone(now)) {
      return unavailableAnswer;
    }
    const binding = bindingAt(now.value);
    const answers = yield* Effect.forEach(
      refs,
      ({ evidenceRef }) =>
        calls.availability({ candidateDigest, evidenceRef, purchaseContext: { claim: claim.value, contextRef } }).pipe(
          Effect.map((outcome) => {
            const response = Option.getOrUndefined(callAnswer(outcome));
            const stated = availabilityAnswerOf(binding, response);
            return { forSubmission: availableForSubmission(stated, response), stated };
          }),
        ),
      { concurrency: 4 },
    );
    const verdicts = selectionVerdicts(
      availabilityRules,
      request.occurrences,
      answers.map(({ stated }) => stated),
    );
    return markedForSubmission(
      verdicts,
      request.occurrences,
      answers.length > 0 && answers.every(({ forSubmission }) => forSubmission),
    );
  });

  const quantity = Effect.fn('cartOwnerEvidence.quantity')(function* verifyQuantity(request: CandidateRequest) {
    const ref = evidence.quantity;
    if (ref === undefined || Option.isNone(claim)) {
      return unavailableAnswer;
    }
    const now = yield* trustedNowAtLatest.pipe(Effect.option);
    if (Option.isNone(now)) {
      return unavailableAnswer;
    }
    const binding = bindingAt(now.value);
    const outcome = yield* calls.quantity({
      candidateDigest,
      evidenceRef: ref.evidenceRef,
      purchaseContext: { claim: claim.value, contextRef },
    });
    return quantityVerdictsOf(binding, Option.getOrUndefined(callAnswer(outcome)), request.occurrences);
  });

  const currency = Effect.fn('cartOwnerEvidence.currency')(function* verifyCurrency() {
    const ref = evidence.currency;
    if (ref === undefined || Option.isNone(claim)) {
      return { status: 'UNAVAILABLE' } as const satisfies WholeAnswer;
    }
    const now = yield* trustedNowAtLatest.pipe(Effect.option);
    if (Option.isNone(now)) {
      return { status: 'UNAVAILABLE' } as const satisfies WholeAnswer;
    }
    const binding = bindingAt(now.value);
    const outcome = yield* calls.currency({
      candidateDigest,
      evidenceRef: ref.evidenceRef,
      purchaseContext: { claim: claim.value, contextRef },
    });
    return currencyAnswerOf(binding, Option.getOrUndefined(callAnswer(outcome)), ref.evidenceRef);
  });

  const paymentTerms = Effect.fn('cartOwnerEvidence.paymentTerms')(function* verifyPaymentTerms(
    request: CandidateRequest,
  ) {
    const ref = evidence.paymentTerms;
    if (ref === undefined || Option.isNone(claim)) {
      return { status: 'UNAVAILABLE' } as const satisfies WholeAnswer;
    }
    const now = yield* trustedNowAtLatest.pipe(Effect.option);
    if (Option.isNone(now)) {
      return { status: 'UNAVAILABLE' } as const satisfies WholeAnswer;
    }
    const binding = bindingAt(now.value);
    const outcome = yield* calls.paymentTerms({
      candidateDigest,
      evidenceRef: ref.evidenceRef,
      purchaseContext: { claim: claim.value, contextRef },
    });
    return paymentTermsAnswerOf(binding, Option.getOrUndefined(callAnswer(outcome)), request.choices?.paymentTerm);
  });

  return { assortment, availability, currency, paymentTerms, quantity };
};
