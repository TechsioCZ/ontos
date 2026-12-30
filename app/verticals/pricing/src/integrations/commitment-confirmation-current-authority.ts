import type { PreparedOrderPricingBindingResponse } from '@app/commerce-order-contracts/prepared-order-pricing-binding';
import { trustedNow } from '@app/core-runtime';
import type { OperationContextUnavailable, OperationalScope } from '@app/core-runtime';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import type { CurrentPricingDecisionRequest } from '@app/pricing-contracts/current-pricing-decision';
import { PricingCommitmentConfirmationBindingSchema } from '@app/pricing-contracts/domain/commitment-confirmation';
import type {
  PricingCommitmentConfirmationBinding,
  PricingCommitmentConfirmationIssuanceOutcome,
} from '@app/pricing-contracts/domain/commitment-confirmation';
import { PricingCommercialTotalReadySchema } from '@app/pricing-contracts/domain/commercial-total';
import type { PricingEvaluationAttempt } from '@app/pricing-contracts/domain/material-change';
import { PricingMaterialEvidenceReadySchema } from '@app/pricing-contracts/domain/material-evidence';
import { PricingQuotationBindingSchema } from '@app/pricing-contracts/domain/quotation';
import type { PricingQuotationBinding, PricingQuotationIssuanceRequest } from '@app/pricing-contracts/domain/quotation';
import { Context, DateTime, Effect, Match, Option, Schema } from 'effect';

import type {
  FreshCurrentAuthorityInstallation,
  FreshCurrentOwners,
  ManageQuotationFreshCurrentResolver,
  ManageQuotationRejected,
} from '../actions/manage-quotation.action.ts';
import {
  freshCurrentResolverForScope,
  ManageQuotationUnavailable,
  quotationSubjectMatchesRequest,
} from '../actions/manage-quotation.action.ts';
import { projectPricingCommercialTotal } from '../services/commercial-total-projection.service.ts';
import {
  issueCurrentBackedConfirmation,
  PricingCurrentBackedConfirmationBindingRejected,
  PricingCurrentBackedConfirmationUnavailable,
} from '../services/current-backed-confirmation-issuance.service.ts';
import type {
  PricingCurrentBackedConfirmationIssuanceService,
  PricingCurrentBackedConfirmationProofIssuer,
} from '../services/current-backed-confirmation-issuance.service.ts';
import { completePricingCurrentBackedSource } from '../services/current-backed-confirmation-source.service.ts';
import type { PricingOrdinaryCurrentWholeAttempt } from '../services/ordinary-current-pricing-evaluation.service.ts';
import type {
  CurrentPricingDecisionReadyPublication,
  CurrentPricingDecisionWholeAttempt,
} from '../services/current-pricing-decision-evaluation.service.ts';

import type { PricingFinalizationAuthorityUnavailable } from './order-finalization-owner-gateways.ts';
import { manageCommitmentConfirmationRequirements } from './pricing-operation-requirements.ts';

/** Launch policy: the whole #788 commitment interval; Order verifies the instance again at its commit. */
const CURRENT_CONFIRMATION_VALIDITY_MILLISECONDS = 30_000;

/** One fresh whole-candidate evaluation, with the exact owner attempt whose publication the final fence accepted. */
export interface PricingCommitmentCurrentResolution {
  readonly acceptedAttempt: PricingEvaluationAttempt;
  readonly issuance: PricingQuotationIssuanceRequest;
}

export type PricingCommitmentCurrentResolver = (
  input: Parameters<ManageQuotationFreshCurrentResolver>[0],
) => Effect.Effect<PricingCommitmentCurrentResolution, ManageQuotationRejected | ManageQuotationUnavailable>;

const sameCommercialTotal = Schema.toEquivalence(PricingCommercialTotalReadySchema);
const sameMaterialEvidence = Schema.toEquivalence(PricingMaterialEvidenceReadySchema);

/** The published result names its attempt only by content: exactly one observed attempt may carry it. */
export const acceptedCurrentAttempt = (
  issuance: PricingQuotationIssuanceRequest,
  observed: readonly {
    readonly attempt: PricingOrdinaryCurrentWholeAttempt<
      | Omit<Extract<CurrentPricingDecisionReadyPublication, { kind: 'PRICE_RESOLVED' }>, 'ordinaryPublicationRequest'>
      | Exclude<CurrentPricingDecisionReadyPublication, { kind: 'PRICE_RESOLVED' }>
    >;
  }[],
): Option.Option<PricingEvaluationAttempt> => {
  const matches = observed.flatMap(({ attempt }) =>
    attempt.kind === 'READY_FOR_FINAL_PUBLICATION' &&
    attempt.publicationRequest.kind === 'PRICE_RESOLVED' &&
    sameCommercialTotal(attempt.publicationRequest.commercialTotal, issuance.currentResult.commercialTotal) &&
    sameMaterialEvidence(attempt.publicationRequest.materialEvidence, issuance.materialEvidence)
      ? [attempt.attempt]
      : [],
  );
  const [only, ...others] = matches;
  return only !== undefined && others.length === 0 ? Option.some(only) : Option.none();
};

export const commitmentCurrentResolverForScope = Effect.fn('PricingCommitmentConfirmationCurrentAuthority.forScope')(
  function* forScope(installation: FreshCurrentAuthorityInstallation, owners: FreshCurrentOwners) {
    const observed: CurrentPricingDecisionWholeAttempt[] = [];
    const observe = (whole: CurrentPricingDecisionWholeAttempt) =>
      Effect.sync(() => {
        observed.push(whole);
      });
    const resolveFresh = yield* freshCurrentResolverForScope(
      installation,
      manageCommitmentConfirmationRequirements,
      owners,
      (source) => ({
        loadFresh: (request, trusted, ordinal) => source.loadFresh(request, trusted, ordinal).pipe(Effect.tap(observe)),
      }),
    );
    const resolver: PricingCommitmentCurrentResolver = (input) =>
      resolveFresh(input).pipe(
        Effect.flatMap((issuance) =>
          Option.match(acceptedCurrentAttempt(issuance, observed), {
            onNone: () =>
              Effect.fail(
                new ManageQuotationUnavailable({
                  code: 'manage_quotation_current_authority_unavailable',
                  reason: 'A published Current Pricing result is not bound to exactly one observed owner attempt',
                }),
              ),
            onSome: (acceptedAttempt) => Effect.succeed({ acceptedAttempt, issuance }),
          }),
        ),
      );
    return resolver;
  },
);
const unavailable = (reason: string) => new PricingCurrentBackedConfirmationUnavailable({ reason, retryable: true });

const bounded = (reason: string): string => reason.trim().slice(0, 1000) || 'Pricing Current authority refused';

const sourceInvalid = (reason: string): PricingCommitmentConfirmationIssuanceOutcome => ({
  _tag: 'SOURCE_INVALID',
  reason: bounded(reason),
  retryable: false,
});

const sourceUnverifiable = (reason: string, retryable = true): PricingCommitmentConfirmationIssuanceOutcome => ({
  _tag: 'SOURCE_UNVERIFIABLE',
  reason: bounded(reason),
  retryable,
});

const resolverFailureOutcome = (failure: ManageQuotationRejected | ManageQuotationUnavailable) =>
  Match.value(failure).pipe(
    Match.tag('ManageQuotationUnavailable', ({ reason }) => sourceUnverifiable(reason)),
    Match.tag('ManageQuotationRejected', ({ code, reason }) =>
      code === 'manage_quotation_issuer_mismatch' ? sourceUnverifiable(reason, false) : sourceInvalid(reason),
    ),
    Match.exhaustive,
  );

const samePurchase = Schema.toEquivalence(PricingQuotationBindingSchema);
const sameRequest = Schema.toEquivalence(CurrentPricingDecisionRequestSchema);

/** The subject evidence reference names one Customer Context verification; the fresh one replaces it, nothing else. */
const purchaseIdentityMatches = (bound: PricingQuotationBinding, evaluated: PricingQuotationBinding): boolean =>
  samePurchase(
    bound,
    bound.subject.kind === 'AUTHENTICATED' && evaluated.subject.kind === 'AUTHENTICATED'
      ? { ...evaluated, subject: { ...evaluated.subject, subjectEvidenceRef: bound.subject.subjectEvidenceRef } }
      : evaluated,
  );

/** What the permanent Order binding authority proves: the exact frozen Current request of the bound purchase. */
export interface PricingCommitmentBoundCurrentPurchase {
  readonly candidate: { readonly candidateHash: string; readonly pricing: CurrentPricingDecisionRequest };
  readonly provenance: PreparedOrderPricingBindingResponse['provenance'];
  readonly quotationRef?: string | undefined;
}

export interface PricingProductionCurrentIssuanceDependencies {
  readonly issueProof: PricingCurrentBackedConfirmationProofIssuer['issueProof'];
  /** Built once per issuance, so the evaluation it observes is that issuance's own. Absent: not installed. */
  readonly resolver: Option.Option<Effect.Effect<PricingCommitmentCurrentResolver, OperationContextUnavailable>>;
  readonly trusted: Pick<OperationalScope, 'legalEntityId' | 'principalId' | 'tenantId'>;
  readonly verifyBinding: (
    binding: PricingCommitmentConfirmationBinding,
  ) => Effect.Effect<PricingCommitmentBoundCurrentPurchase, PricingFinalizationAuthorityUnavailable>;
}

const BindingCarrierSchema = Schema.Struct({ binding: PricingCommitmentConfirmationBindingSchema });

/**
 * Production Current-backed issuance (#788/#902). The permanent Order binding supplies the exact frozen purchase, a
 * fresh whole evaluation prices it under the owner final fence, and the issuance service mints only the exact result.
 * Every unproven step answers a typed non-success; nothing is issued from a stored or reconstructed result.
 */
export class PricingCurrentIssuance extends Context.Service<
  PricingCurrentIssuance,
  PricingProductionCurrentIssuanceDependencies
>()('@app/pricing/integrations/commitment-confirmation-current-authority/PricingCurrentIssuance') {}
export const issueProductionCurrent = Effect.fn('PricingCommitmentConfirmation.issueCurrent')(function* issueCurrent(
  input: Parameters<PricingCurrentBackedConfirmationIssuanceService['issue']>[0],
) {
  const dependencies = yield* PricingCurrentIssuance;
  const carrier = Schema.decodeUnknownOption(BindingCarrierSchema)(input);
  if (Option.isNone(carrier)) {
    return sourceInvalid('The Current-backed Confirmation issuance request is invalid');
  }
  const { binding } = carrier.value;
  if (Option.isNone(dependencies.resolver)) {
    return sourceUnverifiable('CURRENT_CONFIRMATION_PRODUCTION_AUTHORITY_NOT_INSTALLED');
  }
  const bound = yield* dependencies.verifyBinding(binding).pipe(Effect.option);
  if (Option.isNone(bound)) {
    return sourceUnverifiable('PERMANENT_ORDER_BINDING_UNVERIFIABLE');
  }
  if (bound.value.provenance !== 'commerce.order.prepared-pricing-binding.v2') {
    return sourceUnverifiable('The prepared Order binding does not identify a direct pricing source', false);
  }
  if (bound.value.quotationRef !== undefined) {
    return sourceInvalid('The prepared Order purchase is Quotation-backed; quoted terms are never repriced as Current');
  }
  const frozen = bound.value.candidate.pricing;
  if (!quotationSubjectMatchesRequest(frozen, binding.purchase)) {
    return { _tag: 'BINDING_MISMATCH' as const, reason: 'PURCHASE_CHANGED' as const, retryable: false as const };
  }
  const resolver = yield* dependencies.resolver.value.pipe(Effect.option);
  if (Option.isNone(resolver)) {
    return sourceUnverifiable('Fresh Current Pricing authority is unavailable for this scope');
  }
  const started = yield* Effect.option(trustedNow);
  if (Option.isNone(started)) {
    return sourceUnverifiable('The database clock is unavailable for this evaluation');
  }
  const now = started.value;
  const resolved = yield* resolver
    .value({
      candidateRef: binding.purchase.candidateRef,
      currentDecision: { ...frozen, decision: { ...frozen.decision, operationTime: DateTime.formatIso(now) } },
      trusted: {
        legalEntityId: dependencies.trusted.legalEntityId,
        principalId: dependencies.trusted.principalId,
        tenantId: dependencies.trusted.tenantId,
        trustedOperationAt: DateTime.toDate(now),
      },
    })
    .pipe(
      Effect.match({
        onFailure: (failure) => ({ failure: resolverFailureOutcome(failure) }) as const,
        onSuccess: (resolution) => ({ resolution }) as const,
      }),
    );
  if ('failure' in resolved) {
    return resolved.failure;
  }
  const { acceptedAttempt, issuance } = resolved.resolution;
  if (!purchaseIdentityMatches(binding.purchase, issuance.binding)) {
    return { _tag: 'BINDING_MISMATCH' as const, reason: 'PURCHASE_CHANGED' as const, retryable: false as const };
  }
  const source = completePricingCurrentBackedSource({
    acceptedAttempt,
    commercialTotal: issuance.currentResult.commercialTotal,
    materialEvidence: issuance.materialEvidence,
  });
  if (Option.isNone(source)) {
    return sourceUnverifiable('The accepted Current attempt does not retain one complete coherent material snapshot');
  }
  const publication = yield* projectPricingCommercialTotal(issuance.currentResult.commercialTotal).pipe(Effect.option);
  if (Option.isNone(publication)) {
    return sourceUnverifiable('The fenced Current result cannot reproduce its customer publication');
  }
  const { attempt } = source.value.currentness;
  return yield* issueCurrentBackedConfirmation(input, {
    bindingAuthority: {
      verifyUnchangedBinding: ({ binding: requested }) =>
        dependencies.verifyBinding(requested).pipe(
          Effect.mapError(
            (cause) =>
              new PricingCurrentBackedConfirmationUnavailable({
                cause,
                reason: 'PERMANENT_ORDER_BINDING_UNVERIFIABLE',
                retryable: true,
              }),
          ),
          Effect.flatMap((final) =>
            final.provenance === 'commerce.order.prepared-pricing-binding.v2' &&
            final.quotationRef === undefined &&
            final.candidate.candidateHash === bound.value.candidate.candidateHash &&
            sameRequest(final.candidate.pricing, frozen)
              ? Effect.void
              : Effect.fail(new PricingCurrentBackedConfirmationBindingRejected({ reason: 'PURCHASE_CHANGED' })),
          ),
        ),
    },
    currentEvaluation: {
      evaluate: Effect.succeed({
        acceptedAttempt: attempt,
        attempts: attempt.attemptOrdinal,
        currentness: source.value.currentness,
        outcome: 'ORDINARY_CURRENT_PRICING_PUBLISHED' as const,
        publication: publication.value,
      }),
    },
    proofIssuer: { issueProof: dependencies.issueProof },
    sourceAuthority: {
      resolveCurrentSource: ({ evaluation }) =>
        evaluation.acceptedAttempt.attemptId === attempt.attemptId
          ? Effect.succeed(source.value)
          : Effect.fail(unavailable('The Current source belongs to another evaluation attempt')),
    },
    trustedTime: {
      readIssuedAt: trustedNow.pipe(
        Effect.mapBoth({
          onFailure: (cause) =>
            new PricingCurrentBackedConfirmationUnavailable({
              cause,
              reason: 'The database clock is unavailable',
              retryable: true,
            }),
          onSuccess: DateTime.formatIso,
        }),
      ),
    },
    validityPolicy: { selectDurationMilliseconds: () => Effect.succeed(CURRENT_CONFIRMATION_VALIDITY_MILLISECONDS) },
  });
});
