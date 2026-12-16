import { discoveryDisclosureOperation } from '@app/assortment-contracts/discovery-disclosure';
import { guestProductClassificationOperation } from '@app/catalog-selection-contracts/guest-product-classification';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';

/** The operation requirement each delegated call of the discovery-disclosure read is declared under. */
export const discoveryDisclosureRequirementKeys = {
  classification: 'commerce.assortment.requirement.guest-catalog-classification',
  guest: 'commerce.assortment.requirement.guest-discovery-admission',
  signedIn: 'commerce.assortment.requirement.signed-in-discovery-admission',
} as const;

const disclosureCallers = [{ kind: 'person', legalEntityScope: 'subject' }] as const;

/** The owner operations the discovery-disclosure read depends on, for relayed storefront requests. */
export const assortmentDiscoveryRequirements = [
  {
    callers: disclosureCallers,
    // Catalog supplies only B2C Product facts, never a Guest disclosure decision.
    condition: 'commerce.assortment.condition.discovery-requires-classification',
    entrypointKey: discoveryDisclosureOperation.provider.entrypointKey,
    evidence: ['commerce.catalog.evidence.discovery.product-classification-current'],
    key: discoveryDisclosureRequirementKeys.classification,
    provider: guestProductClassificationOperation.provider,
  },
  {
    callers: disclosureCallers,
    condition: 'commerce.assortment.condition.guest-discovery-disclosure',
    entrypointKey: discoveryDisclosureOperation.provider.entrypointKey,
    evidence: ['commerce.customer-context.evidence.discovery.selection-current'],
    key: discoveryDisclosureRequirementKeys.guest,
    provider: guestStorefrontDiscoveryContextOperation.provider,
  },
  {
    callers: disclosureCallers,
    condition: 'commerce.assortment.condition.signed-in-discovery-disclosure',
    entrypointKey: discoveryDisclosureOperation.provider.entrypointKey,
    evidence: ['commerce.customer-context.evidence.discovery.signed-in-selection-current'],
    key: discoveryDisclosureRequirementKeys.signedIn,
    provider: signedInStorefrontDiscoveryContextOperation.provider,
  },
] satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];
