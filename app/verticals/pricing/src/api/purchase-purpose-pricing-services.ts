import type { OperationalScope, ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { currentPricingDecisionReadServiceFactoryFor } from './current-pricing-decision.read.ts';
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
  CurrentPricingDecisionEvaluationFactory,
  CurrentPricingDecisionEvaluationResult,
  CurrentPricingDecisionEvaluationService,
} from '../services/current-pricing-decision-evaluation.service.ts';
import type { PricingExternalOwnerEvidenceValidation } from '../services/external-owner-evidence-validation.service.ts';
import { contributionsOf } from '../services/purchase-purpose-contributions.ts';
import type {
  PurchasePurposeEvaluation,
  PurchasePurposePricingPorts,
  PurchasePurposePromotionView,
} from '../services/purchase-purpose-pricing.service.ts';

export { contributionsOf } from '../services/purchase-purpose-contributions.ts';

export interface PurchasePurposePricingReadServices {
  readonly ports: PurchasePurposePricingPorts;
}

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

/** What a purchase-purpose Read's service factory needs from the composition. */
export type PurchasePurposePricingReadEnvironment =
  | SecureRandom.SecureRandom
  | CurrentPricingDecisionEvaluationFactory
  | PricingExternalOwnerEvidenceValidation;

const purchasePurposeServicesFor = (
  requirement: PurchasePurposeContextVerifyRequirement,
  requirements: PricingWholeEvaluationRequirements,
): ReadServiceFactory<PurchasePurposePricingReadServices, PurchasePurposePricingReadEnvironment> => {
  const baseServiceFactory = currentPricingDecisionReadServiceFactoryFor(requirements);
  return Effect.fn('PurchasePurposePricingRead.serviceFactory')(function* purchasePurposeServiceFactory(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    compositionRevision: string | undefined,
  ) {
    const base = yield* baseServiceFactory(transaction, scope, compositionRevision);
    const crypto = yield* SecureRandom.SecureRandom;
    const installed = yield* Effect.serviceOption(PurchasePurposeContextVerifier);
    const verifier = Option.getOrElse(installed, () =>
      purchasePurposeContextVerifierFor(
        { compositionRevision: compositionRevision ?? '', requestCorrelation: scope.correlationId, requirement, scope },
        crypto,
      ),
    );
    return {
      ports: purchasePurposePortsFor(
        scope,
        base.evaluate,
        verifier.verify,
        purchaseCandidateAdmissionsFor(transaction, scope).isAdmitted,
        findValidPricingQuotationsFor(transaction),
      ),
    };
  });
};

/** The service factory of the whole-candidate Read and of its verification, each asking Customer Context once. */
export const purchasePurposeIssueServiceFactory = purchasePurposeServicesFor(
  purchasePurposeContextVerifyRequirements.issue,
  purchasePurposePricingRequirements,
);
export const purchasePurposeVerificationServiceFactory = purchasePurposeServicesFor(
  purchasePurposeContextVerifyRequirements.verification,
  purchasePurposePricingVerificationRequirements,
);
