import { discoveryDisclosureOperation } from '@app/assortment-contracts/discovery-disclosure';
import { guestProductClassificationOperation } from '@app/catalog-selection-contracts/guest-product-classification';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';

/** The operation requirement each delegated call of the discovery-disclosure read is declared under. */
export const discoveryDisclosureRequirementKeys = {
  classification: 'commerce.assortment.requirement.guest-catalog-classification',
  guest: 'commerce.assortment.requirement.guest-discovery-admission',
} as const;

const disclosureCallers = [{ kind: 'person', legalEntityScope: 'subject' }] as const;
const disclosureCondition = 'commerce.assortment.condition.guest-discovery-disclosure';

/** The owner operations the discovery-disclosure read depends on, for a relayed public Guest shop request. */
export const assortmentDiscoveryRequirements = [
  {
    callers: disclosureCallers,
    condition: disclosureCondition,
    entrypointKey: discoveryDisclosureOperation.provider.entrypointKey,
    evidence: ['commerce.catalog.evidence.discovery.product-classification-current'],
    key: discoveryDisclosureRequirementKeys.classification,
    provider: guestProductClassificationOperation.provider,
  },
  {
    callers: disclosureCallers,
    condition: disclosureCondition,
    entrypointKey: discoveryDisclosureOperation.provider.entrypointKey,
    evidence: ['commerce.customer-context.evidence.discovery.selection-current'],
    key: discoveryDisclosureRequirementKeys.guest,
    provider: guestStorefrontDiscoveryContextOperation.provider,
  },
] satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];
