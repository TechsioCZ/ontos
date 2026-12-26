/**
 * The owner operations the Cart calls to verify the evidence of one purchase candidate (E29 AD-1, ADR-0041).
 *
 * The Cart serves `verify-purchase-candidate` to the Storefront API edge as the storefront workload of the request and
 * relays that workload to each owner's own verification Read, as the Market bootstrap of Customer Context relays it.
 * Every call is declared in the manifest requirements, so a deployment that does not install the owner refuses to
 * start rather than to answer unavailable at run time.
 */
import { verifyPurchaseEvidenceOperation } from '@app/assortment-contracts/verify-purchase-evidence';
import { verifyCartAvailabilityEvidenceOperation } from '@app/availability-contracts/verify-cart-availability-evidence';
import { verifyCurrencyEvidenceOperation } from '@app/commerce-customer-context-contracts/verify-currency-evidence';
import { verifyPaymentTermsEvidenceOperation } from '@app/commerce-customer-context-contracts/verify-payment-terms-evidence';
import { verifyQuantityEvidenceOperation } from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import { catalogHistoricalSelectionOperation } from '@app/commerce-cart-contracts/catalog-historical-selection';
import { catalogQuantityPreparationOperation } from '@app/commerce-cart-contracts/catalog-quantity-preparation';
import { inventoryQualifiedContextOperation } from '@app/commerce-customer-context-contracts/inventory-qualified-context';
import { verifyPurchasePurposeContextOperation } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';
import { purchasePurposePricingVerificationOperation } from '@app/pricing-contracts/purchase-purpose-pricing-verification';
import { purchasePurposeTaxVerificationOperation } from '@app/tax-contracts/purchase-purpose-tax-verification';

export const verifyPurchaseCandidateEntrypoint = 'commerce.cart.api.verify-purchase-candidate';
const condition = 'commerce.cart.condition.verify-purchase-candidate';

const requirementOf = (
  operation: { readonly provider: { entrypointKey: string; moduleId: string; schemaVersion: string } },
  key: string,
  evidence: string,
) =>
  ({
    // The storefront workload of the request is relayed as itself, with the selling company of the Cart.
    callers: [{ kind: 'person', legalEntityScope: 'subject' }],
    condition,
    entrypointKey: verifyPurchaseCandidateEntrypoint,
    evidence: [evidence],
    key,
    provider: operation.provider,
  }) satisfies typeof OntosOperationRequirementSchema.Encoded;

/** Every owner call of the verification Read, as the manifest declares it; the Read declares the same keys on its calls. */
export const verifyPurchaseCandidateOperationRequirements = [
  requirementOf(
    catalogQuantityPreparationOperation,
    'commerce.cart.requirement.verify-candidate-catalog',
    'commerce.cart.evidence.catalog-quantity-preparation',
  ),
  requirementOf(
    catalogHistoricalSelectionOperation,
    'commerce.cart.requirement.verify-candidate-historical-selection',
    'commerce.cart.evidence.catalog-historical-selection',
  ),
  requirementOf(
    verifyPurchasePurposeContextOperation,
    'commerce.cart.requirement.verify-candidate-context',
    'commerce.cart.evidence.purchase-purpose-context',
  ),
  requirementOf(
    purchasePurposePricingVerificationOperation,
    'commerce.cart.requirement.verify-candidate-pricing',
    'commerce.cart.evidence.purchase-purpose-pricing',
  ),
  requirementOf(
    purchasePurposeTaxVerificationOperation,
    'commerce.cart.requirement.verify-candidate-tax',
    'commerce.cart.evidence.purchase-purpose-tax',
  ),
  requirementOf(
    verifyCurrencyEvidenceOperation,
    'commerce.cart.requirement.verify-candidate-currency',
    'commerce.cart.evidence.purchase-currency-resolution',
  ),
  requirementOf(
    verifyPaymentTermsEvidenceOperation,
    'commerce.cart.requirement.verify-candidate-payment-terms',
    'commerce.cart.evidence.payment-terms-resolution',
  ),
  requirementOf(
    verifyQuantityEvidenceOperation,
    'commerce.cart.requirement.verify-candidate-quantity',
    'commerce.cart.evidence.quantity-resolution',
  ),
  requirementOf(
    verifyPurchaseEvidenceOperation,
    'commerce.cart.requirement.verify-candidate-assortment',
    'commerce.cart.evidence.assortment-purchase',
  ),
  requirementOf(
    verifyCartAvailabilityEvidenceOperation,
    'commerce.cart.requirement.verify-candidate-availability',
    'commerce.cart.evidence.cart-availability',
  ),
] as const;

export const orderCommitmentContextEntrypoint = 'commerce.cart.api.order-commitment-context';

/** The one owner call of the commitment context: Customer Context's Inventory-qualified slice (#1935, #1996). */
export const orderCommitmentContextOperationRequirements = [
  {
    // The storefront workload of the request is relayed as itself, with the selling company of the Cart.
    callers: [{ kind: 'person', legalEntityScope: 'subject' }],
    condition: 'commerce.cart.condition.order-commitment-context',
    entrypointKey: orderCommitmentContextEntrypoint,
    evidence: ['commerce.cart.evidence.inventory-qualified-context'],
    key: 'commerce.cart.requirement.order-commitment-context-inventory-qualified-context',
    provider: inventoryQualifiedContextOperation.provider,
  },
] as const satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];
