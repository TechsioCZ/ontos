import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { RetailCustomerProfileRefSchema } from '@app/commerce-customer-context-contracts/resources/retail-customer-profile';
import { RetailPortalProfileBindingRefSchema } from '@app/commerce-customer-context-contracts/resources/retail-portal-profile-binding';

const tenantId = '11111111-1111-4111-8111-111111111111';
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'retail-profile-1',
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
};
const bindingRef = {
  ...profileRef,
  resourceId: 'retail-binding-1',
  resourceType: 'commerce.customer-context.retail-portal-profile-binding',
};

it('round-trips the exact owner profile and portal binding identities', () => {
  const profile = Schema.decodeUnknownSync(RetailCustomerProfileRefSchema)(profileRef);
  const binding = Schema.decodeUnknownSync(RetailPortalProfileBindingRefSchema)(bindingRef);
  expect(profile).toEqual(profileRef);
  expect(binding).toEqual(bindingRef);
  expect(Schema.encodeSync(RetailCustomerProfileRefSchema)(profile)).toEqual(profileRef);
  expect(Schema.encodeSync(RetailPortalProfileBindingRefSchema)(binding)).toEqual(bindingRef);
});

it.each([' ', 'x'.repeat(300)])('preserves the existing bounded-text ID contract %j', (resourceId) => {
  expect(Schema.decodeUnknownSync(RetailCustomerProfileRefSchema)({ ...profileRef, resourceId }).resourceId).toBe(
    resourceId,
  );
  expect(Schema.decodeUnknownSync(RetailPortalProfileBindingRefSchema)({ ...bindingRef, resourceId }).resourceId).toBe(
    resourceId,
  );
});

it.each(['', 'x'.repeat(301)])('rejects IDs outside the owner bounds %j', (resourceId) => {
  expect(() => Schema.decodeUnknownSync(RetailCustomerProfileRefSchema)({ ...profileRef, resourceId })).toThrow();
  expect(() => Schema.decodeUnknownSync(RetailPortalProfileBindingRefSchema)({ ...bindingRef, resourceId })).toThrow();
});

it('rejects a substituted owner, resource type or invalid tenant', () => {
  expect(() =>
    Schema.decodeUnknownSync(RetailCustomerProfileRefSchema)({ ...profileRef, moduleId: 'commerce.search' }),
  ).toThrow();
  expect(() => Schema.decodeUnknownSync(RetailCustomerProfileRefSchema)(bindingRef)).toThrow();
  expect(() => Schema.decodeUnknownSync(RetailPortalProfileBindingRefSchema)(profileRef)).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(RetailPortalProfileBindingRefSchema)({ ...bindingRef, tenantId: 'not-a-uuid' }),
  ).toThrow();
});
