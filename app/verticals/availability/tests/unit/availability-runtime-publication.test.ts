import { expect, it } from 'effect-rstest';

import { availabilityManifest } from '../../vertical.manifest.ts';
import { availabilityRegistration } from '../../vertical.registration.ts';
import { currentAvailabilityRead } from '../../src/api/current-availability.read.ts';
import { currentAvailabilitySetRead } from '../../src/api/current-availability-set.read.ts';
import { publicationAvailabilityRead } from '../../src/api/publication-availability.read.ts';

const inventoryProviders = [
  'commerce.inventory.api.inventory-backend-configuration-current',
  'commerce.inventory.api.catalog-to-stock-binding-resolution',
  'commerce.inventory.api.current-relevant-stock-position-set',
  'commerce.inventory.api.stock-sharing-eligibility-resolution',
  'commerce.inventory.api.current-stock-evidence-for-availability',
];
const publicOfferProviders = [
  'commerce.catalog.api.catalog-publication-source',
  'commerce.assortment.api.publication-disclosure',
];
const setReadProviders = [
  'commerce.assortment.api.storefront-purchase-eligibility',
  'commerce.customer-context.api.purchasing-context-resolution',
  'commerce.catalog.api.selection-stock-meaning',
  ...inventoryProviders,
];

it('publishes the protected current availability set read for the storefront edge', () => {
  expect(currentAvailabilitySetRead.descriptor).toMatchObject({
    accessActor: { callers: ['commerce-storefront-api'], subject: 'rights' },
    accessDeclaration: { key: 'commerce.availability.current-availability-set.read', kind: 'read' },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
});

it('publishes the protected availability reads: the storefront edge reads and the publication of one feed', () => {
  expect(availabilityRegistration.moduleId).toBe('commerce.availability');
  expect(Object.keys(availabilityManifest.publicSurface.api)).toEqual([
    'current-availability',
    'current-availability-set',
    'publication-availability',
  ]);
  expect(currentAvailabilityRead.descriptor).toMatchObject({
    accessActor: { callers: ['commerce-storefront-api'], subject: 'rights' },
    accessDeclaration: { key: 'commerce.availability.current-availability.read', kind: 'read' },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
  // the builder as a registered workload, and the edge for the anonymous product page of a public Channel
  expect(publicationAvailabilityRead.descriptor.accessActor).toMatchObject({
    callers: ['channel-publication', 'commerce-storefront-api'],
    subject: 'rights',
    subjectWorkloads: ['commerce.channel-publication.owner-reads', 'commerce.storefront-client'],
  });
  expect(publicationAvailabilityRead.descriptor).toMatchObject({
    accessDeclaration: { key: 'commerce.availability.publication-availability.read', kind: 'read' },
    accessWorkload: { workloads: ['commerce.channel-publication.owner-reads'] },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
});

it('declares every owner read it calls, and no other provider', () => {
  expect(availabilityManifest.requirements?.operations.map(({ provider }) => provider.entrypointKey)).toEqual([
    'commerce.assortment.api.storefront-purchase-eligibility',
    'commerce.customer-context.api.purchasing-context-resolution',
    'commerce.catalog.api.selection-stock-meaning',
    'commerce.storefront-registry.api.current-storefront-application',
    // one pack of the current answer, over the publication Reads
    ...publicOfferProviders,
    ...inventoryProviders,
    'commerce.market-catalog.api.resolve-commerce-market',
    'commerce.storefront-registry.api.current-storefront-application',
    ...publicOfferProviders,
    ...inventoryProviders,
    // the stock set read: Catalog and Inventory for the listed page's Selections
    ...setReadProviders,
  ]);
});
