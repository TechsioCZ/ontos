import { requireModuleOperation } from '@app/core-runtime';
import { Effect } from 'effect';

import { PricingCatalogSelectionUnavailable } from '../../shared/domain/pricing-catalog-selection-unavailable.ts';
import { PricingCommercialContextUnavailable } from '../../shared/domain/pricing-commercial-context-unavailable.ts';
import {
  CurrentPricingDecisionSubjectAuthority,
  CurrentPricingDecisionSubjectAuthorityUnavailable,
} from '../services/current-pricing-decision-subject-authority.service.ts';
import type { CurrentPricingDecisionSubjectAuthorityInput } from '../services/current-pricing-decision-subject-authority.service.ts';
import { PriceGroupInterpretationDependencyFailure } from '../services/price-group-interpretation.service.ts';
import { PricingPromotionUnavailable } from '../services/pricing-promotion-unavailable.ts';
import { PricingOwnerMaterialEvidenceFenceGatewayUnavailable } from './material-evidence-owner-final-fence.ts';

/** Fixed by the genuine Read factory, never by the request's business input. */
export const currentPricingDecisionRequirements = {
  assignedGroupCompatibility: 'commerce.pricing.requirement.current-pricing-decision-assigned-group-compatibility',
  marketFinalFence: 'commerce.pricing.requirement.current-pricing-decision-market-final-fence',
  profilePriceGroup: 'commerce.pricing.requirement.current-pricing-decision-profile-price-group',
  promotionReplay: 'commerce.pricing.requirement.current-pricing-decision-promotion-replay',
  purchaseContext: 'commerce.pricing.requirement.current-pricing-decision-purchase-context',
  purposeEquivalence: 'commerce.pricing.requirement.current-pricing-decision-purpose-equivalence',
  quantityBasis: 'commerce.pricing.requirement.current-pricing-decision-quantity-basis',
} as const;

export const currentPricingAlternativesRequirements = {
  assignedGroupCompatibility: 'commerce.pricing.requirement.current-pricing-alternatives-assigned-group-compatibility',
  marketFinalFence: 'commerce.pricing.requirement.current-pricing-alternatives-market-final-fence',
  profilePriceGroup: 'commerce.pricing.requirement.current-pricing-alternatives-profile-price-group',
  promotionReplay: 'commerce.pricing.requirement.current-pricing-alternatives-promotion-replay',
  purchaseContext: 'commerce.pricing.requirement.current-pricing-alternatives-purchase-context',
  purposeEquivalence: 'commerce.pricing.requirement.current-pricing-alternatives-purpose-equivalence',
  quantityBasis: 'commerce.pricing.requirement.current-pricing-alternatives-quantity-basis',
} as const;

/** Fixed by the genuine Action factory, independently from the Read's requirements. */
export const manageQuotationRequirements = {
  assignedGroupCompatibility: 'commerce.pricing.requirement.manage-quotation-assigned-group-compatibility',
  marketFinalFence: 'commerce.pricing.requirement.manage-quotation-market-final-fence',
  profilePriceGroup: 'commerce.pricing.requirement.manage-quotation-profile-price-group',
  promotionReplay: 'commerce.pricing.requirement.manage-quotation-promotion-replay',
  purchaseContext: 'commerce.pricing.requirement.manage-quotation-purchase-context',
  purposeEquivalence: 'commerce.pricing.requirement.manage-quotation-purpose-equivalence',
  quantityBasis: 'commerce.pricing.requirement.manage-quotation-quantity-basis',
} as const;

/** Fixed by the genuine commitment Action factory: a Current-backed Confirmation reruns the whole evaluation (#902). */
export const manageCommitmentConfirmationRequirements = {
  assignedGroupCompatibility:
    'commerce.pricing.requirement.manage-commitment-confirmation-assigned-group-compatibility',
  marketFinalFence: 'commerce.pricing.requirement.manage-commitment-confirmation-market-final-fence',
  profilePriceGroup: 'commerce.pricing.requirement.manage-commitment-confirmation-profile-price-group',
  promotionReplay: 'commerce.pricing.requirement.manage-commitment-confirmation-promotion-replay',
  purchaseContext: 'commerce.pricing.requirement.manage-commitment-confirmation-purchase-context',
  purposeEquivalence: 'commerce.pricing.requirement.manage-commitment-confirmation-purpose-equivalence',
  quantityBasis: 'commerce.pricing.requirement.manage-commitment-confirmation-quantity-basis',
} as const;

/**
 * The whole-candidate Reads of the Storefront API edge price a purchase with the same owner evidence as the current
 * decision; a requirement belongs to exactly one entrypoint of the manifest, so each of them states its own set. The
 * purchase context is proven by the Read's own verifier (`purchase-purpose-pricing-context-verify`).
 */
export const purchasePurposePricingRequirements = {
  assignedGroupCompatibility: 'commerce.pricing.requirement.purchase-purpose-pricing-assigned-group-compatibility',
  marketFinalFence: 'commerce.pricing.requirement.purchase-purpose-pricing-market-final-fence',
  profilePriceGroup: 'commerce.pricing.requirement.purchase-purpose-pricing-profile-price-group',
  promotionReplay: 'commerce.pricing.requirement.purchase-purpose-pricing-promotion-replay',
  purchaseContext: 'commerce.pricing.requirement.purchase-purpose-pricing-context-verify',
  purposeEquivalence: 'commerce.pricing.requirement.purchase-purpose-pricing-purpose-equivalence',
  quantityBasis: 'commerce.pricing.requirement.purchase-purpose-pricing-quantity-basis',
} as const;

export const purchasePurposePricingVerificationRequirements = {
  assignedGroupCompatibility:
    'commerce.pricing.requirement.purchase-purpose-pricing-verification-assigned-group-compatibility',
  marketFinalFence: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-market-final-fence',
  profilePriceGroup: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-profile-price-group',
  promotionReplay: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-promotion-replay',
  purchaseContext: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-context-verify',
  purposeEquivalence: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-purpose-equivalence',
  quantityBasis: 'commerce.pricing.requirement.purchase-purpose-pricing-verification-quantity-basis',
} as const;

export type PricingWholeEvaluationRequirements =
  | typeof currentPricingAlternativesRequirements
  | typeof currentPricingDecisionRequirements
  | typeof manageCommitmentConfirmationRequirements
  | typeof manageQuotationRequirements
  | typeof purchasePurposePricingRequirements
  | typeof purchasePurposePricingVerificationRequirements;

type CatalogRequirement =
  | 'commerce.pricing.requirement.define-price-catalog'
  | 'commerce.pricing.requirement.define-prices-bulk-catalog'
  | 'commerce.pricing.requirement.manage-product-prices-bulk-catalog'
  | 'commerce.pricing.requirement.define-commercial-fee-catalog'
  | 'commerce.pricing.requirement.revise-commercial-fee-catalog'
  | 'commerce.pricing.requirement.manage-product-commercial-fees-bulk-catalog'
  | PricingWholeEvaluationRequirements['quantityBasis' | 'purposeEquivalence'];

export const requirePricingCatalogOperation = (key: CatalogRequirement) =>
  requireModuleOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new PricingCatalogSelectionUnavailable({
          code: 'pricing_catalog_selection_unavailable',
          reason: 'The required Catalog operation is unavailable in the admitted composition',
          retryable: true,
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

export const requirePricingCommercialContextOperation = (
  key:
    | 'commerce.pricing.requirement.define-price-market'
    | 'commerce.pricing.requirement.define-prices-bulk-market'
    | 'commerce.pricing.requirement.manage-product-prices-bulk-market',
) =>
  requireModuleOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new PricingCommercialContextUnavailable({
          code: 'pricing_commercial_context_unavailable',
          reason: 'The required Market operation is unavailable in the admitted composition',
          retryable: true,
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

export const requirePricingSubjectOperation = (
  key:
    | PricingWholeEvaluationRequirements['purchaseContext']
    | 'commerce.pricing.requirement.quotation-verify-purchase-context',
) =>
  requireModuleOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new CurrentPricingDecisionSubjectAuthorityUnavailable({
          reason: 'OWNER_VERIFICATION_UNAVAILABLE',
          retryable: true,
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

export const requirePricingPriceGroupOperation = (
  key: PricingWholeEvaluationRequirements['profilePriceGroup' | 'assignedGroupCompatibility'],
  owner: 'COMMERCE_ASSIGNMENT' | 'PRICE_GROUP_COMPATIBILITY',
) =>
  requireModuleOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new PriceGroupInterpretationDependencyFailure({
          kind: 'UNAVAILABLE',
          owner,
          reason: 'The required Price Group owner operation is unavailable in the admitted composition',
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

export const requirePricingPromotionOperation = (key: PricingWholeEvaluationRequirements['promotionReplay']) =>
  requireModuleOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new PricingPromotionUnavailable({
          reason: 'The required Promotion owner operation is unavailable in the admitted composition',
          retryable: true,
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

export const requirePricingMarketFenceOperation = (key: PricingWholeEvaluationRequirements['marketFinalFence']) =>
  requireModuleOperation(key).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new PricingOwnerMaterialEvidenceFenceGatewayUnavailable({
          ownerModuleId: 'commerce.market-catalog',
          reason: 'The required Market final-fence operation is unavailable in the admitted composition',
          retryable: true,
        }),
        'cause',
        { value: cause },
      ),
    ),
  );

/** Use the owner authority only after the genuine execution satisfies its fixed requirement. */
export const verifyPricingSubjectForRequirement = (
  requirement: Parameters<typeof requirePricingSubjectOperation>[0],
  input: CurrentPricingDecisionSubjectAuthorityInput,
) =>
  requirePricingSubjectOperation(requirement).pipe(
    Effect.andThen(CurrentPricingDecisionSubjectAuthority),
    Effect.flatMap((authority) => authority.verify(input)),
  );
