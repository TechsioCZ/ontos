import { expect, it } from 'effect-rstest';

import { availabilityManifest } from '../../vertical.manifest.ts';
import { availabilityRegistration } from '../../vertical.registration.ts';
import { currentAvailabilityRead } from '../../src/api/current-availability.read.ts';

const readProviders = [
  'commerce.assortment.api.storefront-purchase-eligibility',
  'commerce.customer-context.api.purchasing-context-resolution',
  'commerce.catalog.api.selection-stock-meaning',
  'commerce.inventory.api.inventory-backend-configuration-current',
  'commerce.inventory.api.catalog-to-stock-binding-resolution',
  'commerce.inventory.api.current-relevant-stock-position-set',
  'commerce.inventory.api.stock-sharing-eligibility-resolution',
  'commerce.inventory.api.current-stock-evidence-for-availability',
];

it('publishes the protected current availability read for the storefront edge', () => {
  expect(availabilityRegistration.moduleId).toBe('commerce.availability');
  expect(Object.keys(availabilityManifest.publicSurface.api)).toEqual(['current-availability']);
  expect(currentAvailabilityRead.descriptor).toMatchObject({
    accessActor: { callers: ['commerce-storefront-api'], subject: 'rights' },
    accessDeclaration: { key: 'commerce.availability.current-availability.read', kind: 'read' },
    entrypoint: { authorization: { kind: 'protected' } },
    legalEntityScope: 'required',
  });
});

it('declares every owner read it calls, and no other provider', () => {
  expect(availabilityManifest.requirements?.operations.map(({ provider }) => provider.entrypointKey)).toEqual(
    readProviders,
  );
});
