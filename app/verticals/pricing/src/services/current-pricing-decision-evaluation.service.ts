import type { PricingGrossBasisEvidence } from '@app/pricing-contracts/domain/promotion-application-set';
import type { OperationalScope } from '@app/core-runtime';
import type { CurrentPricingDecisionRequest } from '@app/pricing-contracts/current-pricing-decision';
import type {
  PricingCommercialTotalReady,
  PricingCommercialTotalSafeProjection,
} from '@app/pricing-contracts/domain/commercial-total';
import { PricingCommercialTotalReadySchema } from '@app/pricing-contracts/domain/commercial-total';
import type {
  PricingMaterialEvidenceAssemblyRequest,
  PricingMaterialEvidenceReady,
} from '@app/pricing-contracts/domain/material-evidence';
import { PricingMaterialEvidenceAssemblyRequestSchema } from '@app/pricing-contracts/domain/material-evidence';
import type { PricingEvaluationAttempt } from '@app/pricing-contracts/domain/material-change';
import {
  PricingKnownInvalidOrConflictOutcomeSchema,
  PricingRetryExhaustedOutcomeSchema,
} from '@app/pricing-contracts/domain/material-change';
import { PricingDecisionOutcomeSchema, PricingDecisionSchema } from '@app/pricing-contracts/pricing-decision';
import type {
  PricingDecision,
  PricingDecisionOutcome,
  PricingNoApplicablePrice,
} from '@app/pricing-contracts/pricing-decision';
import { Context, Effect, Layer, Match, Option, Schema } from 'effect';

import {
  PricingCatalogMaterialEvidenceFenceGateway,
  PricingCustomerContextMaterialEvidenceFenceGateway,
  PricingMarketMaterialEvidenceFenceGateway,
  PricingPromotionMaterialEvidenceFenceGateway,
  makePricingMaterialEvidenceOwnerFinalFenceFromGateways,
  PricingOwnerMaterialEvidenceFenceGatewayUnavailable,
} from '../integrations/material-evidence-owner-final-fence.ts';
import type { PricingOwnerMaterialEvidenceFenceGateway } from '../integrations/material-evidence-owner-final-fence.ts';

import { PricingGrossBasisEvidenceService } from './pricing-gross-basis-evidence.ts';
import { PricingVoucherChoicesAdmitted } from './pricing-voucher-choices-admitted.ts';
import { PurchasePurposeContextClaim } from './purchase-purpose-context-claim.service.ts';
import { PurchasePurposeContextReplay } from './purchase-purpose-pricing.service.ts';
import type { VerifyPurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { PurchasePurposeContextReplayService } from './purchase-purpose-pricing.service.ts';
import { PricingExternalOwnerEvidenceValidation } from './external-owner-evidence-validation.service.ts';
import type { PricingExternalOwnerEvidenceValidationService } from './external-owner-evidence-validation.service.ts';
import {
  PricingMaterialEvidenceOwnerFinalFence,
  finalizePricingMaterialEvidenceForPublication,
} from './material-evidence-final-validation.service.ts';
import type { PricingPromotionRejection } from './pricing-promotion-voucher-rejected.ts';
import type { PricingMaterialEvidenceOwnerFencePort } from './material-evidence-final-validation.service.ts';
import type {
  PricingOrdinaryCurrentEvaluationAttempt,
  PricingOrdinaryCurrentTerminalFailure,
  PricingOrdinaryCurrentWholeAttempt,
  PricingOrdinaryCurrentWholeEvaluationPort,
} from './ordinary-current-pricing-evaluation.service.ts';
import { makePricingBoundedWholeAttemptEvaluationService } from './ordinary-current-pricing-evaluation.service.ts';
import type { PricingOrdinaryCurrentPublicationRequest } from './ordinary-current-pricing-publication.service.ts';
import {
  PricingOrdinaryCurrentPublicationIndeterminate,
  projectFencedCurrentPricing,
  publishOrdinaryCurrentPricingForCustomer,
} from './ordinary-current-pricing-publication.service.ts';
import type { CurrentPricingDecisionSubjectAuthorityEvidence } from './current-pricing-decision-subject-authority.service.ts';
import {
  requirePricingMarketFenceOperation,
  requirePricingPromotionOperation,
} from '../integrations/pricing-operation-requirements.ts';
import type { PricingWholeEvaluationRequirements } from '../integrations/pricing-operation-requirements.ts';

export type CurrentPricingDecisionRequiredOwnerRefs = readonly [string, ...string[]];

export type CurrentPricingDecisionReadyPublication =
  | {
      readonly commercialTotal: PricingCommercialTotalReady;
      readonly kind: 'PRICE_RESOLVED';
      readonly materialEvidence: PricingMaterialEvidenceReady;
      readonly ordinaryPublicationRequest: PricingOrdinaryCurrentPublicationRequest;
    }
  | {
      readonly kind: 'NO_APPLICABLE_PRICE';
      readonly outcome: PricingNoApplicablePrice;
    };

export type CurrentPricingDecisionWholeOutcome =
  | Exclude<PricingDecisionOutcome, { readonly outcome: 'PRICE_RESOLVED' }>
  | { readonly decision: PricingDecision; readonly outcome: 'PRICE_RESOLVED' };

/**
 * The request-bound owner source retains the exact canonical outcome next to the ordinary #787
 * attempt. The ordinary attempt controls retry/coherence; the outcome preserves evidence that the
 * retry vocabulary deliberately does not project.
 */
export interface CurrentPricingDecisionWholeAttempt {
  readonly attempt: PricingOrdinaryCurrentWholeAttempt<CurrentPricingDecisionReadyPublication>;
  readonly outcome: CurrentPricingDecisionWholeOutcome;
  /** Additive (#1957): a known Promotion rejection of a held Voucher choice, retained beside the frozen outcome. */
  readonly promotionRejection?: PricingPromotionRejection;
  readonly requiredOwnerRefs: CurrentPricingDecisionRequiredOwnerRefs;
}

/**
 * What only the purchase-purpose Read adds to an evaluation (#898): how the final fence replays the context it was
 * issued for, and whether the candidate's Voucher choices may be carried to Promotion (a Guest's only).
 */
export interface CurrentPricingDecisionPurchasePurpose {
  readonly admitVoucherChoices: boolean;
  /** The claim and reference of the context this evaluation prices: every Price Group question is asked of its holder. */
  readonly contextRequest: VerifyPurchasePurposeContextRequest;
  /** TAX's GROSS basis of exactly this candidate, carried opaquely to Promotion; absent when the candidate holds none. */
  readonly grossBasis?: PricingGrossBasisEvidence | undefined;
  readonly replay: PurchasePurposeContextReplayService;
}

export interface CurrentPricingDecisionTrustedScope {
  /**
   * The candidate identity of the evaluation when the caller has already proven it: the final Cart candidate a
   * Quotation for an Order is bound to (Order, Cart and Pricing's own confirmation read that id). Absent, the
   * identity is derived from the request's Purchase Context (`currentPricingDecisionCandidateRef`).
   */
  readonly candidateRef?: string | undefined;
  readonly purchaseContextEvidence: CurrentPricingDecisionSubjectAuthorityEvidence;
  readonly purchasePurpose?: CurrentPricingDecisionPurchasePurpose;
  /**
   * When the caller asked for the first attempt, if it asked for several purchases at once. Their owner evidence then
   * answers one request. A repeated attempt, and a purchase asked for alone, is requested when it starts.
   */
  readonly requestedAt?: CurrentPricingDecisionRequest['decision']['operationTime'] | undefined;
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

export interface CurrentPricingDecisionWholeEvaluationPort {
  readonly loadFresh: (
    request: CurrentPricingDecisionRequest,
    trustedScope: CurrentPricingDecisionTrustedScope,
    attempt: PricingOrdinaryCurrentEvaluationAttempt,
  ) => Effect.Effect<CurrentPricingDecisionWholeAttempt>;
}

class CurrentPricingDecisionWholeEvaluation extends Context.Service<
  CurrentPricingDecisionWholeEvaluation,
  CurrentPricingDecisionWholeEvaluationPort
>()('@app/pricing/services/current-pricing-decision-evaluation.service/CurrentPricingDecisionWholeEvaluation') {}

export class CurrentPricingDecisionScopeViolation extends Schema.TaggedError<CurrentPricingDecisionScopeViolation>()(
  'CurrentPricingDecisionScopeViolation',
  {
    reason: Schema.Literal('TRUSTED_SCOPE_MISMATCH'),
  },
) {}

export interface CurrentPricingDecisionEvaluationService {
  readonly evaluate: (
    request: CurrentPricingDecisionRequest,
    trustedScope: CurrentPricingDecisionTrustedScope,
  ) => Effect.Effect<CurrentPricingDecisionEvaluationResult, CurrentPricingDecisionScopeViolation>;
}

export interface CurrentPricingDecisionResolvedEvaluation {
  readonly commercialTotal: PricingCommercialTotalReady;
  readonly kind: 'PRICE_RESOLVED';
  readonly materialEvidence: PricingMaterialEvidenceReady;
  readonly projection: PricingCommercialTotalSafeProjection;
}

export interface CurrentPricingDecisionNonResolvedEvaluation {
  readonly kind: 'NON_RESOLVED';
  readonly outcome: Exclude<PricingDecisionOutcome, { readonly outcome: 'PRICE_RESOLVED' }>;
  /**
   * Additive (#1957): the Promotion owner knowingly refused a held Voucher choice. The frozen customer outcome
   * stays indeterminate; this says the refusal is known and not retryable, with the owner's code.
   */
  readonly promotionRejection?: PricingPromotionRejection;
}

export type CurrentPricingDecisionEvaluationResult =
  | CurrentPricingDecisionResolvedEvaluation
  | CurrentPricingDecisionNonResolvedEvaluation;

export class CurrentPricingDecisionEvaluation extends Context.Service<
  CurrentPricingDecisionEvaluation,
  CurrentPricingDecisionEvaluationService
>()('@app/pricing/services/current-pricing-decision-evaluation.service/CurrentPricingDecisionEvaluation') {}

/** Transaction-scoped reads inject their whole-owner source without importing service constructors. */
export interface CurrentPricingDecisionEvaluationFactoryService {
  readonly make: (
    source: CurrentPricingDecisionWholeEvaluationPort,
    scopedPricingGateway: PricingOwnerMaterialEvidenceFenceGateway | undefined,
    compositionRevision: string,
    scope: OperationalScope,
    requirements?: PricingWholeEvaluationRequirements,
  ) => CurrentPricingDecisionEvaluationService;
  /** Only a scoped factory can repeat the publication fence for a set of independent purchases. */
  readonly makeScoped?: ScopedAlternativesFactory | undefined;
}

export class CurrentPricingDecisionEvaluationFactory extends Context.Service<
  CurrentPricingDecisionEvaluationFactory,
  CurrentPricingDecisionEvaluationFactoryService
>()('@app/pricing/services/current-pricing-decision-evaluation.service/CurrentPricingDecisionEvaluationFactory') {}

const sameDecision = Schema.toEquivalence(PricingDecisionSchema);
const sameOutcome = Schema.toEquivalence(PricingDecisionOutcomeSchema);
const sameCommercialTotal = Schema.toEquivalence(PricingCommercialTotalReadySchema);
const sameMaterialEvidenceRequest = Schema.toEquivalence(PricingMaterialEvidenceAssemblyRequestSchema);

const occurrenceIds = (request: CurrentPricingDecisionRequest): readonly string[] =>
  request.decision.lines.map((line: CurrentPricingDecisionRequest['decision']['lines'][number]) => line.occurrenceId);

type FailedDecisionOutcome = Extract<PricingDecisionOutcome, { readonly candidate: { readonly candidateRef: string } }>;

const candidateIdentityMatches = (
  request: CurrentPricingDecisionRequest,
  attempt: PricingEvaluationAttempt,
  outcome: FailedDecisionOutcome,
): boolean =>
  outcome.candidate.candidateRef === attempt.candidateRef &&
  outcome.candidate.occurrenceIds.length === request.decision.lines.length &&
  outcome.candidate.occurrenceIds.every(
    (occurrenceId, index) => occurrenceId === request.decision.lines[index]?.occurrenceId,
  );

const outcomeBindsRequest = (
  request: CurrentPricingDecisionRequest,
  attempt: PricingEvaluationAttempt,
  outcome: CurrentPricingDecisionWholeOutcome,
): boolean => {
  if (outcome.outcome === 'PRICE_RESOLVED' || outcome.outcome === 'NO_APPLICABLE_PRICE') {
    return sameDecision(outcome.decision, request.decision);
  }
  return candidateIdentityMatches(request, attempt, outcome);
};

const attemptKindMatchesOutcome = (whole: CurrentPricingDecisionWholeAttempt): boolean => {
  const { attempt, outcome } = whole;
  return Match.value(attempt).pipe(
    Match.when({ kind: 'READY_FOR_FINAL_PUBLICATION' }, (ready) => {
      const publication = ready.publicationRequest;
      return publication.kind === 'PRICE_RESOLVED'
        ? outcome.outcome === 'PRICE_RESOLVED' &&
            publication.commercialTotal.candidateRef === ready.attempt.candidateRef &&
            sameDecision(publication.commercialTotal.decision, outcome.decision) &&
            sameCommercialTotal(
              publication.ordinaryPublicationRequest.materialEvidence.commercialTotal,
              publication.commercialTotal,
            ) &&
            sameMaterialEvidenceRequest(
              publication.materialEvidence.sourceEvidence,
              publication.ordinaryPublicationRequest.materialEvidence,
            )
        : outcome.outcome === 'NO_APPLICABLE_PRICE' && sameOutcome(publication.outcome, outcome);
    }),
    Match.when(
      { kind: 'KNOWN_INVALID_OR_CONFLICT' },
      () => outcome.outcome === 'PRICING_CONFIGURATION_ERROR' || outcome.outcome === 'PRICING_CONFLICT',
    ),
    Match.when({ kind: 'KNOWN_STALE_OR_MATERIAL_CHANGED' }, () => outcome.outcome === 'PRICING_STALE'),
    Match.when({ kind: 'INDETERMINATE_OR_UNVERIFIABLE' }, () => outcome.outcome === 'PRICING_INDETERMINATE'),
    Match.exhaustive,
  );
};

const retainedOwnerRefs = (whole: CurrentPricingDecisionWholeAttempt): CurrentPricingDecisionRequiredOwnerRefs =>
  whole.requiredOwnerRefs;

const indeterminateOutcome = (
  request: CurrentPricingDecisionRequest,
  attempt: PricingEvaluationAttempt,
  attempts: number,
  requiredOwnerRefs: CurrentPricingDecisionRequiredOwnerRefs,
  reasonCode: Extract<
    PricingDecisionOutcome,
    { readonly outcome: 'PRICING_INDETERMINATE' }
  >['reasonCode'] = 'RETRY_EXHAUSTED',
): Extract<PricingDecisionOutcome, { readonly outcome: 'PRICING_INDETERMINATE' }> => ({
  candidate: { candidateRef: attempt.candidateRef, occurrenceIds: occurrenceIds(request) },
  inabilityEvidence: { attempts, requiredOwnerRefs },
  outcome: 'PRICING_INDETERMINATE',
  reasonCode,
  retryable: true,
});

const unsupportedCurrencyOutcome = (
  request: CurrentPricingDecisionRequest,
  attempt: PricingEvaluationAttempt,
): PricingDecisionOutcome => ({
  candidate: { candidateRef: attempt.candidateRef, occurrenceIds: occurrenceIds(request) },
  outcome: 'PRICING_CONFIGURATION_ERROR',
  reasonCode: 'UNSUPPORTED_CURRENCY',
  retryable: false,
});

const safeProjectionMatchesResolvedOutcome = (
  projection: PricingCommercialTotalSafeProjection,
  commercialTotal: PricingCommercialTotalReady,
): boolean =>
  projection.candidateRef === commercialTotal.candidateRef &&
  projection.currencyCode === commercialTotal.decision.currencyCode &&
  projection.pricingNetCommercialTotal.amount === commercialTotal.pricingNetCommercialTotal.amount &&
  projection.pricingNetCommercialTotal.currencyCode === commercialTotal.pricingNetCommercialTotal.currencyCode &&
  projection.lines.length === commercialTotal.publishedLines.length &&
  projection.lines.every((line, index) => {
    const published = commercialTotal.publishedLines[index];
    return (
      published !== undefined &&
      line.occurrenceId === published.occurrenceId &&
      line.publishedLineValue.amount === published.publishedLineValue.amount &&
      line.publishedLineValue.currencyCode === published.publishedLineValue.currencyCode
    );
  });

const publicationIndeterminate = (
  candidateRef: string,
  requiredOwnerRefs: CurrentPricingDecisionRequiredOwnerRefs,
  safeDetail: string,
): PricingOrdinaryCurrentPublicationIndeterminate =>
  new PricingOrdinaryCurrentPublicationIndeterminate({
    candidateRef,
    reasonCode: 'PUBLICATION_PROJECTION_UNVERIFIABLE',
    requiredOwnerRefs,
    retryable: true,
    safeDetail,
  });

type PublishResolvedDecision = (
  request: PricingOrdinaryCurrentPublicationRequest,
) => Effect.Effect<PricingCommercialTotalSafeProjection, PricingOrdinaryCurrentPublicationIndeterminate>;

/** The verified scope is the subject-bearing context the owner final fence acts for; it is never copied. */
type PublishResolvedForScope = (
  request: PricingOrdinaryCurrentPublicationRequest,
  scope: OperationalScope,
) => Effect.Effect<PricingCommercialTotalSafeProjection, PricingOrdinaryCurrentPublicationIndeterminate>;

const nonResolvedEvaluation = (
  outcome: Exclude<PricingDecisionOutcome, { readonly outcome: 'PRICE_RESOLVED' }>,
  promotionRejection?: PricingPromotionRejection,
): CurrentPricingDecisionNonResolvedEvaluation =>
  promotionRejection === undefined
    ? { kind: 'NON_RESOLVED', outcome }
    : { kind: 'NON_RESOLVED', outcome, promotionRejection };

const publishReadyDecision = (
  request: CurrentPricingDecisionReadyPublication,
  candidateRef: string,
  requiredOwnerRefs: CurrentPricingDecisionRequiredOwnerRefs,
  publishResolved: PublishResolvedDecision,
) => {
  if (request.kind === 'NO_APPLICABLE_PRICE') {
    return Effect.succeed<CurrentPricingDecisionEvaluationResult>(nonResolvedEvaluation(request.outcome));
  }
  return publishResolved(request.ordinaryPublicationRequest).pipe(
    Effect.flatMap((projection) =>
      safeProjectionMatchesResolvedOutcome(projection, request.commercialTotal)
        ? Effect.succeed<CurrentPricingDecisionEvaluationResult>({
            commercialTotal: request.commercialTotal,
            kind: 'PRICE_RESOLVED',
            materialEvidence: request.materialEvidence,
            projection,
          })
        : Effect.fail(
            publicationIndeterminate(
              candidateRef,
              requiredOwnerRefs,
              'Resolved Pricing outcome differs from its authorized customer projection',
            ),
          ),
    ),
  );
};

const matchesTrustedScope = (
  { decision }: CurrentPricingDecisionRequest,
  trusted: CurrentPricingDecisionTrustedScope,
) =>
  decision.tenantId === trusted.tenantId &&
  decision.commercialScope.sellingLegalEntityId === trusted.sellingLegalEntityId;

export const makeCurrentPricingDecisionEvaluationService = (
  source: CurrentPricingDecisionWholeEvaluationPort,
  publishResolved: PublishResolvedDecision,
): CurrentPricingDecisionEvaluationService => {
  const wholeEvaluation = CurrentPricingDecisionWholeEvaluation.of(source);
  return CurrentPricingDecisionEvaluation.of({
    evaluate: Effect.fn('CurrentPricingDecisionEvaluation.evaluate')(function* evaluateCurrentPricingDecision(
      request: CurrentPricingDecisionRequest,
      trustedScope: CurrentPricingDecisionTrustedScope,
    ) {
      if (!matchesTrustedScope(request, trustedScope)) {
        return yield* new CurrentPricingDecisionScopeViolation({ reason: 'TRUSTED_SCOPE_MISMATCH' });
      }

      const retained = new Map<string, CurrentPricingDecisionWholeAttempt>();
      const ordinarySource: PricingOrdinaryCurrentWholeEvaluationPort<CurrentPricingDecisionReadyPublication> = {
        loadFresh: (ordinal) =>
          wholeEvaluation.loadFresh(request, trustedScope, ordinal).pipe(
            Effect.map((whole) => {
              const bound =
                (whole.outcome.outcome === 'PRICE_RESOLVED' ||
                  Schema.is(PricingDecisionOutcomeSchema)(whole.outcome)) &&
                sameDecision(whole.attempt.attempt.snapshot.decision, request.decision) &&
                outcomeBindsRequest(request, whole.attempt.attempt, whole.outcome) &&
                attemptKindMatchesOutcome(whole);
              const normalized =
                request.decision.currencyCode === 'CZK'
                  ? whole
                  : {
                      ...whole,
                      attempt: {
                        attempt: whole.attempt.attempt,
                        kind: 'KNOWN_INVALID_OR_CONFLICT' as const,
                        reason: 'Launch Pricing supports CZK only',
                      },
                      outcome: unsupportedCurrencyOutcome(request, whole.attempt.attempt),
                    };
              const validated =
                bound || request.decision.currencyCode !== 'CZK'
                  ? normalized
                  : {
                      ...normalized,
                      attempt: {
                        attempt: whole.attempt.attempt,
                        kind: 'INDETERMINATE_OR_UNVERIFIABLE' as const,
                        reason: 'Whole Pricing attempt does not bind the exact request and canonical outcome',
                      },
                      outcome: indeterminateOutcome(
                        request,
                        whole.attempt.attempt,
                        ordinal,
                        retainedOwnerRefs(whole),
                        'CURRENTNESS_UNVERIFIABLE',
                      ),
                    };
              retained.set(validated.attempt.attempt.attemptId, validated);
              return validated.attempt;
            }),
          ),
      };

      const evaluation = makePricingBoundedWholeAttemptEvaluationService<
        CurrentPricingDecisionReadyPublication,
        CurrentPricingDecisionEvaluationResult
      >(ordinarySource, {
        publish: (publicationRequest) => {
          const accepted = [...retained.values()].find(({ attempt }) => {
            if (attempt.kind !== 'READY_FOR_FINAL_PUBLICATION') {
              return false;
            }
            const retainedPublication = attempt.publicationRequest;
            if (retainedPublication.kind === 'PRICE_RESOLVED' && publicationRequest.kind === 'PRICE_RESOLVED') {
              return sameCommercialTotal(retainedPublication.commercialTotal, publicationRequest.commercialTotal);
            }
            if (
              retainedPublication.kind === 'NO_APPLICABLE_PRICE' &&
              publicationRequest.kind === 'NO_APPLICABLE_PRICE'
            ) {
              return sameOutcome(retainedPublication.outcome, publicationRequest.outcome);
            }
            return false;
          });
          return accepted === undefined
            ? Effect.die('Ready Pricing publication is not bound to a retained whole attempt')
            : publishReadyDecision(
                publicationRequest,
                accepted.attempt.attempt.candidateRef,
                retainedOwnerRefs(accepted),
                publishResolved,
              );
        },
        requestBindsAttempt: (attempt, publicationRequest) => {
          const whole = retained.get(attempt.attemptId);
          if (whole === undefined) {
            return false;
          }
          return publicationRequest.kind === 'PRICE_RESOLVED'
            ? whole.outcome.outcome === 'PRICE_RESOLVED' &&
                publicationRequest.commercialTotal.candidateRef === attempt.candidateRef &&
                sameDecision(publicationRequest.commercialTotal.decision, whole.outcome.decision)
            : whole.outcome.outcome === 'NO_APPLICABLE_PRICE' && sameOutcome(publicationRequest.outcome, whole.outcome);
        },
      });

      return yield* evaluation.evaluate.pipe(
        Effect.match({
          onFailure: (failure: PricingOrdinaryCurrentTerminalFailure) => {
            let finalAttempt: PricingEvaluationAttempt | undefined;
            if (Schema.is(PricingRetryExhaustedOutcomeSchema)(failure)) {
              const { finalAttempt: retryFinalAttempt } = failure;
              finalAttempt = retryFinalAttempt;
            } else if (Schema.is(PricingKnownInvalidOrConflictOutcomeSchema)(failure)) {
              finalAttempt = failure.attempt;
            }
            if (finalAttempt !== undefined) {
              const whole = retained.get(finalAttempt.attemptId);
              if (
                whole !== undefined &&
                Schema.is(PricingKnownInvalidOrConflictOutcomeSchema)(failure) &&
                (whole.outcome.outcome === 'PRICING_CONFIGURATION_ERROR' ||
                  whole.outcome.outcome === 'PRICING_CONFLICT')
              ) {
                return Effect.succeed<CurrentPricingDecisionEvaluationResult>(nonResolvedEvaluation(whole.outcome));
              }
              if (whole !== undefined && whole.outcome.outcome === 'PRICING_STALE') {
                return Effect.succeed<CurrentPricingDecisionEvaluationResult>(nonResolvedEvaluation(whole.outcome));
              }
              if (whole !== undefined && whole.outcome.outcome === 'PRICING_INDETERMINATE') {
                return Effect.succeed<CurrentPricingDecisionEvaluationResult>(
                  nonResolvedEvaluation(
                    {
                      ...whole.outcome,
                      inabilityEvidence: { ...whole.outcome.inabilityEvidence, attempts: 2 },
                    },
                    whole.promotionRejection,
                  ),
                );
              }
            }
            const mostRecent = [...retained.values()].at(-1);
            return mostRecent === undefined
              ? Effect.die('Bounded Pricing evaluation failed without retaining an attempt')
              : Effect.succeed<CurrentPricingDecisionEvaluationResult>(
                  nonResolvedEvaluation(
                    indeterminateOutcome(
                      request,
                      mostRecent.attempt.attempt,
                      retained.size,
                      retainedOwnerRefs(mostRecent),
                    ),
                    mostRecent.promotionRejection,
                  ),
                );
          },
          onSuccess: ({ publication }) => Effect.succeed<CurrentPricingDecisionEvaluationResult>(publication),
        }),
        Effect.flatMap((result) => result),
      );
    }),
  });
};

const publishResolvedWithOwners = (
  externalOwnerValidation: PricingExternalOwnerEvidenceValidationService,
  ownerFinalFence: PricingMaterialEvidenceOwnerFencePort,
): PublishResolvedForScope => {
  const publishResolved: PublishResolvedForScope = (request, scope) =>
    publishOrdinaryCurrentPricingForCustomer(request, scope).pipe(
      Effect.provideService(PricingExternalOwnerEvidenceValidation, externalOwnerValidation),
      Effect.provideService(PricingMaterialEvidenceOwnerFinalFence, ownerFinalFence),
    );
  return publishResolved;
};

/** Replaying selected material calls the owner, so the admitted composition must provide that operation. */
const requirePromotionFenceOperation = (key: PricingWholeEvaluationRequirements['promotionReplay']) =>
  requirePricingPromotionOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new PricingOwnerMaterialEvidenceFenceGatewayUnavailable({
          ownerModuleId: 'commerce.promotion',
          reason: cause.reason,
          retryable: true,
        }),
        'cause',
        { configurable: true, value: cause },
      ),
    ),
  );

/** What a first attempt proved, and when its owner proofs were verified together; nothing if it must be repeated. */
const provenByReady = (ready: CurrentPricingDecisionReadyPublication) =>
  ready.kind === 'PRICE_RESOLVED'
    ? { at: ready.materialEvidence.validatedAt, kind: ready.kind }
    : { at: ready.outcome.proof.currentness.verifiedAt, kind: ready.kind };
const provenByFirst = ({ attempt }: CurrentPricingDecisionWholeAttempt) =>
  attempt.kind === 'READY_FOR_FINAL_PUBLICATION'
    ? Option.some(provenByReady(attempt.publicationRequest))
    : Option.none();

// Load every first attempt before starting the ordinary publication fences. A retry still
// loads a wholly new attempt and can move the set's cut past another purchase's fence.
const prepareAlternative = (
  source: CurrentPricingDecisionWholeEvaluationPort,
  scope: OperationalScope,
  externalOwnerValidation: PricingExternalOwnerEvidenceValidationService,
  ownerFinalFence: PricingMaterialEvidenceOwnerFencePort,
) =>
  Effect.fn('Pricing.prepareCurrentDecision')(function* prepare(
    request: CurrentPricingDecisionRequest,
    trusted: CurrentPricingDecisionTrustedScope,
  ) {
    if (!matchesTrustedScope(request, trusted)) {
      return yield* new CurrentPricingDecisionScopeViolation({ reason: 'TRUSTED_SCOPE_MISMATCH' });
    }
    const first = yield* source.loadFresh(request, trusted, 1);
    const publish = Effect.gen(function* publishPrepared() {
      let confirmedThrough: string | undefined;
      const evaluation = makeCurrentPricingDecisionEvaluationService(
        {
          loadFresh: (input, authority, ordinal) =>
            ordinal === 1 ? Effect.succeed(first) : source.loadFresh(input, authority, ordinal),
        },
        Effect.fnUntraced(function* authorize(publication: PricingOrdinaryCurrentPublicationRequest) {
          const { confirmedThrough: observedAt, projection } = yield* projectFencedCurrentPricing(
            publication,
            scope,
          ).pipe(
            Effect.provideService(PricingExternalOwnerEvidenceValidation, externalOwnerValidation),
            Effect.provideService(PricingMaterialEvidenceOwnerFinalFence, ownerFinalFence),
          );
          confirmedThrough = observedAt;
          return projection;
        }),
      );
      const result = yield* evaluation.evaluate(request, trusted);
      return { confirmedThrough: result.kind === 'PRICE_RESOLVED' ? confirmedThrough : undefined, result };
    });
    return { proven: provenByFirst(first), publish };
  });

/** Capture the owner's operation guards and local transaction gateway once for publication and replay. */
const makeScopedCurrentPricingDecisionEvaluation = Effect.gen(function* scopedEvaluation() {
  const externalOwnerValidation = yield* PricingExternalOwnerEvidenceValidation;
  const catalog = yield* PricingCatalogMaterialEvidenceFenceGateway;
  const customerContext = yield* PricingCustomerContextMaterialEvidenceFenceGateway;
  const market = yield* PricingMarketMaterialEvidenceFenceGateway;
  const promotion = yield* PricingPromotionMaterialEvidenceFenceGateway;
  return (
    source: CurrentPricingDecisionWholeEvaluationPort,
    pricing: PricingOwnerMaterialEvidenceFenceGateway,
    compositionRevision: string,
    scope: OperationalScope,
    requirements?: PricingWholeEvaluationRequirements,
  ) => {
    const ownerFinalFence = makePricingMaterialEvidenceOwnerFinalFenceFromGateways(
      {
        'commerce.catalog': catalog,
        'commerce.customer-context': customerContext,
        'commerce.market-catalog':
          requirements === undefined
            ? market
            : {
                confirmObservedGenerationsThrough: (input) =>
                  requirePricingMarketFenceOperation(requirements.marketFinalFence).pipe(
                    Effect.andThen(() => market.confirmObservedGenerationsThrough(input)),
                  ),
                verifyOpaqueProofsAgainstCurrentState: (input) =>
                  requirePricingMarketFenceOperation(requirements.marketFinalFence).pipe(
                    Effect.andThen(() => market.verifyOpaqueProofsAgainstCurrentState(input)),
                  ),
              },
        'commerce.pricing': pricing,
        'commerce.promotion':
          requirements === undefined
            ? promotion
            : {
                // Without selected material the gateway proves absence; an installed owner is asked again.
                confirmObservedGenerationsThrough: (input) =>
                  input.observations.length === 0
                    ? promotion.confirmObservedGenerationsThrough(input)
                    : requirePromotionFenceOperation(requirements.promotionReplay).pipe(
                        Effect.andThen(() => promotion.confirmObservedGenerationsThrough(input)),
                      ),
                verifyOpaqueProofsAgainstCurrentState: (input) =>
                  input.sources.length === 0
                    ? promotion.verifyOpaqueProofsAgainstCurrentState(input)
                    : requirePromotionFenceOperation(requirements.promotionReplay).pipe(
                        Effect.andThen(() => promotion.verifyOpaqueProofsAgainstCurrentState(input)),
                      ),
              },
      },
      compositionRevision,
    );
    const publishSingle = publishResolvedWithOwners(externalOwnerValidation, ownerFinalFence);
    return {
      confirmThrough: (request: PricingMaterialEvidenceAssemblyRequest) =>
        finalizePricingMaterialEvidenceForPublication({ request, scope }).pipe(
          Effect.provideService(PricingMaterialEvidenceOwnerFinalFence, ownerFinalFence),
          Effect.map(({ finalFenceEvidence }) => finalFenceEvidence.observedAt),
        ),
      evaluation: makeCurrentPricingDecisionEvaluationService(source, (request) => publishSingle(request, scope)),
      prepare: prepareAlternative(source, scope, externalOwnerValidation, ownerFinalFence),
    };
  };
});

type ScopedFactory = Effect.Success<typeof makeScopedCurrentPricingDecisionEvaluation>;
type ScopedAlternativesFactory = (
  ...args: Parameters<ScopedFactory>
) => Pick<ReturnType<ScopedFactory>, 'prepare' | 'confirmThrough'>;

/** A purchase-purpose evaluation replays its own context, admits its voucher choices and states its gross basis (#898). */
const withPurchasePurpose = (
  base: CurrentPricingDecisionEvaluationService,
): CurrentPricingDecisionEvaluationService => ({
  evaluate: (request, trustedScope) => {
    const { purchasePurpose } = trustedScope;
    if (purchasePurpose === undefined) {
      return base.evaluate(request, trustedScope);
    }
    const replayed = base
      .evaluate(request, trustedScope)
      .pipe(
        Effect.provideService(PurchasePurposeContextReplay, purchasePurpose.replay),
        Effect.provideService(PurchasePurposeContextClaim, purchasePurpose.contextRequest),
      );
    const admitted = purchasePurpose.admitVoucherChoices
      ? replayed.pipe(Effect.provideService(PricingVoucherChoicesAdmitted, true))
      : replayed;
    return purchasePurpose.grossBasis === undefined
      ? admitted
      : admitted.pipe(Effect.provideService(PricingGrossBasisEvidenceService, purchasePurpose.grossBasis));
  },
});

export const makeCurrentPricingDecisionEvaluationFactory = (
  publishResolved: PublishResolvedForScope,
  makeScoped?: Effect.Success<typeof makeScopedCurrentPricingDecisionEvaluation>,
): CurrentPricingDecisionEvaluationFactoryService => ({
  make: (source, scopedPricingGateway, compositionRevision, scope, requirements) =>
    withPurchasePurpose(
      scopedPricingGateway === undefined || makeScoped === undefined
        ? makeCurrentPricingDecisionEvaluationService(source, (request) => publishResolved(request, scope))
        : makeScoped(source, scopedPricingGateway, compositionRevision, scope, requirements).evaluation,
    ),
  makeScoped,
});

export const currentPricingDecisionEvaluationFactoryLive = Layer.effect(
  CurrentPricingDecisionEvaluationFactory,
  Effect.gen(function* makeLiveFactory() {
    const externalOwnerValidation = yield* PricingExternalOwnerEvidenceValidation;
    const defaultOwnerFinalFence = yield* PricingMaterialEvidenceOwnerFinalFence;
    return makeCurrentPricingDecisionEvaluationFactory(
      publishResolvedWithOwners(externalOwnerValidation, defaultOwnerFinalFence),
      yield* makeScopedCurrentPricingDecisionEvaluation,
    );
  }),
);
