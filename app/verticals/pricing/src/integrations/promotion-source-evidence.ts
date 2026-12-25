/**
 * How one replayed Promotion proof is named as Pricing source evidence. The candidate read and the
 * final fence build it from the same values, so any owner change is visible to both.
 */
import { PromotionMerchandiseApplicationSetSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import type { VerifiedPromotionApplicationSet } from '@app/pricing-contracts/domain/promotion-application-set';
import type {
  PricingPromotionApplication,
  PricingPromotionCompositionCurrentness,
} from '@app/pricing-contracts/domain/promotion-composition';
import { DateTime, Schema } from 'effect';

import { pricingPromotionProofRef } from '../services/promotion-application.service.ts';

const sameApplicationSet = Schema.toEquivalence(PromotionMerchandiseApplicationSetSchema);

/** Absent when the owner now answers with other material than the calculation used. */
export const promotionOwnerMaterial = (input: {
  readonly application: PricingPromotionApplication;
  readonly currentness: PricingPromotionCompositionCurrentness;
  readonly verified: VerifiedPromotionApplicationSet;
}) => {
  const { application, currentness, verified } = input;
  const { applicationSet } = application;
  const { proofId } = currentness.replay;
  const unchanged =
    verified.proofId === proofId &&
    verified.ownerRevision === application.ownerDecisionRevision &&
    verified.completenessEvidence.scope.predicateRef === currentness.exactPredicateRef &&
    sameApplicationSet(verified.applicationSet, applicationSet);
  const proofRef = pricingPromotionProofRef(proofId);
  const material = {
    currentFacts: verified.applicationSet.applications.map(({ applicationId }) => ({
      effectiveFrom: DateTime.formatIso(verified.issuedAt),
      effectiveTo: DateTime.formatIso(verified.currentThrough),
      factRef: `commerce.promotion:application:${applicationId}`,
      factRevisionRef: verified.ownerRevision,
      verificationRef: `${proofRef}:application:${applicationId}`,
    })),
    ownerRootRef: `commerce.promotion:tenant:${applicationSet.tenantId}`,
    predicateRef: verified.completenessEvidence.scope.predicateRef,
    verificationRef: `${proofRef}:${verified.ownerRevision}`,
  };
  return unchanged ? material : undefined;
};
