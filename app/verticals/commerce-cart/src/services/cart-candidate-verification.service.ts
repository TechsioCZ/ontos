/**
 * Verifying the owner evidence of one purchase candidate and sealing the receipt (E29 AD-1, ADR-0041, #1946, #1972).
 *
 * This runs in the Read `verify-purchase-candidate`, as the storefront workload of the request: the customer is never
 * relayed. Every owner is asked to verify a reference or a request the edge presented, never to answer a question the
 * edge decided: the Cart requires one candidate digest and one purchase-purpose context in every answer, and the
 * subject every owner states to be the holder of the claimed Cart Scope. An owner that publishes no verification
 * operation, or gives no usable answer, is `UNAVAILABLE`, which is never a positive. What is left is judged by the same
 * `evaluateCandidate` and `decideAdmission` the write uses, and sealed for exactly this candidate.
 */
import { trustedNowAtLatest } from '@app/core-runtime';
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { collectCheckoutEvidence } from './checkout-choice-verification.ts';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import type { CatalogQuantityHandoff } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type {
  VerifyPurchaseEvidenceRequest,
  VerifyPurchaseEvidenceResponseSchema,
} from '@app/assortment-contracts/verify-purchase-evidence';
import type {
  VerifyCartAvailabilityEvidenceRequest,
  VerifyCartAvailabilityEvidenceResponse,
} from '@app/availability-contracts/verify-cart-availability-evidence';
import type {
  VerifyCurrencyEvidenceRequest,
  VerifyCurrencyEvidenceResponse,
} from '@app/commerce-customer-context-contracts/verify-currency-evidence';
import type {
  VerifyPaymentTermsEvidenceRequest,
  VerifyPaymentTermsEvidenceResponse,
} from '@app/commerce-customer-context-contracts/verify-payment-terms-evidence';
import type {
  VerifyQuantityEvidenceRequest,
  VerifyQuantityEvidenceResponse,
} from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import { candidateDigestOf, newOccurrenceIdsOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type {
  VerifyChangeCandidateRequest,
  VerifyPurchaseCandidateResponse,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type {
  CartTaxStatement,
  CartVoucherResult,
  CartChangeCandidateMaterial,
  CartOwnerKey,
  CartOwnerVerdict,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartDraft } from '@app/commerce-cart-contracts/domain/cart-draft';
import { encodeCartChangeCandidateMaterial } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartScopeSchema, cartScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeScope } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  VerifyPurchasePurposeContextRequest,
  VerifyPurchasePurposeContextResponse,
} from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { callAnswer } from '@app/core-runtime/sdk';
import { PricingVoucherChoicesSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingVoucherChoices } from '@app/pricing-contracts/pricing-decision';
import type { PricingProposedTermsSnapshot } from '@app/pricing-contracts/domain/price-reconfirmation';
import type {
  PurchasePurposePricingVerificationRequest,
  PurchasePurposePricingVerificationResponse,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type {
  PurchasePurposeTaxVerificationRequest,
  PurchasePurposeTaxVerificationResponse,
} from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import {
  PurchasePurposePricingVerificationRequestSchema,
  PurchasePurposeVoucherOutcomeSchema,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { DateTime, Effect, Fiber, Match, Option, Schema } from 'effect';
import { amountIsSame, choicesOfCandidate, projectCartChange, retainedOccurrence } from './cart-candidate.ts';
import type { ProjectedOccurrence } from './cart-candidate.ts';
import { catalogEntryKey, sealCartCandidateReceipt } from './cart-candidate-receipt.ts';
import type { CartCandidateAnswers, CartCandidateReceiptKey, CartReceiptBinding } from './cart-candidate-receipt.ts';
import { catalogPreparationOf } from './cart-catalog-preparation.ts';
import type { HistoricalSelectionCall } from './cart-historical-selection-port.ts';
import { decideAdmission, evaluateCandidate } from './cart-evaluation.ts';
import { isStillValid, subjectIsHolder } from './cart-owner-evidence.ts';
import { evidenceVerifiers } from './cart-owner-evidence-verifiers.ts';
import type {
  CartOwnerPortSet,
  CatalogPreparationAnswer,
  OccurrenceVerdictsAnswer,
  PurchasingContextAnswer,
  WholeCandidatePricingAnswer,
  WholeCandidateVerdictAnswer,
} from './cart-owner-ports.ts';

const toCartScope = Schema.decodeUnknownOption(CartScopeSchema);
const toPurposeScope = Schema.decodeUnknownOption(PurchasePurposeScopeSchema);
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const epochOf = (instant: string): number => DateTime.makeUnsafe(instant).pipe(DateTime.toEpochMillis);

/** What the Read hands the Cart services: each owner's published verification Read, called as a declared requirement. */
export interface CandidateOwnerCalls {
  readonly assortment: (
    request: VerifyPurchaseEvidenceRequest,
  ) => Effect.Effect<CallOutcome<typeof VerifyPurchaseEvidenceResponseSchema.Type>>;
  readonly availability: (
    request: VerifyCartAvailabilityEvidenceRequest,
  ) => Effect.Effect<CallOutcome<VerifyCartAvailabilityEvidenceResponse>>;
  readonly catalog: (request: {
    readonly items: readonly {
      readonly amount: string;
      readonly purpose: 'CART_VALIDATION';
      readonly selection: CatalogSelection;
    }[];
  }) => Effect.Effect<CallOutcome<{ readonly items: readonly CatalogQuantityHandoff[] }>>;
  readonly context: (
    request: VerifyPurchasePurposeContextRequest,
  ) => Effect.Effect<CallOutcome<VerifyPurchasePurposeContextResponse>>;
  readonly currency: (
    request: VerifyCurrencyEvidenceRequest,
  ) => Effect.Effect<CallOutcome<VerifyCurrencyEvidenceResponse>>;
  /** Catalog's equivalence of a historical Selection; only a Repeat Order asks it, and without it every line is unavailable. */
  readonly historicalSelection?: HistoricalSelectionCall | undefined;
  readonly paymentTerms: (
    request: VerifyPaymentTermsEvidenceRequest,
  ) => Effect.Effect<CallOutcome<VerifyPaymentTermsEvidenceResponse>>;
  readonly pricing: (
    request: PurchasePurposePricingVerificationRequest,
  ) => Effect.Effect<CallOutcome<PurchasePurposePricingVerificationResponse>>;
  readonly quantity: (
    request: VerifyQuantityEvidenceRequest,
  ) => Effect.Effect<CallOutcome<VerifyQuantityEvidenceResponse>>;
  readonly tax: (
    request: PurchasePurposeTaxVerificationRequest,
  ) => Effect.Effect<CallOutcome<PurchasePurposeTaxVerificationResponse>>;
}

/** Whether the scope an owner states is the exact Cart Scope of the candidate, the Guest evidence included. */
const sameScope = (claimed: PurchasePurposeScope, scope: CartScope): boolean => {
  const decoded = toCartScope(claimed);
  if (Option.isNone(decoded) || cartScopeKey(decoded.value) !== cartScopeKey(scope)) {
    return false;
  }
  const [left, right] = [decoded.value.holder, scope.holder];
  return left.kind === 'GUEST' && right.kind === 'GUEST'
    ? left.continuity.guestEvidenceRef === right.continuity.guestEvidenceRef
    : true;
};

interface VerifiedContext {
  readonly answer: PurchasingContextAnswer;
  readonly checkoutAuthority?: 'READ' | 'PREPARE' | 'SUBMIT' | undefined;
  /** The moment the purchase-purpose context stops being current; the receipt never outlives it. */
  readonly validTo?: number | undefined;
}

const contextOutcome = (answer: PurchasingContextAnswer): VerifiedContext => ({ answer });

/**
 * Verifies the context through Customer Context and requires its verified subject to be the holder of the claimed
 * scope. The disclosure follows the right the context proved: a Guest holds read and prepare together; a profile
 * that proved only to prepare gets the acknowledgement of its own write, never the content of the Cart.
 */
export const verifyContextFor = Effect.fn('cartCandidateVerification.verifyContext')(function* verifyContext(
  calls: Pick<CandidateOwnerCalls, 'context'>,
  input: {
    readonly candidateDigest: string;
    readonly contextRef: string;
    readonly operation: 'PREPARE' | 'READ';
    readonly scope: CartScope;
  },
) {
  const purposeScope = toPurposeScope(input.scope);
  if (Option.isNone(purposeScope)) {
    return contextOutcome({ status: 'MISMATCH' });
  }
  const outcome = yield* calls.context({
    contextRef: input.contextRef,
    request: {
      candidateDigest: input.candidateDigest,
      operation: input.operation,
      purpose: 'PURCHASE',
      scope: purposeScope.value,
    },
  });
  const answer = callAnswer(outcome);
  if (Option.isNone(answer)) {
    return contextOutcome({ status: 'UNAVAILABLE' });
  }
  const refusal = Match.value(answer.value).pipe(
    Match.tags({
      PURCHASE_CONTEXT_MISMATCH: (): PurchasingContextAnswer => ({ status: 'MISMATCH' }),
      PURCHASE_CONTEXT_NOT_AUTHORIZED: (): PurchasingContextAnswer => ({ status: 'NOT_AUTHORIZED' }),
      PURCHASE_CONTEXT_UNAVAILABLE: (): PurchasingContextAnswer => ({ status: 'UNAVAILABLE' }),
    }),
    Match.option,
  );
  if (Option.isSome(refusal)) {
    return contextOutcome(refusal.value);
  }
  const verifiedEvidence = Match.value(answer.value).pipe(
    Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }) => evidence),
    Match.option,
  );
  if (Option.isNone(verifiedEvidence)) {
    return contextOutcome({ status: 'UNAVAILABLE' });
  }
  const verified = verifiedEvidence.value;
  const subject = verified.subjectAuthority;
  const now = yield* trustedNowAtLatest.pipe(Effect.option);
  if (Option.isNone(now)) {
    return contextOutcome({ status: 'UNAVAILABLE' });
  }
  if (
    verified.candidateDigest !== input.candidateDigest ||
    verified.operation !== input.operation ||
    verified.contextRef !== input.contextRef ||
    !sameScope(verified.scope, input.scope) ||
    !subjectIsHolder(subject, input.scope)
  ) {
    return contextOutcome({ status: 'MISMATCH' });
  }
  const validTo = epochOf(verified.currentness.validTo);
  if (validTo <= DateTime.toEpochMillis(now.value)) {
    return contextOutcome({ status: 'NOT_AUTHORIZED' });
  }
  const readsContent =
    subject.kind === 'GUEST' || input.operation === 'READ' || subject.permission.endsWith('.cart.read');
  const disclosure = readsContent ? 'CONTENT' : 'ACKNOWLEDGEMENT_ONLY';
  return {
    answer: { disclosure, status: 'VERIFIED' },
    checkoutAuthority: verified.checkoutAuthority,
    validTo,
  } satisfies VerifiedContext;
});

/** Whether the Pricing decision the edge presented prices exactly the occurrences, selections and quantities asked. */
const equalVoucherChoices = Schema.toEquivalence(PricingVoucherChoicesSchema);
const samePricingRequest = Schema.toEquivalence(PurchasePurposePricingVerificationRequestSchema);
const sameVoucherChoices = (
  left: PricingVoucherChoices | undefined,
  right: PricingVoucherChoices | undefined,
): boolean => (left === undefined || right === undefined ? left === right : equalVoucherChoices(left, right));

const decisionCoversCandidate = (
  request: PurchasePurposePricingVerificationRequest,
  candidate: {
    readonly choices: CartChoices | undefined;
    readonly occurrences: readonly {
      readonly occurrenceId: string;
      readonly resulting: { readonly amount: string };
      readonly selection: CatalogSelection;
    }[];
  },
): boolean => {
  const { lines } = request.decision;
  const { occurrences } = candidate;
  return (
    // The held Voucher choices are the candidate's own: a decision priced with other ones prices another purchase.
    sameVoucherChoices(request.decision.voucherChoices, candidate.choices?.vouchers) &&
    lines.length === occurrences.length &&
    occurrences.every((occurrence) => {
      const line = lines.find(({ occurrenceId }) => occurrenceId === occurrence.occurrenceId);
      return (
        line !== undefined &&
        sameSelection(line.catalog.selection, occurrence.selection) &&
        amountIsSame(line.catalog.quantity.resulting, occurrence.resulting.amount)
      );
    })
  );
};

type CurrentPricing = Extract<PurchasePurposePricingVerificationResponse, { status: 'CURRENT' }>;
const isVoucherOutcome = Schema.is(PurchasePurposeVoucherOutcomeSchema);

const issuedForCandidate = (
  response: CurrentPricing,
  asked: PurchasePurposePricingVerificationRequest,
  scope: CartScope,
) =>
  response.candidateDigest === asked.candidateDigest &&
  response.operation === asked.operation &&
  subjectIsHolder(response.subject, scope);

/** Retain only the price baseline. The CART benefit belongs to this verification, never to the next one. */
const termsOf = (
  response: CurrentPricing,
  asked: PurchasePurposePricingVerificationRequest,
  now: DateTime.DateTime,
): { readonly terms: PricingProposedTermsSnapshot; readonly voucher?: CartVoucherResult } | undefined => {
  const { authority, materialSnapshotId, promotion, result, termsRef } = response.terms;
  if (
    termsRef !== asked.termsRef ||
    result.currencyCode !== asked.decision.currencyCode ||
    !isStillValid(response.validUntil, now)
  ) {
    return undefined;
  }
  const terms = { authority, materialSnapshotId, result, termsRef };
  const cartVoucherId = asked.decision.voucherChoices?.cartVoucherId;
  const cart =
    promotion.kind === 'APPLICATION_SET' ? promotion.voucherOutcomes.filter(({ slot }) => slot === 'CART') : [];
  if (cartVoucherId === undefined) {
    return cart.length === 0 ? { terms } : undefined;
  }
  const [only] = cart;
  if (cart.length !== 1 || !isVoucherOutcome(only) || only.voucherId !== cartVoucherId) {
    return undefined;
  }
  if (only.outcome !== 'APPLIED') {
    return { terms, voucher: { kind: 'NOT_APPLIED' } };
  }
  if (only.discount === undefined || only.discount.currencyCode !== result.currencyCode) {
    return undefined;
  }
  const { amount, amountBasis, currencyCode } = only.discount;
  return { terms, voucher: { discount: { amount, amountBasis, currencyCode }, kind: 'APPLIED' } };
};

type CurrentTax = Extract<PurchasePurposeTaxVerificationResponse, { status: 'CURRENT' }>;

/**
 * TAX rechecks Pricing itself. Ask only for the same candidate and Pricing request the edge presented, and keep only
 * a CURRENT answer with owner-verified evidence for this holder. Its terms still have to match Pricing's own answer.
 */
const verifyTax = Effect.fn('cartCandidateVerification.verifyTax')(function* verifyMerchandiseTax(
  calls: Pick<CandidateOwnerCalls, 'tax'>,
  tax: PurchasePurposeTaxVerificationRequest | undefined,
  pricing: PurchasePurposePricingVerificationRequest,
  scope: CartScope,
) {
  if (tax === undefined || !samePricingRequest(tax.pricing, pricing)) {
    return Option.none<CurrentTax>();
  }
  const response = Option.getOrUndefined(callAnswer(yield* calls.tax(tax)));
  if (
    response?.status !== 'CURRENT' ||
    response.candidateDigest !== pricing.candidateDigest ||
    response.evidenceRef !== tax.evidenceRef ||
    !response.verifiedForReadiness ||
    !subjectIsHolder(response.subject, scope)
  ) {
    return Option.none<CurrentTax>();
  }
  return Option.some(response);
});

const verifiedTaxOf = (response: CurrentTax, terms: PricingProposedTermsSnapshot) => {
  if (response.pricingTermsRef !== terms.termsRef) {
    return Option.none<CartTaxStatement>();
  }
  const { displayMode } = response;
  return Match.value(response.tax).pipe(
    Match.tag('SELLER_NOT_VAT_PAYER', () =>
      Option.some<CartTaxStatement>({ displayMode, tax: { kind: 'SELLER_NOT_VAT_PAYER' } }),
    ),
    Match.tag('TAX_AMOUNT', ({ purchaseTaxTotal }) =>
      purchaseTaxTotal.currency === terms.result.currencyCode
        ? Option.some<CartTaxStatement>({
            displayMode,
            tax: { amount: purchaseTaxTotal.amount, currencyCode: purchaseTaxTotal.currency, kind: 'TAX_AMOUNT' },
          })
        : Option.none<CartTaxStatement>(),
    ),
    Match.exhaustive,
  );
};

type MutableAnswers = {
  -readonly [Key in keyof Omit<CartCandidateAnswers, 'disclosure'>]: Omit<CartCandidateAnswers, 'disclosure'>[Key];
};

/** What the Cart's recording of one candidate judgement kept, to seal. */
interface CandidateRecorder {
  readonly answers: () => Omit<CartCandidateAnswers, 'disclosure'>;
  /** The earliest moment a recorded owner answer stops being current. */
  readonly notAfter: () => number | undefined;
}

/**
 * The owner ports of the verification: each verifies what the edge presented as the storefront workload, and records
 * the answer it gave. An owner with no published verification operation answers `UNAVAILABLE` and records nothing.
 */
export const verifyingOwnerPorts = (
  calls: CandidateOwnerCalls,
  input: {
    readonly candidateDigest: string;
    readonly context: Extract<PurchasingContextAnswer, { status: 'VERIFIED' }>;
    readonly contextRef: string;
    readonly evidence: VerifyChangeCandidateRequest['ownerEvidence'];
    readonly operation: 'PREPARE' | 'READ';
    readonly scope: CartScope;
    readonly validTo: number | undefined;
  },
) => {
  const preparations = new Map<string, CatalogPreparationAnswer>();
  let pricing: WholeCandidatePricingAnswer | undefined;
  let assortmentAnswer: OccurrenceVerdictsAnswer | undefined;
  let availabilityAnswer: OccurrenceVerdictsAnswer | undefined;
  let quantityAnswer: OccurrenceVerdictsAnswer | undefined;
  let currencyAnswer: WholeCandidateVerdictAnswer | undefined;
  let paymentTermsAnswer: WholeCandidateVerdictAnswer | undefined;
  let notAfter = input.validTo;
  const narrow = (moment: number) => {
    if (notAfter === undefined || moment < notAfter) {
      notAfter = moment;
    }
  };
  const verifiers = evidenceVerifiers(calls, input, narrow);
  const prepare = Effect.fn('cartCandidateVerification.prepareCatalog')(function* prepareQuantity(request: {
    readonly amount: string;
    readonly selection: CatalogSelection;
  }) {
    const { amount, selection } = request;
    const outcome = yield* calls.catalog({ items: [{ amount, purpose: 'CART_VALIDATION', selection }] });
    const batch = callAnswer(outcome);
    const handoff = Option.isSome(batch) && batch.value.items.length === 1 ? batch.value.items[0] : undefined;
    const answer: CatalogPreparationAnswer =
      handoff === undefined ? { status: 'UNAVAILABLE' } : catalogPreparationOf(handoff);
    preparations.set(yield* catalogEntryKey(amount, selection), answer);
    return answer;
  });
  const priceOnce = Effect.fn('cartCandidateVerification.priceOnce')(function* verifyPricing(
    candidate: Parameters<typeof decisionCoversCandidate>[1],
    held: PricingProposedTermsSnapshot | undefined,
  ) {
    // The terms the customer confirmed are the Cart's own state, never a claim of the edge: whatever the presented
    // evidence states as previous terms is dropped, and Pricing is asked about the held ones.
    const evidence = input.evidence.pricing;
    const unavailable: WholeCandidatePricingAnswer = { status: 'UNAVAILABLE' };
    if (
      evidence === undefined ||
      evidence.candidateDigest !== input.candidateDigest ||
      evidence.contextRef !== input.contextRef ||
      evidence.operation !== input.operation ||
      !sameScope(evidence.scope, input.scope) ||
      !decisionCoversCandidate(evidence, candidate)
    ) {
      return unavailable;
    }
    const { previousTerms: _claimed, ...presented } = evidence;
    const asked: PurchasePurposePricingVerificationRequest =
      held === undefined
        ? presented
        : { ...presented, previousTerms: { result: held.result, termsRef: held.termsRef } };
    // Both verifiers already have their complete requests. TAX rechecks Pricing itself; neither owner can vouch for
    // the other. Only combine their answers after Pricing has verified this holder, candidate and operation.
    // A refusal closes this verification's scope without waiting for a TAX answer it cannot use.
    const tax = yield* Effect.forkScoped(verifyTax(calls, input.evidence.tax, evidence, input.scope));
    const response = Option.getOrUndefined(callAnswer(yield* calls.pricing(asked)));
    if (response === undefined) {
      return unavailable;
    }
    if (response.status === 'NOT_PRICED') {
      const rejected: WholeCandidatePricingAnswer = { reason: 'NOT_PURCHASABLE', status: 'REJECTED' };
      return response.outcome === 'NO_APPLICABLE_PRICE' ? rejected : unavailable;
    }
    if (response.status === 'REJECTED') {
      // Pricing knows the request is not this holder's or this context's: a refusal like any other owner's, no outage.
      return { reason: 'CONTEXT_MISMATCH', status: 'REJECTED' } as const satisfies WholeCandidatePricingAnswer;
    }
    if (response.status !== 'CURRENT') {
      return unavailable;
    }
    if (!issuedForCandidate(response, asked, input.scope)) {
      // Terms Pricing issued to another holder, candidate or operation are no terms of this one.
      return { reason: 'CONTEXT_MISMATCH', status: 'REJECTED' } as const satisfies WholeCandidatePricingAnswer;
    }
    const now = yield* trustedNowAtLatest.pipe(Effect.option);
    if (Option.isNone(now)) {
      return unavailable;
    }
    const verified = termsOf(response, asked, now.value);
    if (verified === undefined) {
      return unavailable;
    }
    narrow(epochOf(response.validUntil));
    const { terms } = verified;
    const taxAnswer = yield* Fiber.join(tax);
    const taxStatement = taxAnswer.pipe(Option.flatMap((currentTax) => verifiedTaxOf(currentTax, terms)));
    // Pricing's own classification of the change from the held terms, sealed only when it is about exactly these two.
    const { materialChange } = response;
    const classified =
      held !== undefined &&
      materialChange !== undefined &&
      materialChange.previousSnapshotId === held.materialSnapshotId &&
      materialChange.currentSnapshotId === terms.materialSnapshotId;
    const priced = {
      ...verified,
      coveredOccurrenceIds: terms.result.lines.map((line) => line.occurrenceId),
      currencyCode: terms.result.currencyCode,
      status: 'PRICED',
    } as const;
    const classifiedPriced = classified ? { ...priced, materialChange } : priced;
    return Option.match(taxStatement, {
      onNone: (): WholeCandidatePricingAnswer => ({ ...classifiedPriced, merchandiseTax: 'NOT_ESTABLISHED' }),
      onSome: (statement): WholeCandidatePricingAnswer => ({
        ...classifiedPriced,
        merchandiseTax: 'VERIFIED',
        taxStatement: statement,
      }),
    });
  });
  const evaluatePricing = Effect.fn('cartCandidateVerification.verifyPricing')(function* evaluate(request: {
    readonly choices?: CartChoices | undefined;
    readonly occurrences: Parameters<typeof decisionCoversCandidate>[1]['occurrences'];
    readonly previousTerms?: PricingProposedTermsSnapshot | undefined;
  }) {
    const answer = yield* priceOnce(
      { choices: request.choices, occurrences: request.occurrences },
      request.previousTerms,
    ).pipe(Effect.scoped);
    pricing = answer;
    return answer;
  });
  const ports: CartOwnerPortSet = {
    assortment: {
      decide: (request) =>
        verifiers.assortment(request).pipe(
          Effect.map((answer) => {
            assortmentAnswer = answer;
            return answer;
          }),
        ),
    },
    availability: {
      assess: (request) =>
        verifiers.availability(request).pipe(
          Effect.map((answer) => {
            availabilityAnswer = answer;
            return answer;
          }),
        ),
    },
    catalog: { prepare },
    paymentTerms: {
      verify: (request) =>
        verifiers.paymentTerms(request).pipe(
          Effect.map((answer) => {
            paymentTermsAnswer = answer;
            return answer;
          }),
        ),
    },
    pricing: { evaluate: evaluatePricing },
    purchaseCurrency: {
      verify: () =>
        verifiers.currency().pipe(
          Effect.map((answer) => {
            currencyAnswer = answer;
            return answer;
          }),
        ),
    },
    purchasingContext: { verify: () => Effect.succeed(input.context) },
    quantityResolution: {
      resolve: (request) =>
        verifiers.quantity(request).pipe(
          Effect.map((answer) => {
            quantityAnswer = answer;
            return answer;
          }),
        ),
    },
  };
  const recorder: CandidateRecorder = {
    answers: () => {
      const answers: MutableAnswers = { catalog: Array.from(preparations, ([key, answer]) => ({ answer, key })) };
      if (assortmentAnswer !== undefined) {
        answers.assortment = assortmentAnswer;
      }
      if (availabilityAnswer !== undefined) {
        answers.availability = availabilityAnswer;
      }
      if (quantityAnswer !== undefined) {
        answers.quantityResolution = quantityAnswer;
      }
      if (pricing !== undefined) {
        answers.pricing = pricing;
      }
      if (currencyAnswer !== undefined) {
        answers.purchaseCurrency = currencyAnswer;
      }
      if (paymentTermsAnswer !== undefined) {
        answers.paymentTerms = paymentTermsAnswer;
      }
      return answers;
    },
    notAfter: () => notAfter,
  };
  return { ports, recorder };
};

export const ownerOfRefusal = (
  verdicts: readonly CartOwnerVerdict[],
): { readonly owner: CartOwnerKey; readonly status: 'REJECTED' | 'UNVERIFIABLE' } | undefined => {
  const refused = verdicts.find(({ outcome }) => outcome === 'REJECTED');
  const stopped = refused ?? verdicts.find(({ outcome }) => outcome === 'UNVERIFIABLE');
  return stopped === undefined || stopped.outcome === 'CURRENT'
    ? undefined
    : { owner: stopped.owner, status: stopped.outcome };
};

/** The Cart state a verification judges against, read in one short transaction before any owner is asked. */
export interface CandidateState {
  readonly baseline?: PricingProposedTermsSnapshot | undefined;
  readonly checkoutChoices?: CheckoutChoices | undefined;
  readonly held?: CartDraft | undefined;
}

export const decisionRefusal = (decision: ReturnType<typeof decideAdmission>) =>
  decision.kind === 'ADMITTED' ? undefined : ownerOfRefusal(decision.verdicts);

/** What stops a price confirmation: a Pricing owner that is not current, or terms Pricing did not issue; never TAX (#1958). */
const confirmationRefusal = (evaluation: Effect.Success<ReturnType<typeof evaluateCandidate>>) => {
  const priced = ownerOfRefusal(evaluation.verdicts.filter(({ owner }) => owner === 'PRICING'));
  if (priced !== undefined) {
    return priced;
  }
  return evaluation.terms === undefined ? ({ owner: 'PRICING', status: 'UNVERIFIABLE' } as const) : undefined;
};

/** Which owner stops the candidate for this kind of change, if any; a read is never stopped, only described. */
const refusalOf = (
  kind: VerifyChangeCandidateRequest['change']['kind'],
  evaluation: Effect.Success<ReturnType<typeof evaluateCandidate>>,
  occurrences: readonly ProjectedOccurrence[],
) => {
  if (kind === 'CONFIRM_PRICE') {
    return Option.fromNullishOr(confirmationRefusal(evaluation));
  }
  if (kind === 'READ') {
    return Option.none();
  }
  return Option.fromNullishOr(decisionRefusal(decideAdmission(evaluation, occurrences)));
};

const baseHolds = (base: VerifyChangeCandidateRequest['base'], held: CartDraft | undefined): boolean => {
  if (base.kind === 'NO_OPEN_CART') {
    return held === undefined;
  }
  return held?.cartRef.resourceId === base.cartRef.resourceId && held.revisionRef.revision === base.revision;
};

/** The Cart is no longer at the revision the candidate was based on, or holds nothing a change can name. */
const cartConflicts = (request: VerifyChangeCandidateRequest, held: CartDraft | undefined): boolean =>
  !baseHolds(request.base, held) || (request.change.kind !== 'ADD' && held === undefined);

/** What judging a candidate against the owners came to: a conflict with the Cart, the owner that stopped it, or its answers. */
type CandidateJudgement =
  | { readonly kind: 'CONFLICT' }
  | { readonly kind: 'REFUSED'; readonly refusal: NonNullable<ReturnType<typeof ownerOfRefusal>> }
  | {
      readonly answers: Omit<CartCandidateAnswers, 'disclosure'>;
      readonly kind: 'SEALABLE';
      readonly notAfter: number | undefined;
    };

const judgeCandidate = Effect.fn('cartCandidateVerification.judge')(function* judgeAgainstOwners(input: {
  readonly calls: CandidateOwnerCalls;
  readonly candidateDigest: string;
  readonly candidateMaterial: string;
  readonly request: VerifyChangeCandidateRequest;
  readonly state: CandidateState;
  readonly verified: {
    readonly context: Extract<PurchasingContextAnswer, { status: 'VERIFIED' }>;
    readonly validTo: number | undefined;
  };
}) {
  const { calls, candidateDigest, candidateMaterial, request, state, verified } = input;
  const { change } = request;
  const { held } = state;
  const verifiedContext = verified.context;
  if (cartConflicts(request, held)) {
    return { kind: 'CONFLICT' } as const satisfies CandidateJudgement;
  }
  const newIdCount = Match.value(change).pipe(
    Match.when({ kind: 'ADD' }, ({ additions }) => additions.length),
    Match.when({ kind: 'CHANGE' }, () => 1),
    Match.orElse(() => 0),
  );
  const ids = [...(yield* newOccurrenceIdsOf(candidateDigest, newIdCount).pipe(Effect.orDie))];
  const projection =
    change.kind === 'ADD' || change.kind === 'CHANGE' || change.kind === 'CHOICE'
      ? projectCartChange(held?.entries ?? [], change, () => ids.shift() ?? '')
      : undefined;
  if (projection?.kind === 'UNKNOWN_OCCURRENCE') {
    return { kind: 'CONFLICT' } as const satisfies CandidateJudgement;
  }
  const occurrences: readonly ProjectedOccurrence[] =
    projection?.occurrences ?? (held?.entries ?? []).map(retainedOccurrence);
  const { ports, recorder } = verifyingOwnerPorts(calls, {
    candidateDigest,
    context: verifiedContext,
    contextRef: request.contextRef,
    evidence: request.ownerEvidence,
    operation: request.operation,
    scope: request.scope,
    validTo: verified.validTo,
  });
  const whole = change.kind === 'READ' || change.kind === 'CHOICE';
  // A changed choice judges the whole candidate: every held occurrence counts, as a new one does.
  const judgedOccurrences = change.kind === 'CHOICE' ? occurrences.map((o) => ({ ...o, material: true })) : occurrences;
  const judged = {
    candidateMaterial,
    choices: choicesOfCandidate(held?.choices, change, occurrences),
    contextRef: request.contextRef,
    occurrences: judgedOccurrences,
    prepare: whole ? 'ALL' : 'MATERIAL',
    scope: request.scope,
  } as const;
  const evaluation = yield* evaluateCandidate(
    ports,
    state.baseline === undefined ? judged : { ...judged, previousTerms: state.baseline },
  );
  const refusal = refusalOf(change.kind, evaluation, judgedOccurrences);
  if (Option.isSome(refusal)) {
    return { kind: 'REFUSED', refusal: refusal.value } as const satisfies CandidateJudgement;
  }
  return {
    answers: recorder.answers(),
    kind: 'SEALABLE',
    notAfter: recorder.notAfter(),
  } as const satisfies CandidateJudgement;
});

/**
 * Verifies the evidence of one candidate and answers with the sealed receipt, or with the one owner that stopped it.
 * The write it will authorize is never done here: this reads, asks the owners and seals.
 */
export const verifyPurchaseCandidate = Effect.fn('cartCandidateVerification.verify')(function* verifyCandidate(input: {
  readonly calls: CandidateOwnerCalls;
  readonly key: CartCandidateReceiptKey;
  readonly request: VerifyChangeCandidateRequest;
  readonly state: CandidateState;
}) {
  const { calls, key, request, state } = input;
  const material = {
    base: request.base,
    change: request.change,
    operation: request.operation,
    scope: request.scope,
    version: 'cart-change-candidate.v1',
  } as const satisfies CartChangeCandidateMaterial;
  const { candidateDigest, candidateMaterial } = yield* Effect.all(
    {
      candidateDigest: candidateDigestOf(material),
      candidateMaterial: encodeCartChangeCandidateMaterial(material),
    },
    { concurrency: 2 },
  ).pipe(Effect.orDie);
  const verified = yield* verifyContextFor(calls, {
    candidateDigest,
    contextRef: request.contextRef,
    operation: request.operation,
    scope: request.scope,
  });
  const verifiedContext = verified.answer;
  if (verifiedContext.status !== 'VERIFIED') {
    const status = verifiedContext.status === 'UNAVAILABLE' ? 'UNVERIFIABLE' : 'REJECTED';
    return { owner: 'PURCHASING_CONTEXT', status } as const satisfies VerifyPurchaseCandidateResponse;
  }
  const binding: CartReceiptBinding = {
    sellingLegalEntityId: request.scope.sellingLegalEntityId,
    storefrontId: request.scope.storefrontId,
    tenantId: request.scope.tenantId,
  };
  const seal = Effect.fn('cartCandidateVerification.seal')(function* sealAnswers(
    answers: Omit<CartCandidateAnswers, 'disclosure'>,
    notAfter: number | undefined,
  ) {
    const disclosed = { ...answers, disclosure: verifiedContext.disclosure };
    const { candidateReceipt, expiresAt } = yield* sealCartCandidateReceipt(key, binding, {
      answers:
        verified.checkoutAuthority === undefined
          ? disclosed
          : { ...disclosed, checkoutAuthority: verified.checkoutAuthority },
      contextRef: request.contextRef,
      digest: candidateDigest,
      notAfter,
      operation: request.operation,
    });
    return {
      candidateReceipt,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      status: 'VERIFIED',
    } as const satisfies VerifyPurchaseCandidateResponse;
  });
  const { change } = request;
  if (
    change.kind === 'REMOVE' ||
    (request.replay === true && request.operation === 'PREPARE') ||
    (change.kind === 'READ' && request.base.kind === 'NO_OPEN_CART')
  ) {
    // A repeat of a change the Cart recorded needs the authority too: a replay answers from the record, never from owners.
    // A removal needs the authority and nothing else: no owner is asked, and no outage of one can stop it. The first
    // read, which states no open Cart because it has yet to learn the revision, judges no owner either: it shows only
    // what the read right entitles the caller to, and it is fenced by no state.
    return yield* seal({ catalog: [] }, verified.validTo);
  }
  const judgement = yield* judgeCandidate({
    calls,
    candidateDigest,
    candidateMaterial,
    request,
    state,
    verified: { context: verifiedContext, validTo: verified.validTo },
  });
  if (judgement.kind === 'CONFLICT') {
    return { status: 'CONFLICT' } as const satisfies VerifyPurchaseCandidateResponse;
  }
  if (judgement.kind === 'REFUSED') {
    return judgement.refusal satisfies VerifyPurchaseCandidateResponse;
  }
  const checkoutChoices = yield* collectCheckoutEvidence(request, verified.checkoutAuthority, state.checkoutChoices);
  const answers = checkoutChoices === undefined ? judgement.answers : { ...judgement.answers, checkoutChoices };
  // Only an owner-verified ordinary Guest decision can be carried into the immutable submission.
  // Exclude the caller's previous-terms claim and the separate purchase-purpose bearer credential.
  const priced = answers.pricing;
  const requestPricing = request.ownerEvidence.pricing;
  if (
    checkoutChoices !== undefined &&
    verified.checkoutAuthority === 'SUBMIT' &&
    priced?.status === 'PRICED' &&
    priced.terms?.authority.kind === 'ORDINARY_CURRENT' &&
    requestPricing?.subject.kind === 'GUEST'
  ) {
    const { decision, subject } = requestPricing;
    return yield* seal({ ...answers, currentDecision: { decision, subject } }, judgement.notAfter);
  }
  return yield* seal(answers, judgement.notAfter);
});
