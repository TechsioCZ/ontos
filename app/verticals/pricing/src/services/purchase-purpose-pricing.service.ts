/**
 * Pricing's purchase-purpose whole-candidate answer (#898, E29, ADR-0041 first hop).
 *
 * Pricing never takes the claims of the request as facts. It asks Customer Context to verify the purchase-purpose
 * context it was handed, binds the verified subject to its own first-hop actor, and only then prices the exact
 * candidate once, with the existing whole-candidate evaluation and its final fence. The answer is the published
 * pre-Tax amounts of that one evaluation with a reference for the terms, never a sum of held line prices and never
 * a zero in place of an answer that is missing.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { PricingInstantSchema } from '@app/pricing-contracts/domain/currency-support';
import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeContextEvidence } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  VerifyPurchasePurposeContextRequest,
  VerifyPurchasePurposeContextResponse,
} from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type {
  PurchasePurposePricingNotPricedSchema,
  PurchasePurposePricingPricedSchema,
  PurchasePurposePricingRejectedSchema,
  PurchasePurposePricingUnavailableSchema,
  PurchasePurposePricingResponse,
  PurchasePurposePricingRequest,
  PurchasePurposePricingVerificationRequest,
  PurchasePurposePricingVerificationResponse,
  PurchasePurposeContribution,
  PurchasePurposePricingVerifiedSubject,
  PurchasePurposePromotionStatement,
  PurchasePurposeVoucherOutcome,
  PurchasePurposeTerms,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import {
  PricingProposedTermsComparisonRequestSchema,
  comparePricingProposedTerms,
} from '@app/pricing-contracts/domain/price-reconfirmation';
import type { PricingProposedTermsSnapshot } from '@app/pricing-contracts/domain/price-reconfirmation';
import type { PricingCommercialTotalSafeProjection } from '@app/pricing-contracts/domain/commercial-total';
import { PricingPurchaseContextVerificationEvidenceSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { PricingPurchaseContextVerificationEvidence } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { contributionsOf } from './purchase-purpose-contributions.ts';
import { PromotionMerchandiseApplicationSetSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import type { PromotionMerchandiseApplicationSet } from '@app/pricing-contracts/domain/promotion-application-set';
import { PricingCommercialScopeSchema } from '@app/pricing-contracts/domain/pricing-commercial-scope';
import { PricingCatalogSelectionSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingQuotationIssued } from '@app/pricing-contracts/domain/quotation';
import { Context, DateTime, Effect, Match, Option, Schema } from 'effect';

import type { PurchasePurposeContextVerifierService } from '../integrations/purchase-purpose-context-verifier.ts';
import type { IsPurchaseCandidateAdmitted } from '../persistence/purchase-candidate-admission-persistence.ts';
import type {
  FindValidPricingQuotations,
  PurchasePurposeQuotationSubject,
} from '../persistence/purchase-purpose-quotation-lookup.ts';
import { PRICING_PROMOTION_BASIS_MISSING } from './pricing-promotion-voucher-rejected.ts';
import type { PricingPromotionRejection } from './pricing-promotion-voucher-rejected.ts';
import type {
  CurrentPricingDecisionPurchasePurpose,
  CurrentPricingDecisionScopeViolation,
} from './current-pricing-decision-evaluation.service.ts';

const REFERENCE_PREFIX = 'ccc:purchase-';
const sha256Hex = (value: string): string =>
  Array.from(sha256(utf8ToBytes(value)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The first-hop actor of this request, from the receiving operation's own verified context. */
export interface PurchasePurposePricingTrustedScope {
  readonly legalEntityId: string;
  readonly principalId: string;
  /** The first-hop actor is the Commerce Storefront API acting as the managed storefront client, never a customer session. */
  readonly storefrontApiActor: boolean;
  readonly storefrontId: string | undefined;
  /** The receiving actor is the Storefront application's own workload, never a customer session. */
  readonly storefrontWorkload: boolean;
  readonly tenantId: string;
}

type IssueBasis = Pick<
  PurchasePurposePricingRequest,
  'candidateDigest' | 'contextRef' | 'decision' | 'grossBasis' | 'operation' | 'purpose' | 'scope' | 'subject'
>;

const decodeEvidence = Schema.decodeUnknownOption(PricingPurchaseContextVerificationEvidenceSchema);

/**
 * The display-shaped evidence the whole evaluation and its final fence consume, derived deterministically from the
 * verified purchase-purpose evidence: issue and every replay state the same references, only the clock is new. No
 * field is invented; each reference names the owner fact it comes from.
 */
export const displayEvidenceOf = (
  basis: IssueBasis,
  verified: PurchasePurposeContextEvidence,
  operationTime: string,
): PricingPurchaseContextVerificationEvidence | undefined => {
  const { decision, subject } = basis;
  const { purchasingContext } = decision;
  const { subjectAuthority } = verified;
  const common = {
    currentness: {
      evaluatedAt: operationTime,
      observedAt: verified.currentness.evaluatedAt,
      validFrom: verified.currentness.validFrom,
      validTo: verified.currentness.validTo,
    },
    ownerRef: purchasingContext.contextRef,
    ownerRevisionRef: purchasingContext.contextRevision,
    verificationRef: `${REFERENCE_PREFIX}verification:${basis.candidateDigest}:${sha256Hex(basis.contextRef).slice(0, 32)}`,
    verifiedScope: {
      channelId: decision.commercialScope.channelId,
      legalEntityId: decision.commercialScope.sellingLegalEntityId,
      marketId: decision.commercialScope.marketId,
      tenantId: decision.tenantId,
    },
  };
  if (subjectAuthority.kind === 'PROFILE' && subject.kind === 'PROFILE') {
    return Option.getOrUndefined(
      decodeEvidence({
        ...common,
        subjectAuthority: {
          actorPrincipalId: subjectAuthority.principalId,
          kind: 'PROFILE',
          partyAuthorityRef: `${REFERENCE_PREFIX}subject:${subjectAuthority.subjectResourceId}`,
          partyAuthorityRevisionRef: purchasingContext.contextRevision,
          subject,
          subjectAuthorityRef: `${REFERENCE_PREFIX}permission:${subjectAuthority.permission}`,
          subjectAuthorityRevisionRef: purchasingContext.contextRevision,
        },
      }),
    );
  }
  if (subjectAuthority.kind === 'GUEST' && subject.kind === 'GUEST') {
    return Option.getOrUndefined(
      decodeEvidence({
        ...common,
        subjectAuthority: {
          guestEvidenceAuthorityRef: subject.guestEvidenceRef,
          guestSessionAuthorityRef: subjectAuthority.guestSessionRef,
          kind: 'GUEST',
          subject,
          subjectAuthorityRevisionRef: `${purchasingContext.contextRevision}:${subjectAuthority.revision}`,
        },
      }),
    );
  }
  return undefined;
};

/** The one way the final fence replays the purchase context of a purpose request: through its owner, again. */
export interface PurchasePurposeContextReplayService {
  /** Evidence in the display shape for this operation time, or none when the owner no longer verifies it. */
  readonly replay: (operationTime: string) => Effect.Effect<Option.Option<PricingPurchaseContextVerificationEvidence>>;
}

export class PurchasePurposeContextReplay extends Context.Service<
  PurchasePurposeContextReplay,
  PurchasePurposeContextReplayService
>()('@app/pricing/services/purchase-purpose-pricing.service/PurchasePurposeContextReplay') {}

const contextRequestOf = (
  basis: Pick<IssueBasis, 'candidateDigest' | 'contextRef' | 'operation' | 'purpose' | 'scope'>,
): VerifyPurchasePurposeContextRequest => ({
  contextRef: basis.contextRef,
  request: {
    candidateDigest: basis.candidateDigest,
    operation: basis.operation,
    purpose: basis.purpose,
    scope: basis.scope,
  },
});

/** The subject this owner verified the context for, as the consumer compares it with its own first-hop actor. */
const verifiedSubjectOf = (evidence: PurchasePurposeContextEvidence): PurchasePurposePricingVerifiedSubject =>
  evidence.subjectAuthority.kind === 'GUEST'
    ? { guestSessionRef: evidence.subjectAuthority.guestSessionRef, kind: 'GUEST' }
    : {
        kind: 'PROFILE',
        principalId: evidence.subjectAuthority.principalId,
        subjectResourceId: evidence.subjectAuthority.subjectResourceId,
      };

const sameScope = Schema.toEquivalence(PurchasePurposeScopeSchema);

/** The Profile resource a Pricing subject names: the retail Profile or the Counterparty it purchases for. */
const subjectResourceIdOf = (subject: Extract<IssueBasis['subject'], { readonly kind: 'PROFILE' }>): string =>
  subject.authorizationSubject.kind === 'RETAIL'
    ? subject.profileRef.resourceId
    : subject.authorizationSubject.counterpartyRef.resourceId;

/**
 * The subject the request states is the subject the owner verified the context for: the same Guest continuity or the same
 * Profile resource. The owner's answer is the fact; the subject of the request is only the claim it is checked against.
 */
const subjectIsVerified = (subject: IssueBasis['subject'], evidence: PurchasePurposeContextEvidence): boolean =>
  evidence.subjectAuthority.kind === 'GUEST'
    ? subject.kind === 'GUEST' && subject.guestSessionRef === evidence.subjectAuthority.guestSessionRef
    : subject.kind === 'PROFILE' && subjectResourceIdOf(subject) === evidence.subjectAuthority.subjectResourceId;

const echoesRequest = (basis: IssueBasis, evidence: PurchasePurposeContextEvidence): boolean =>
  evidence.candidateDigest === basis.candidateDigest &&
  evidence.contextRef === basis.contextRef &&
  evidence.operation === basis.operation &&
  evidence.purpose === basis.purpose &&
  sameScope(evidence.scope, basis.scope);

type Rejected = typeof PurchasePurposePricingRejectedSchema.Type;
type Unavailable = typeof PurchasePurposePricingUnavailableSchema.Type;
type NotPriced = typeof PurchasePurposePricingNotPricedSchema.Type;
type PurchasePurposePricedAnswer = typeof PurchasePurposePricingPricedSchema.Type;
type ContextVerification =
  | { readonly evidence: PurchasePurposeContextEvidence; readonly kind: 'VERIFIED' }
  | { readonly answer: Rejected | Unavailable; readonly kind: 'ANSWER' };

const unavailable = (candidateDigest: string, reason: Unavailable['reason']): Unavailable => ({
  candidateDigest,
  reason,
  retryable: true,
  status: 'UNAVAILABLE',
});
const rejected = (candidateDigest: string, reason: Rejected['reason']): Rejected => ({
  candidateDigest,
  reason,
  status: 'REJECTED',
});

/**
 * Verifies the context with its owner and binds the verified subject to the receiving actor. The first hop is the
 * Storefront workload for a Guest and for a signed-in customer alike (E29 D2): the holder is whoever the verified context
 * names, never the Principal of the request, and a customer's own session is refused before the context is read. Nothing
 * the request states is taken as fact.
 */
const verifyContextForActor = Effect.fn('PurchasePurposePricing.verifyContextForActor')(function* verifyForActor(
  basis: IssueBasis,
  trusted: PurchasePurposePricingTrustedScope,
  verifyContext: PurchasePurposeContextVerifierService['verify'],
  actor: 'FIRST_HOP' | 'VERIFIER',
  isAdmitted: IsPurchaseCandidateAdmitted,
): Effect.fn.Return<ContextVerification> {
  const { decision } = basis;
  const { candidateDigest } = basis;
  if (
    decision.tenantId !== trusted.tenantId ||
    decision.commercialScope.sellingLegalEntityId !== trusted.legalEntityId ||
    (actor === 'FIRST_HOP' && basis.scope.storefrontId !== trusted.storefrontId)
  ) {
    return { answer: rejected(candidateDigest, 'REQUEST_OUTSIDE_TRUSTED_SCOPE'), kind: 'ANSWER' };
  }
  if (actor === 'FIRST_HOP' && !(trusted.storefrontApiActor && trusted.storefrontWorkload)) {
    return { answer: rejected(candidateDigest, 'ACTOR_MISMATCH'), kind: 'ANSWER' };
  }
  const outcome: VerifyPurchasePurposeContextResponse | undefined = yield* verifyContext(contextRequestOf(basis)).pipe(
    Effect.catchTag('PurchasePurposeContextVerifierUnavailable', () => Effect.undefined),
  );
  if (outcome === undefined) {
    return { answer: unavailable(candidateDigest, 'CONTEXT_OWNER_UNAVAILABLE'), kind: 'ANSWER' };
  }
  const verification = Match.value(outcome).pipe(
    Match.tag('PURCHASE_CONTEXT_MISMATCH', (): ContextVerification => ({
      answer: rejected(candidateDigest, 'CONTEXT_MISMATCH'),
      kind: 'ANSWER',
    })),
    Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', (): ContextVerification => ({
      answer: rejected(candidateDigest, 'CONTEXT_NOT_AUTHORIZED'),
      kind: 'ANSWER',
    })),
    Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', (): ContextVerification => ({
      answer: unavailable(candidateDigest, 'CONTEXT_OWNER_UNAVAILABLE'),
      kind: 'ANSWER',
    })),
    Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }): ContextVerification => {
      if (!echoesRequest(basis, evidence)) {
        return { answer: unavailable(candidateDigest, 'CONTEXT_UNVERIFIABLE'), kind: 'ANSWER' };
      }
      // The workload is not the holder: it states the verified subject. A Guest continuity other than the one the request
      // names is not the one the workload speaks for; a Profile other than the one it names is a context mismatch below.
      if (
        actor === 'FIRST_HOP' &&
        evidence.subjectAuthority.kind === 'GUEST' &&
        !subjectIsVerified(basis.subject, evidence)
      ) {
        return { answer: rejected(candidateDigest, 'ACTOR_MISMATCH'), kind: 'ANSWER' };
      }
      if (!subjectIsVerified(basis.subject, evidence)) {
        return { answer: rejected(candidateDigest, 'CONTEXT_MISMATCH'), kind: 'ANSWER' };
      }
      const operationTime = DateTime.make(decision.operationTime);
      const { evaluatedAt, validFrom, validTo } = evidence.currentness;
      const current =
        Option.isSome(operationTime) &&
        DateTime.toEpochMillis(operationTime.value) >= DateTime.toEpochMillis(DateTime.makeUnsafe(validFrom)) &&
        DateTime.toEpochMillis(operationTime.value) < DateTime.toEpochMillis(DateTime.makeUnsafe(validTo)) &&
        DateTime.toEpochMillis(operationTime.value) <= DateTime.toEpochMillis(DateTime.makeUnsafe(evaluatedAt));
      return current
        ? { evidence, kind: 'VERIFIED' }
        : { answer: rejected(candidateDigest, 'CONTEXT_NOT_CURRENT_AT_OPERATION_TIME'), kind: 'ANSWER' };
    }),
    Match.exhaustive,
  );
  // A signed-in customer is priced for only after that customer's own session asked this owner for exactly this
  // candidate and context (E29 Q2, ADR-0041): the workload finds the facts, it never stands in for the customer. The
  // verification asks it too when the candidate holds a Voucher choice, because that choice is carried to Promotion
  // only for a holder Pricing itself admitted. A Guest has no session of its own and is unchanged.
  if (
    (actor === 'FIRST_HOP' || decision.voucherChoices !== undefined) &&
    verification.kind === 'VERIFIED' &&
    verification.evidence.subjectAuthority.kind === 'PROFILE'
  ) {
    const admitted = yield* isAdmitted({
      candidateDigest,
      contextRef: basis.contextRef,
      principalId: verification.evidence.subjectAuthority.principalId,
    }).pipe(Effect.catchTag('ReadHandlerUnavailable', () => Effect.undefined));
    if (admitted === undefined) {
      return { answer: unavailable(candidateDigest, 'CONTEXT_OWNER_UNAVAILABLE'), kind: 'ANSWER' };
    }
    if (!admitted) {
      return { answer: rejected(candidateDigest, 'ACTOR_MISMATCH'), kind: 'ANSWER' };
    }
  }
  return verification;
});

type Voucher = NonNullable<IssueBasis['decision']['voucherChoices']>;

/** Which slot of the candidate each held Voucher choice occupies: the choice is the customer's, the outcome Promotion's. */
interface HeldVoucher {
  readonly occurrenceId?: string;
  readonly slot: 'CART' | 'PRODUCT' | 'SHIPPING';
  readonly voucherId: string;
}

const heldVouchers = (choices?: Voucher): readonly HeldVoucher[] => {
  const held: HeldVoucher[] = (choices?.product ?? []).map(({ occurrenceId, voucherId }) => ({
    occurrenceId,
    slot: 'PRODUCT',
    voucherId,
  }));
  if (choices?.cartVoucherId !== undefined) {
    held.push({ slot: 'CART', voucherId: choices.cartVoucherId });
  }
  if (choices?.shippingVoucherId !== undefined) {
    held.push({ slot: 'SHIPPING', voucherId: choices.shippingVoucherId });
  }
  return held;
};

/** Retain the verified applications: a Voucher identity alone proves neither its slot nor its benefit. */
export type PurchasePurposePromotionView =
  | { readonly kind: 'NOT_ASKED' }
  | { readonly applicationSet: PromotionMerchandiseApplicationSet; readonly kind: 'ASKED' };

/** What one whole-candidate evaluation decided, as this answer needs it: amounts, Promotion and the known refusal. */
export type PurchasePurposeEvaluation =
  | {
      readonly contributions: readonly PurchasePurposeContribution[];
      readonly kind: 'RESOLVED';
      readonly projection: PricingCommercialTotalSafeProjection;
      readonly promotion: PurchasePurposePromotionView;
      readonly validatedAt: typeof PricingInstantSchema.Type;
    }
  | {
      readonly kind: 'NOT_RESOLVED';
      readonly outcome: NotPriced['outcome'];
      readonly promotionRejection?: PricingPromotionRejection;
    };

const isApplicationSet = Schema.is(PromotionMerchandiseApplicationSetSchema);

/** A Product choice is identified by its occurrence. A Cart non-benefit must explicitly name the held Voucher. */
const voucherOutcomeOf = (
  held: HeldVoucher,
  set: PromotionMerchandiseApplicationSet,
): PurchasePurposeVoucherOutcome | undefined => {
  const { occurrenceId, slot, voucherId } = held;
  if (slot === 'SHIPPING') {
    return { ...held, outcome: 'SHIPPING_NOT_EVALUATED' };
  }
  const application = set.applications.find((entry) => entry.layer === slot && entry.occurrenceId === occurrenceId);
  const reasons = set.notApplicable.filter(
    (entry) =>
      entry.layer === slot &&
      entry.occurrenceId === occurrenceId &&
      (entry.voucherRef === undefined ? slot === 'PRODUCT' : entry.voucherRef.resourceId === voucherId),
  );
  if (application?.activation !== 'VOUCHER') {
    const [reason] = reasons;
    return reason !== undefined && reasons.length === 1 ? { ...held, outcome: reason.reason } : undefined;
  }
  if (application.voucherRef?.resourceId !== voucherId || reasons.length !== 0) {
    return undefined;
  }
  if (slot === 'PRODUCT') {
    return { ...held, outcome: 'APPLIED' };
  }
  // The set proves appliedBenefit equals this application's allocations exactly. Pricing's per-line contributions
  // instead combine all applications and convert GROSS to NET; neither those nor the configured effect is this amount.
  return {
    ...held,
    discount: {
      amount: application.appliedBenefit,
      amountBasis: set.basisMode === 'GROSS_TAX_INCLUSIVE' ? 'GROSS' : 'NET_TAX_EXCLUSIVE',
      currencyCode: application.currencyCode,
    },
    outcome: 'APPLIED',
  };
};

/** An unexplained or contradictory held choice is unverifiable, never an inferred benefit or priority loss. */
export const promotionStatementOf = (
  promotion: PurchasePurposePromotionView,
  choices?: Voucher,
): PurchasePurposePromotionStatement | undefined => {
  if (promotion.kind === 'NOT_ASKED') {
    return choices === undefined ? { kind: 'PROMOTION_NOT_ASKED' } : undefined;
  }
  const { applicationSet } = promotion;
  if (!isApplicationSet(applicationSet)) {
    return undefined;
  }
  const held = heldVouchers(choices);
  if (held.length === 0 && applicationSet.outcome === 'PROVEN_NONE') {
    return { kind: 'NO_APPLICABLE_OFFER' };
  }
  const voucherOutcomes: PurchasePurposeVoucherOutcome[] = [];
  for (const choice of held) {
    const outcome = voucherOutcomeOf(choice, applicationSet);
    if (outcome === undefined) {
      return undefined;
    }
    voucherOutcomes.push(outcome);
  }
  return { kind: 'APPLICATION_SET', voucherOutcomes };
};

/** Every occurrence with the Catalog selection, unit and quantity Pricing itself priced: the candidate, as Pricing reads it. */
const candidateMaterialOf = (basis: IssueBasis) =>
  basis.decision.lines.map(({ catalog, occurrenceId }) => [
    occurrenceId,
    catalog.selection.productRef.resourceId,
    catalog.selection.variantRef.resourceId,
    catalog.unitRef.resourceId,
    catalog.quantity.resulting,
  ]);

/**
 * The reference binds the amounts to the priced content: the Catalog selections, Units and quantities Pricing priced, the
 * subject the owner verified them for and the amounts, never fields a caller wrote on the side. It binds no candidate
 * digest: that digest also names the change and the operation asked (a read, an add, a confirmation), and the same priced
 * content must keep one reference whichever of them asks for it, or a customer's confirmation could never equal the
 * reference the read showed (#898, #1972, #2000).
 */
const termsRefOf = (
  basis: IssueBasis,
  authority: PricingProposedTermsSnapshot['authority'],
  { contributions, projection }: Extract<PurchasePurposeEvaluation, { readonly kind: 'RESOLVED' }>,
  subject: PurchasePurposePricingVerifiedSubject,
  promotion: PurchasePurposePromotionStatement,
): string => {
  const priced = {
    authority: authority.kind === 'VALID_QUOTATION' ? authority.quotationRef : authority.kind,
    candidate: candidateMaterialOf(basis),
    contributions,
    currencyCode: projection.currencyCode,
    lines: projection.lines.map(({ occurrenceId, publishedLineValue }) => [occurrenceId, publishedLineValue.amount]),
    subject,
    tenantId: basis.decision.tenantId,
    total: projection.pricingNetCommercialTotal.amount,
  };
  // Bind stable outcomes, not fresh proof or application IDs. Equal NET totals need not mean equal Voucher benefits.
  const material =
    promotion.kind === 'APPLICATION_SET' && promotion.voucherOutcomes.length > 0
      ? { ...priced, voucherOutcomes: promotion.voucherOutcomes }
      : priced;
  return `pricing:terms:${computeCanonicalValueHash(material)}`;
};

const termsOf = (
  basis: IssueBasis,
  evaluation: Extract<PurchasePurposeEvaluation, { readonly kind: 'RESOLVED' }>,
  subject: PurchasePurposePricingVerifiedSubject,
  authority: PricingProposedTermsSnapshot['authority'],
): PurchasePurposeTerms | undefined => {
  const { projection } = evaluation;
  const promotion = promotionStatementOf(evaluation.promotion, basis.decision.voucherChoices);
  if (promotion === undefined) {
    return undefined;
  }
  if (evaluation.promotion.kind === 'ASKED') {
    const { applicationSet } = evaluation.promotion;
    const occurrences = new Set(applicationSet.lines.map(({ occurrenceId }) => occurrenceId));
    if (
      applicationSet.tenantId !== basis.decision.tenantId ||
      applicationSet.currencyCode !== basis.decision.currencyCode ||
      applicationSet.currencyCode !== projection.currencyCode ||
      (applicationSet.basisMode === 'GROSS_TAX_INCLUSIVE') !== (basis.grossBasis !== undefined) ||
      occurrences.size !== basis.decision.lines.length ||
      !basis.decision.lines.every(({ occurrenceId }) => occurrences.has(occurrenceId))
    ) {
      return undefined;
    }
  }
  const termsRef = termsRefOf(basis, authority, evaluation, subject, promotion);
  return {
    authority,
    contributions: evaluation.contributions,
    materialSnapshotId: termsRef,
    promotion,
    result: projection,
    termsRef,
  };
};

const sameCommercialScope = Schema.toEquivalence(PricingCommercialScopeSchema);
const sameCatalogSelection = Schema.toEquivalence(PricingCatalogSelectionSchema);

const quotationSubjectOf = (subject: PurchasePurposePricingVerifiedSubject): PurchasePurposeQuotationSubject =>
  subject.kind === 'GUEST'
    ? { guestSessionRef: subject.guestSessionRef, kind: 'GUEST' }
    : { kind: 'AUTHENTICATED', subjectResourceId: subject.subjectResourceId };

/**
 * Whether one stored Quotation guarantees exactly what this candidate prices, for exactly the subject the owner verified
 * now: the same Tenant, scope, currency, original occurrences, Catalog selections, Units and resulting quantities, a
 * subject that is the verified one, and a validity interval that holds at the operation time. The purchase context and
 * candidate the Quotation was issued under are not compared: a customer's read, add and confirmation are different
 * candidates of the same priced content, and the subject is verified again by its owner on every request.
 */
const quotationGuaranteesCandidate = (
  quotation: PricingQuotationIssued,
  basis: IssueBasis,
  subject: PurchasePurposePricingVerifiedSubject,
): boolean => {
  const { binding, validity } = quotation;
  const { decision } = basis;
  const subjectMatches =
    subject.kind === 'GUEST'
      ? binding.subject.kind === 'GUEST' &&
        binding.subject.guestSessionRef === subject.guestSessionRef &&
        basis.subject.kind === 'GUEST' &&
        binding.subject.guestEvidenceRef === basis.subject.guestEvidenceRef
      : binding.subject.kind === 'AUTHENTICATED' &&
        binding.subject.subjectRef.resourceId === subject.subjectResourceId &&
        binding.subject.subjectRef.tenantId === decision.tenantId;
  const at = decision.operationTime;
  return (
    subjectMatches &&
    binding.tenantId === decision.tenantId &&
    binding.currencyCode === decision.currencyCode &&
    binding.monetaryBoundary === decision.monetaryBoundary &&
    sameCommercialScope(binding.commercialScope, decision.commercialScope) &&
    validity.validFrom <= at &&
    at < validity.validUntil &&
    binding.lines.length === decision.lines.length &&
    binding.lines.every((bound, index) => {
      const line = decision.lines[index];
      return (
        line !== undefined &&
        bound.occurrenceId === line.occurrenceId &&
        sameCatalogSelection(bound.selection, line.catalog.selection) &&
        bound.quantity.amount === line.catalog.quantity.resulting &&
        bound.quantity.unitRef.resourceId === line.catalog.unitRef.resourceId &&
        bound.quantity.unitRef.tenantId === line.catalog.unitRef.tenantId
      );
    })
  );
};

/** What the Quotation guarantees, in the shape of an evaluation: its own quoted amounts, never the ordinary Current ones. */
const evaluationOfQuotation = (
  quotation: PricingQuotationIssued,
  basis: IssueBasis,
  validatedAt: typeof PricingInstantSchema.Type,
): Extract<PurchasePurposeEvaluation, { readonly kind: 'RESOLVED' }> => {
  const { quotedResult } = quotation;
  return {
    contributions: contributionsOf(quotedResult),
    kind: 'RESOLVED',
    projection: {
      candidateRef: basis.candidateDigest,
      currencyCode: quotedResult.pricingNetCommercialTotal.currencyCode,
      lines: quotedResult.publishedLines.map(({ occurrenceId, publishedLineValue }) => ({
        occurrenceId,
        publishedLineValue,
      })),
      monetaryBoundary: 'PRE_TAX',
      pricingNetCommercialTotal: quotedResult.pricingNetCommercialTotal,
    },
    promotion: { kind: 'NOT_ASKED' },
    validatedAt,
  };
};

/**
 * The terms Pricing itself stands behind: the guaranteed terms of a valid, exactly matching Quotation of the verified
 * subject when Pricing stores one (#898 "Respektovat platnou odpovídající Pricing Quotation"), else the ordinary Current
 * terms. The authority is never taken from the request: a caller's previous terms are only compared with what Pricing
 * decides here. A candidate that holds a Voucher choice is judged by its ordinary evaluation (a Quotation guarantees the
 * quoted amounts, not an application of a Voucher).
 */
const standingTerms = Effect.fn('PurchasePurposePricing.standingTerms')(function* standingTermsOf(
  basis: IssueBasis,
  evaluation: Extract<PurchasePurposeEvaluation, { readonly kind: 'RESOLVED' }>,
  subject: PurchasePurposePricingVerifiedSubject,
  findValidQuotations: FindValidPricingQuotations,
): Effect.fn.Return<{ readonly terms: PurchasePurposeTerms | undefined } | { readonly unavailable: true }> {
  if (basis.decision.voucherChoices === undefined) {
    const found = yield* findValidQuotations(
      quotationSubjectOf(subject),
      DateTime.toDateUtc(DateTime.makeUnsafe(basis.decision.operationTime)),
    ).pipe(Effect.catchTag('ReadHandlerUnavailable', () => Effect.undefined));
    if (found === undefined) {
      return { unavailable: true } as const;
    }
    const guaranteeing = found.find((quotation) => quotationGuaranteesCandidate(quotation, basis, subject));
    if (guaranteeing !== undefined) {
      return {
        terms: termsOf(basis, evaluationOfQuotation(guaranteeing, basis, evaluation.validatedAt), subject, {
          kind: 'VALID_QUOTATION',
          quotationRef: guaranteeing.quotationRef,
          quotationValidationRef: `pricing:quotation-validity:${guaranteeing.quotationRef}:${basis.decision.operationTime}`,
          validUntil: guaranteeing.validity.validUntil,
        }),
      };
    }
  }
  return { terms: termsOf(basis, evaluation, subject, { kind: 'ORDINARY_CURRENT' }) };
});

type TermsChange = NonNullable<
  PurchasePurposePricingVerificationResponse extends infer Response
    ? Response extends { readonly termsChange?: infer Change }
      ? Change
      : never
    : never
>;
type MaterialChange = Parameters<typeof comparePricingProposedTerms>[0]['materialChange'];

/**
 * Pricing's comparison of the terms the customer confirmed with the terms it prices now, with the classification of the
 * change it rests on. Reconfirmation is asked when the proposed amounts differ, in both directions.
 */
const compareAgainst = (
  previous: PurchasePurposePricingRequest['previousTerms'],
  terms: PurchasePurposeTerms,
  assessedAt: string,
): { readonly materialChange?: MaterialChange; readonly termsChange: TermsChange } | undefined => {
  if (previous === undefined) {
    return undefined;
  }
  const base = { currentTermsRef: terms.termsRef, previousTermsRef: previous.termsRef };
  const sameBinding =
    previous.result.currencyCode === terms.result.currencyCode &&
    previous.result.lines.length === terms.result.lines.length &&
    previous.result.lines.every((line, index) => line.occurrenceId === terms.result.lines[index]?.occurrenceId);
  const ids = { currentSnapshotId: terms.termsRef, previousSnapshotId: previous.termsRef };
  const { authority } = terms;
  if (
    authority.kind === 'VALID_QUOTATION' &&
    previous.termsRef !== terms.termsRef &&
    sameBinding &&
    previous.result.lines.length === terms.result.lines.length &&
    previous.result.lines.every(
      (line, index) => line.publishedLineValue.amount === terms.result.lines[index]?.publishedLineValue.amount,
    )
  ) {
    // Pricing itself stores the valid Quotation that guarantees exactly what the customer accepted: nothing to confirm
    // again, whatever the ordinary price list says now. The authority is Pricing's, never the caller's claim.
    return {
      materialChange: { ...ids, _tag: 'NON_MATERIAL', reason: 'EXACT_MATERIAL_STATE' },
      termsChange: {
        ...base,
        authoritativeQuotationRef: authority.quotationRef,
        kind: 'GUARANTEED_TERMS_RETAINED',
        reconfirmationRequired: false,
      },
    };
  }
  if (previous.termsRef === terms.termsRef) {
    // The same reference is the same terms: nothing changed, and a classification needs two distinct snapshots.
    return { termsChange: { ...base, kind: 'PRICING_TERMS_UNCHANGED', reconfirmationRequired: false } };
  }
  const materialChange: MaterialChange = sameBinding
    ? { ...ids, _tag: 'NON_MATERIAL', reason: 'EXACT_MATERIAL_STATE' }
    : { ...ids, _tag: 'MATERIAL_CHANGED', reasons: ['PURCHASE_OCCURRENCES_CHANGED'] };
  const termsChange = Option.match(
    Schema.decodeUnknownOption(PricingProposedTermsComparisonRequestSchema)({
      assessedAt,
      current: {
        authority: terms.authority,
        materialSnapshotId: terms.termsRef,
        result: terms.result,
        termsRef: terms.termsRef,
      },
      materialChange,
      previous: {
        authority: { kind: 'ORDINARY_CURRENT' },
        materialSnapshotId: previous.termsRef,
        result: previous.result,
        termsRef: previous.termsRef,
      },
    }),
    {
      onNone: (): TermsChange => ({
        ...base,
        kind: 'PRICING_RECONFIRMATION_UNVERIFIABLE',
        reconfirmationRequired: false,
        retryable: true,
      }),
      onSome: comparePricingProposedTerms,
    },
  );
  return { materialChange, termsChange };
};

const notPricedOf = (
  candidateDigest: string,
  evaluation: Extract<PurchasePurposeEvaluation, { readonly kind: 'NOT_RESOLVED' }>,
): NotPriced => {
  const { outcome, promotionRejection } = evaluation;
  const retryable = outcome === 'PRICING_STALE' || outcome === 'PRICING_INDETERMINATE';
  if (promotionRejection === undefined) {
    return { candidateDigest, outcome, retryable, status: 'NOT_PRICED' };
  }
  if (promotionRejection.reasonCode === PRICING_PROMOTION_BASIS_MISSING) {
    return { candidateDigest, outcome: 'PROMOTION_BASIS_MISSING', retryable: false, status: 'NOT_PRICED' };
  }
  return {
    candidateDigest,
    outcome,
    retryable: false,
    status: 'NOT_PRICED',
    voucherRejection: { reasonCode: promotionRejection.reasonCode, retryable: false },
  };
};

export interface PurchasePurposePricingPorts {
  readonly evaluate: (input: {
    readonly decision: IssueBasis['decision'];
    readonly purchaseContextEvidence: PricingPurchaseContextVerificationEvidence;
    readonly purchasePurpose: CurrentPricingDecisionPurchasePurpose;
    readonly subject: IssueBasis['subject'];
  }) => Effect.Effect<PurchasePurposeEvaluation, CurrentPricingDecisionScopeViolation>;
  /** The valid Quotations Pricing itself stores for the verified subject: the only source of a guaranteed price. */
  readonly findValidQuotations: FindValidPricingQuotations;
  /** Whether this signed-in customer's own session admitted exactly this candidate and context at this owner. */
  readonly isAdmitted: IsPurchaseCandidateAdmitted;
  readonly trusted: PurchasePurposePricingTrustedScope;
  readonly verifyContext: PurchasePurposeContextVerifierService['verify'];
}

/**
 * Prices the candidate for the verified context. Returns the evaluation too so a verification can compare it.
 */
const priceVerified = Effect.fn('PurchasePurposePricing.priceVerified')(function* priceCandidate(
  basis: IssueBasis,
  ports: PurchasePurposePricingPorts,
  actor: 'FIRST_HOP' | 'VERIFIER',
) {
  // TAX's GROSS basis is carried to Promotion only for the candidate it names: any other is a mismatch of the request.
  if (basis.grossBasis !== undefined && basis.grossBasis.candidateDigest !== basis.candidateDigest) {
    return { answer: rejected(basis.candidateDigest, 'CONTEXT_MISMATCH'), kind: 'ANSWER' as const };
  }
  const verification = yield* verifyContextForActor(basis, ports.trusted, ports.verifyContext, actor, ports.isAdmitted);
  if (verification.kind === 'ANSWER') {
    return { answer: verification.answer, kind: 'ANSWER' as const };
  }
  const evidence = displayEvidenceOf(basis, verification.evidence, basis.decision.operationTime);
  if (evidence === undefined) {
    return { answer: unavailable(basis.candidateDigest, 'CONTEXT_UNVERIFIABLE'), kind: 'ANSWER' as const };
  }
  const replayService: PurchasePurposeContextReplayService = {
    replay: (operationTime) =>
      ports.verifyContext(contextRequestOf(basis)).pipe(
        Effect.map((answer) =>
          Match.value(answer).pipe(
            Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence: replayed }) =>
              echoesRequest(basis, replayed)
                ? Option.fromNullishOr(displayEvidenceOf(basis, replayed, operationTime))
                : Option.none(),
            ),
            Match.orElse(() => Option.none()),
          ),
        ),
        Effect.catchTag('PurchasePurposeContextVerifierUnavailable', () => Effect.succeed(Option.none())),
      ),
  };
  const evaluation = yield* ports
    .evaluate({
      decision: basis.decision,
      purchaseContextEvidence: evidence,
      purchasePurpose: {
        // A Voucher choice is carried to Promotion only when the receiving actor is the Storefront workload and the holder
        // is the verified subject: a Guest, or a signed-in customer whose own session this owner admitted for exactly this
        // candidate (checked above, for a first hop and for a verification that holds a choice). Promotion asks the
        // customer's own first hop and the workload's confirmation too. A delegated customer session, the Pricing to
        // Promotion display pair, never carries a choice (ADR-0035, #1808).
        admitVoucherChoices: ports.trusted.storefrontWorkload,
        // TAX's GROSS basis, handed on opaquely (checked above to name this candidate); it is no input to any price.
        grossBasis: basis.grossBasis,
        // The claim and reference every Price Group question of this evaluation is asked for (E29 Q2).
        contextRequest: contextRequestOf(basis),
        replay: replayService,
      },
      subject: basis.subject,
    })
    .pipe(
      Effect.map((value) => ({ evaluation: value, kind: 'EVALUATED' as const })),
      Effect.catchTag('CurrentPricingDecisionScopeViolation', () =>
        Effect.succeed({
          answer: rejected(basis.candidateDigest, 'REQUEST_OUTSIDE_TRUSTED_SCOPE'),
          kind: 'ANSWER' as const,
        }),
      ),
    );
  return evaluation.kind === 'ANSWER'
    ? evaluation
    : { evaluation: evaluation.evaluation, evidence: verification.evidence, kind: 'EVALUATED' as const };
});

export const issuePurchasePurposePricing = Effect.fn('PurchasePurposePricing.issue')(function* issue(
  request: PurchasePurposePricingRequest,
  ports: PurchasePurposePricingPorts,
): Effect.fn.Return<PurchasePurposePricingResponse> {
  const evaluated = yield* priceVerified(request, ports, 'FIRST_HOP');
  if (evaluated.kind === 'ANSWER') {
    return evaluated.answer;
  }
  const { evaluation, evidence } = evaluated;
  if (evaluation.kind === 'NOT_RESOLVED') {
    return notPricedOf(request.candidateDigest, evaluation);
  }
  const subject = verifiedSubjectOf(evidence);
  const standing = yield* standingTerms(request, evaluation, subject, ports.findValidQuotations);
  if ('unavailable' in standing) {
    return unavailable(request.candidateDigest, 'CONTEXT_OWNER_UNAVAILABLE');
  }
  const { terms } = standing;
  if (terms === undefined) {
    return unavailable(request.candidateDigest, 'PROMOTION_UNVERIFIABLE');
  }
  const change = compareAgainst(request.previousTerms, terms, evaluation.validatedAt)?.termsChange;
  const priced: PurchasePurposePricedAnswer = {
    candidateDigest: request.candidateDigest,
    evaluatedAt: evaluation.validatedAt,
    evidenceRef: terms.termsRef,
    operation: request.operation,
    purpose: request.purpose,
    status: 'PRICED',
    subject,
    terms,
    validUntil: evidence.currentness.validTo,
  };
  return change === undefined ? priced : { ...priced, termsChange: change };
});

export const verifyPurchasePurposePricing = Effect.fn('PurchasePurposePricing.verify')(function* verify(
  request: PurchasePurposePricingVerificationRequest,
  ports: PurchasePurposePricingPorts,
): Effect.fn.Return<PurchasePurposePricingVerificationResponse> {
  const priced = yield* priceVerified(request, ports, 'VERIFIER');
  if (priced.kind === 'ANSWER') {
    return priced.answer;
  }
  const { evaluation, evidence } = priced;
  if (evaluation.kind === 'NOT_RESOLVED') {
    const { candidateDigest, outcome, retryable } = notPricedOf(request.candidateDigest, evaluation);
    return { candidateDigest, outcome, retryable, status: 'NOT_PRICED' };
  }
  const subject = verifiedSubjectOf(evidence);
  const standing = yield* standingTerms(request, evaluation, subject, ports.findValidQuotations);
  if ('unavailable' in standing) {
    return unavailable(request.candidateDigest, 'CONTEXT_OWNER_UNAVAILABLE');
  }
  const { terms } = standing;
  if (terms === undefined) {
    return unavailable(request.candidateDigest, 'PROMOTION_UNVERIFIABLE');
  }
  if (terms.termsRef !== request.termsRef) {
    return { candidateDigest: request.candidateDigest, currentTermsRef: terms.termsRef, status: 'STALE' };
  }
  const compared = compareAgainst(request.previousTerms, terms, evaluation.validatedAt);
  const current = {
    candidateDigest: request.candidateDigest,
    evaluatedAt: evaluation.validatedAt,
    operation: request.operation,
    purpose: request.purpose,
    status: 'CURRENT',
    subject,
    terms,
    validUntil: evidence.currentness.validTo,
  } as const;
  return compared === undefined ? current : { ...current, ...compared };
});
