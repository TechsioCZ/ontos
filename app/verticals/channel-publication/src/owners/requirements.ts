import { storefrontAddressesOperation } from '@app/storefront-url-contracts/storefront-addresses';
import { publicationDisclosureOperation } from '@app/assortment-contracts/publication-disclosure';
import { publicationAvailabilityOperation } from '@app/availability-contracts/publication-availability';
import { catalogPublicationSourceOperation } from '@app/catalog-selection-contracts/catalog-publication-source';
import { catalogTaxCategoryOperation } from '@app/catalog-selection-contracts/catalog-tax-category';
import { publicMinimumQuantityOperation } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { resolveCommerceMarketOperation } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { contentChangesOperation } from '@app/content-contracts/content-changes';
import { publishedContentOperation } from '@app/content-contracts/published-content';
import { publishedContentSetOperation } from '@app/content-contracts/published-content-set';
import type { OntosOperationRequirementSchema, OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import { publicOfferPriceOperation } from '@app/pricing-contracts/public-offer-price';
import { retentionClassificationOperation } from '@app/privacy-contracts/retention-classification';
import { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';
import { storefrontDispatchTimeOperation } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { publicGrossPriceOperation } from '@app/tax-contracts/public-gross-price';

import { revisionBuilderWorkload } from '../refresh/system-workloads.ts';
import { ownerReadsWorkload, retentionCheckWorkload } from './workload.ts';

/*
 * The owner Reads the revision builder may be delegated to (#1722). Each one is named here once: the manifest declares
 * the call and the conditional requirement from it, and the adapter asks under the same keys.
 * `legalEntityScope` is the receiving Read's scope, `asks` whether the Read is asked within the selling company of the
 * context (`subject`) or for the Tenant alone.
 */

export const buildRevisionWorkerKey = 'commerce.channel-publication.build-revision';

/** The Market Catalog is one Read, asked within a seller to confirm a feed and for the Tenant to find a Storefront's Markets. */
const marketRead = {
  audience: 'commerce-market-catalog',
  declarationKey: 'commerce.market-catalog.market.resolve',
  evidence: 'commerce.market-catalog.evidence.resolve-commerce-market',
  legalEntityScope: 'optional',
  provider: resolveCommerceMarketOperation.provider,
} as const;

const registryAudience = 'storefront-registry';

export const ownerReadDestinations = {
  addresses: {
    asks: 'tenant',
    audience: registryAudience,
    declarationKey: 'commerce.storefront-registry.storefront-addresses.read',
    evidence: 'commerce.storefront-registry.evidence.storefront-addresses',
    legalEntityScope: 'optional',
    operationRequirementKey: 'commerce.channel-publication.requirement.storefront-addresses',
    provider: storefrontAddressesOperation.provider,
    workloadKey: 'commerce.storefront-registry.address-reader',
  },
  application: {
    asks: 'tenant',
    audience: registryAudience,
    declarationKey: 'commerce.storefront-registry.storefront-application.read-current',
    evidence: 'commerce.storefront-registry.evidence.current-storefront-application',
    legalEntityScope: 'optional',
    operationRequirementKey: 'commerce.channel-publication.requirement.current-storefront-application',
    provider: currentStorefrontApplicationOperation.provider,
  },
  assortment: {
    asks: 'tenant',
    audience: 'assortment',
    declarationKey: 'commerce.assortment.publication-disclosure.read',
    evidence: 'commerce.assortment.evidence.publication-disclosure',
    legalEntityScope: 'forbidden',
    operationRequirementKey: 'commerce.channel-publication.requirement.publication-disclosure',
    provider: publicationDisclosureOperation.provider,
  },
  availability: {
    asks: 'subject',
    audience: 'availability',
    declarationKey: 'commerce.availability.publication-availability.read',
    evidence: 'commerce.availability.evidence.publication-availability',
    legalEntityScope: 'required',
    operationRequirementKey: 'commerce.channel-publication.requirement.publication-availability',
    provider: publicationAvailabilityOperation.provider,
  },
  catalog: {
    asks: 'tenant',
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-publication-source.read',
    evidence: 'commerce.catalog.evidence.catalog-publication-source',
    legalEntityScope: 'forbidden',
    operationRequirementKey: 'commerce.channel-publication.requirement.catalog-publication-source',
    provider: catalogPublicationSourceOperation.provider,
  },
  contentChanges: {
    asks: 'tenant',
    audience: 'content',
    declarationKey: 'commerce.content.published-changes.read',
    evidence: 'commerce.content.evidence.content-changes',
    legalEntityScope: 'optional',
    operationRequirementKey: 'commerce.channel-publication.requirement.content-changes',
    provider: contentChangesOperation.provider,
  },
  contentPublished: {
    asks: 'tenant',
    audience: 'content',
    declarationKey: 'commerce.content.published.read',
    evidence: 'commerce.content.evidence.published-content',
    legalEntityScope: 'optional',
    operationRequirementKey: 'commerce.channel-publication.requirement.published-content',
    provider: publishedContentOperation.provider,
  },
  contentSet: {
    asks: 'tenant',
    audience: 'content',
    declarationKey: 'commerce.content.published-set.read',
    evidence: 'commerce.content.evidence.published-content-set',
    legalEntityScope: 'optional',
    operationRequirementKey: 'commerce.channel-publication.requirement.published-content-set',
    provider: publishedContentSetOperation.provider,
  },
  dispatchTime: {
    asks: 'tenant',
    audience: registryAudience,
    declarationKey: 'commerce.storefront-registry.storefront-dispatch-time.read',
    evidence: 'commerce.storefront-registry.evidence.storefront-dispatch-time',
    legalEntityScope: 'forbidden',
    operationRequirementKey: 'commerce.channel-publication.requirement.storefront-dispatch-time',
    provider: storefrontDispatchTimeOperation.provider,
  },
  grossPrice: {
    asks: 'subject',
    audience: 'tax',
    declarationKey: 'commerce.tax.public-gross-price.read',
    evidence: 'commerce.tax.evidence.public-gross-price',
    legalEntityScope: 'required',
    operationRequirementKey: 'commerce.channel-publication.requirement.public-gross-price',
    provider: publicGrossPriceOperation.provider,
  },
  market: {
    ...marketRead,
    asks: 'subject',
    operationRequirementKey: 'commerce.channel-publication.requirement.resolve-commerce-market',
  },
  marketDiscovery: {
    ...marketRead,
    asks: 'tenant',
    // Core holds one requirement per condition and provider, so the second way of asking states its own condition.
    condition: 'commerce.channel-publication.condition.public-market-discovery-required',
    operationRequirementKey: 'commerce.channel-publication.requirement.discover-commerce-markets',
  },
  minimumQuantity: {
    asks: 'subject',
    audience: 'commerce-customer-context',
    declarationKey: 'commerce.customer-context.public-minimum-quantity.read',
    evidence: 'commerce.customer-context.evidence.public-minimum-quantity',
    legalEntityScope: 'required',
    operationRequirementKey: 'commerce.channel-publication.requirement.public-minimum-quantity',
    provider: publicMinimumQuantityOperation.provider,
  },
  offerPrice: {
    asks: 'subject',
    audience: 'pricing',
    declarationKey: 'commerce.pricing.public-offer-price.read',
    evidence: 'commerce.pricing.evidence.public-offer-price',
    legalEntityScope: 'required',
    operationRequirementKey: 'commerce.channel-publication.requirement.public-offer-price',
    provider: publicOfferPriceOperation.provider,
  },
  retentionRules: {
    asks: 'subject',
    audience: 'privacy',
    declarationKey: 'privacy.core.retention-classification.read',
    evidence: 'privacy.core.evidence.retention-classification',
    legalEntityScope: 'required',
    operationRequirementKey: 'commerce.channel-publication.requirement.retention-classification',
    provider: retentionClassificationOperation.provider,
    // A Privacy Read admits a workload of Privacy's own namespace only (O73).
    workloadKey: retentionCheckWorkload,
  },
  taxCategory: {
    asks: 'tenant',
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-tax-category.read',
    evidence: 'commerce.catalog.evidence.catalog-tax-category',
    legalEntityScope: 'forbidden',
    operationRequirementKey: 'commerce.channel-publication.requirement.catalog-tax-category',
    provider: catalogTaxCategoryOperation.provider,
  },
} as const;

export type OwnerReadDestination = (typeof ownerReadDestinations)[keyof typeof ownerReadDestinations];

const destinations = Object.values(ownerReadDestinations);

/** One rule per called Read: a Read asked under two requirements is still one call. */
export const ownerReadWorkloadCalls = destinations.flatMap((destination) => {
  if (destination === ownerReadDestinations.marketDiscovery) {
    return [];
  }
  const { audience, declarationKey, legalEntityScope, provider } = destination;
  return [
    {
      audience,
      declarationKey,
      entrypointKey: provider.entrypointKey,
      jobKey: revisionBuilderWorkload.jobKey,
      legalEntityScope,
      schemaVersion: provider.schemaVersion,
      workerKey: buildRevisionWorkerKey,
      workloadKey: 'workloadKey' in destination ? destination.workloadKey : ownerReadsWorkload,
    },
  ];
}) satisfies readonly OntosRegisteredWorkloadCallInput[];

export const ownerReadOperationRequirements = destinations.map((call) => ({
  callers: [{ declarationKey: call.declarationKey, kind: 'workload' as const, legalEntityScope: call.asks }],
  condition:
    'condition' in call ? call.condition : 'commerce.channel-publication.condition.context-confirmation-required',
  entrypointKey: buildRevisionWorkerKey,
  evidence: [call.evidence],
  key: call.operationRequirementKey,
  provider: call.provider,
})) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];

/** The storefront client retains its signed seller and application on both Registry calls. */
export const sitemapRequirementKeys = {
  addresses: 'commerce.channel-publication.requirement.sitemap-profile',
  application: 'commerce.channel-publication.requirement.sitemap-application',
} as const;
