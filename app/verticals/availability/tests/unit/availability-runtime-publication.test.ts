import { expect, it } from 'effect-rstest';

import { availabilityManifest } from '../../vertical.manifest.ts';
import { availabilityRegistration } from '../../vertical.registration.ts';
import { currentAvailabilityRead } from '../../src/api/current-availability.read.ts';
import { currentAvailabilitySetRead } from '../../src/api/current-availability-set.read.ts';
import { publicationAvailabilityRead } from '../../src/api/publication-availability.read.ts';
import {
  verifyCartAvailabilityEvidenceCalls,
  verifyCartAvailabilityEvidenceRead,
} from '../../src/api/verify-cart-availability-evidence.read.ts';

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

it('publishes the protected current availability set read for the storefront edge and Merchandise', () => {
  expect(currentAvailabilitySetRead.descriptor).toMatchObject({
    accessActor: { callers: ['commerce-storefront-api', 'merchandise'], subject: 'rights' },
    accessDeclaration: { key: 'commerce.availability.current-availability-set.read', kind: 'read' },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
});

it('publishes the protected availability reads: the storefront edge, one feed and the verification for the Cart', () => {
  expect(availabilityRegistration.moduleId).toBe('commerce.availability');
  expect(Object.keys(availabilityManifest.publicSurface.api)).toEqual([
    'admit-purchase-candidate',
    'current-availability',
    'current-availability-set',
    'publication-availability',
    'verify-cart-availability-evidence',
  ]);
  // the Cart verifies for the storefront workload and relays no customer
  expect(verifyCartAvailabilityEvidenceRead.descriptor).toMatchObject({
    accessActor: {
      callers: ['commerce-cart'],
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
    accessDeclaration: { key: 'commerce.availability.verify-cart-availability-evidence.read', kind: 'read' },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
  expect(currentAvailabilityRead.descriptor).toMatchObject({
    accessActor: { callers: ['commerce-storefront-api'], subject: 'identity' },
    accessDeclaration: { key: 'commerce.availability.current-availability.read', kind: 'read' },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
  // the builder as a registered workload, the edge for the anonymous product page of a public Channel, and Merchandise
  // for its staff alone
  expect(publicationAvailabilityRead.descriptor.accessActor).toMatchObject({
    callers: ['channel-publication', 'commerce-storefront-api', 'merchandise'],
    subject: 'rights',
    subjectWorkloadCallers: ['channel-publication', 'commerce-storefront-api'],
    subjectWorkloads: ['commerce.channel-publication.owner-reads', 'commerce.storefront-client'],
  });
  expect(publicationAvailabilityRead.descriptor).toMatchObject({
    accessDeclaration: { key: 'commerce.availability.publication-availability.read', kind: 'read' },
    accessWorkload: { workloads: ['commerce.channel-publication.owner-reads'] },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
});

it('verifies Cart evidence without asking Customer Context or Assortment', () => {
  expect(Object.keys(verifyCartAvailabilityEvidenceCalls).toSorted()).toEqual([
    'backendConfiguration',
    'binding',
    'positionSet',
    'selectionMeaning',
    'sharing',
    'stockEvidence',
  ]);
});

it('declares every owner read it calls, and no other provider', () => {
  expect(availabilityManifest.requirements?.operations.map(({ provider }) => provider.entrypointKey)).toEqual([
    'commerce.assortment.api.storefront-purchase-eligibility',
    // the PURCHASE evidence of a Cart preparation, verified as Availability acting for the storefront client
    'commerce.assortment.api.verify-purchase-evidence',
    // Customer Context verifies the purchase-purpose context, whose holder is the purchasing subject
    'commerce.customer-context.api.verify-purchase-purpose-context',
    // the purchasing context of the holder it verified, stated by the owner of the holder's facts
    'commerce.customer-context.api.purchase-purpose-purchasing-context',
    'commerce.customer-context.api.purchasing-context-resolution',
    'commerce.catalog.api.selection-stock-meaning',
    'commerce.storefront-registry.api.current-storefront-application',
    // one pack of the current answer, over the publication Reads
    ...publicOfferProviders,
    ...inventoryProviders,
    // the verification of issued Cart evidence asks only the stock and Catalog it rests on: the Cart verifies the
    // purchase-purpose context and the Assortment evidence with their owners itself
    'commerce.catalog.api.selection-stock-meaning',
    ...inventoryProviders,
    'commerce.market-catalog.api.resolve-commerce-market',
    'commerce.storefront-registry.api.current-storefront-application',
    ...publicOfferProviders,
    ...inventoryProviders,
    // the stock set read: Catalog and Inventory for the listed page's Selections
    ...setReadProviders,
  ]);
});
