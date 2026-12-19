import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

const channelPublicationOwnerReads = 'commerce.channel-publication.owner-reads';

/**
 * The owner reads of a publication availability answer asked while Channel Publication builds a feed: each relays the
 * builder's own registered workload. No worker runs in Availability, so the job stays the builder's.
 */
const relayed = (
  audience: string,
  entrypointKey: string,
  declarationKey: string,
  legalEntityScope: OntosRegisteredWorkloadCallInput['legalEntityScope'],
): OntosRegisteredWorkloadCallInput => ({
  audience,
  declarationKey,
  entrypointKey,
  jobKey: 'commerce.channel-publication.revision-builder',
  legalEntityScope,
  schemaVersion: '1',
  sourceWorkloadKey: channelPublicationOwnerReads,
  workloadKey: channelPublicationOwnerReads,
});

export const availabilityRegisteredWorkloadCalls = [
  relayed(
    'commerce-market-catalog',
    'commerce.market-catalog.api.resolve-commerce-market',
    'commerce.market-catalog.market.resolve',
    'optional',
  ),
  relayed(
    'catalog',
    'commerce.catalog.api.catalog-publication-source',
    'commerce.catalog.catalog-publication-source.read',
    'forbidden',
  ),
  relayed(
    'assortment',
    'commerce.assortment.api.publication-disclosure',
    'commerce.assortment.publication-disclosure.read',
    'forbidden',
  ),
  relayed(
    'inventory',
    'commerce.inventory.api.inventory-backend-configuration-current',
    'commerce.inventory.backend-configuration.read',
    'forbidden',
  ),
  relayed(
    'inventory',
    'commerce.inventory.api.catalog-to-stock-binding-resolution',
    'commerce.inventory.catalog-to-stock-binding.resolve',
    'forbidden',
  ),
  relayed(
    'inventory',
    'commerce.inventory.api.current-relevant-stock-position-set',
    'commerce.inventory.stock-position.list-relevant',
    'required',
  ),
  relayed(
    'inventory',
    'commerce.inventory.api.stock-sharing-eligibility-resolution',
    'commerce.inventory.stock-sharing-eligibility.resolve',
    'required',
  ),
  relayed(
    'inventory',
    'commerce.inventory.api.current-stock-evidence-for-availability',
    'commerce.inventory.stock-position.read-availability-evidence',
    'required',
  ),
] as const;
