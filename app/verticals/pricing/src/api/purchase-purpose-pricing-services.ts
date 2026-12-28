import type { PurchasePurposePricingRequest } from '@app/pricing-contracts/purchase-purpose-pricing';
import type { PurchasePurposePricingVerificationRequest } from '@app/pricing-contracts/purchase-purpose-pricing-verification';
import type { OperationalScope, ReadFinishContext, ReadPrepareContext } from '@app/core-runtime';
import { Effect, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { OperationContextUnavailable, ReadHandlerUnavailable } from '@app/core-runtime';
import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead } from '../integrations/current-pricing-decision-owner-final-fence.ts';
import { currentPricingDecisionWholeEvaluationPerRead } from '../integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import { resolveCurrentPricingDecisionTrustedScope } from '../services/current-pricing-decision-subject-authority.service.ts';
import { CurrentPricingDecisionEvaluationFactory } from '../services/current-pricing-decision-evaluation.service.ts';
import {
  purchasePurposePricingRequirements,
  purchasePurposePricingVerificationRequirements,
} from '../integrations/pricing-operation-requirements.ts';
import type { PricingWholeEvaluationRequirements } from '../integrations/pricing-operation-requirements.ts';
import {
  PurchasePurposeContextVerifier,
  purchasePurposeContextVerifierFor,
  purchasePurposeContextVerifyRequirements,
} from '../integrations/purchase-purpose-context-verifier.ts';
import type {
  PurchasePurposeContextVerifierService,
  PurchasePurposeContextVerifyRequirement,
} from '../integrations/purchase-purpose-context-verifier.ts';
import { findValidPricingQuotationsFor } from '../persistence/purchase-purpose-quotation-lookup.ts';
import { purchaseCandidateAdmissionsFor } from '../persistence/purchase-candidate-admission-persistence.ts';
import { isStorefrontApiActor, isStorefrontClientSubject } from '../services/purchase-purpose-verification-actor.ts';
import type {
  CurrentPricingDecisionEvaluationResult,
  CurrentPricingDecisionEvaluationService,
} from '../services/current-pricing-decision-evaluation.service.ts';
import { contributionsOf } from '../services/purchase-purpose-contributions.ts';
import type {
  PurchasePurposeEvaluation,
  PurchasePurposePricingPorts,
  PurchasePurposePromotionView,
} from '../services/purchase-purpose-pricing.service.ts';

export { contributionsOf } from '../services/purchase-purpose-contributions.ts';

/** What one whole-candidate evaluation decided, in the shape the purchase-purpose answer states it. */
export const purchasePurposeEvaluationOf = (
  evaluation: CurrentPricingDecisionEvaluationResult,
): PurchasePurposeEvaluation => {
  if (evaluation.kind === 'NON_RESOLVED') {
    const { outcome } = evaluation.outcome;
    return evaluation.promotionRejection === undefined
      ? { kind: 'NOT_RESOLVED', outcome }
      : { kind: 'NOT_RESOLVED', outcome, promotionRejection: evaluation.promotionRejection };
  }
  const { promotionComposition } = evaluation.commercialTotal.sourceEvidence.preRound.rawComposition;
  const promotion: PurchasePurposePromotionView =
    promotionComposition.kind === 'PROMOTION_NOT_SELECTED'
      ? { kind: 'NOT_ASKED' }
      : (() => {
          const { applicationSet } = promotionComposition.composition.promotion;
          return {
            appliedVoucherIds: applicationSet.applications.flatMap(({ voucherRef }) =>
              voucherRef === undefined ? [] : [voucherRef.resourceId],
            ),
            kind: 'ASKED' as const,
            notApplicable: applicationSet.notApplicable,
            outcome: applicationSet.outcome,
          };
        })();
  return {
    contributions: contributionsOf(evaluation.commercialTotal),
    kind: 'RESOLVED',
    projection: evaluation.projection,
    promotion,
    validatedAt: evaluation.materialEvidence.validatedAt,
  };
};

export const purchasePurposePortsFor = (
  scope: OperationalScope,
  evaluate: CurrentPricingDecisionEvaluationService['evaluate'],
  verifyContext: PurchasePurposeContextVerifierService['verify'],
  isAdmitted: PurchasePurposePricingPorts['isAdmitted'],
  findValidQuotations: PurchasePurposePricingPorts['findValidQuotations'],
): PurchasePurposePricingPorts => ({
  evaluate: ({ decision, purchaseContextEvidence, purchasePurpose, subject }) =>
    evaluate(
      { decision, subject },
      {
        purchaseContextEvidence,
        purchasePurpose,
        sellingLegalEntityId: scope.legalEntityId ?? '',
        tenantId: scope.tenantId,
      },
    ).pipe(Effect.map(purchasePurposeEvaluationOf)),
  findValidQuotations,
  isAdmitted,
  trusted: {
    legalEntityId: scope.legalEntityId ?? '',
    principalId: scope.principalId,
    storefrontApiActor: isStorefrontApiActor(scope),
    storefrontId: scope.trustedStorefrontId,
    storefrontWorkload: isStorefrontClientSubject(scope),
    tenantId: scope.tenantId,
  },
  verifyContext,
});

export const preparePurchasePurposePricing = Effect.fn('PurchasePurposePricingRead.prepare')(
  function* preparePurchasePurposePricing(
    _input: PurchasePurposePricingRequest | PurchasePurposePricingVerificationRequest,
    context: ReadPrepareContext,
  ) {
    if (context.compositionRevision === undefined) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Purchase-purpose Pricing requires a captured composition revision',
      });
    }
    yield* resolveCurrentPricingDecisionTrustedScope(context.scope);
    return context.compositionRevision;
  },
);

const ownerReadUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Purchase-purpose Pricing owner snapshot is unavailable',
    }),
    'cause',
    { value: cause },
  );

/** Each owner read borrows its own connection; no database transaction spans a remote verification. */
const purchasePurposeServicesFor = (
  requirement: PurchasePurposeContextVerifyRequirement,
  requirements: PricingWholeEvaluationRequirements,
) =>
  Effect.fn('PurchasePurposePricingRead.services')(function* purchasePurposeServices({
    prepared: compositionRevision,
    scope,
    transaction,
  }: ReadFinishContext<string, void>) {
    const source = yield* currentPricingDecisionWholeEvaluationPerRead(
      transaction,
      scope,
      compositionRevision,
      requirements,
    );
    const fence = pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead(transaction, scope, compositionRevision);
    const factory = yield* CurrentPricingDecisionEvaluationFactory;
    const base = factory.make(source, fence, compositionRevision, scope, requirements);
    const crypto = yield* SecureRandom.SecureRandom;
    const installed = yield* Effect.serviceOption(PurchasePurposeContextVerifier);
    const verifier = Option.getOrElse(installed, () =>
      purchasePurposeContextVerifierFor(
        { compositionRevision, requestCorrelation: scope.correlationId, requirement, scope },
        crypto,
      ),
    );
    return purchasePurposePortsFor(
      scope,
      base.evaluate,
      verifier.verify,
      (key) =>
        transaction((executor) => purchaseCandidateAdmissionsFor(executor, scope).isAdmitted(key)).pipe(
          Effect.mapError(ownerReadUnavailable),
        ),
      (subject, at) =>
        transaction((executor) => findValidPricingQuotationsFor(executor)(subject, at)).pipe(
          Effect.mapError(ownerReadUnavailable),
        ),
    );
  });

export const purchasePurposeIssuePorts = purchasePurposeServicesFor(
  purchasePurposeContextVerifyRequirements.issue,
  purchasePurposePricingRequirements,
);
export const purchasePurposeVerificationPorts = purchasePurposeServicesFor(
  purchasePurposeContextVerifyRequirements.verification,
  purchasePurposePricingVerificationRequirements,
);
