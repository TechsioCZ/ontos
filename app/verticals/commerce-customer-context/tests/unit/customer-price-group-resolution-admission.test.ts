import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CustomerPriceGroupResolutionRequestSchema } from '../../shared/apis/customer-price-group-resolution.ts';
import { customerPriceGroupResolutionOwnerFacts } from '../../src/api/customer-price-group-read-permission.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const profileId = '20000000-0000-4000-8000-000000000002';
const request = Schema.decodeUnknownSync(CustomerPriceGroupResolutionRequestSchema)({
  authorizationSubject: { kind: 'RETAIL' },
  effectiveAt: '2026-12-23T08:00:00.000Z',
  profile: {
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
});

/**
 * Pricing resolves the Price Group of the holder of a purchase-purpose context in the first hop of the Commerce
 * Storefront API (E29 D2): the subject of that call is the managed storefront client, which holds no Binding of the
 * holder. The holder is the one Pricing verified in the context; no owner fact of a person can be stated for it.
 */
it('names no person fact for the managed storefront client, which Pricing relays for the verified holder', () => {
  expect(
    customerPriceGroupResolutionOwnerFacts(request, {
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
    }),
  ).toStrictEqual({});
});

it('still states the Retail profile fact for any other subject, so a customer needs the Retail capability', () => {
  expect(
    customerPriceGroupResolutionOwnerFacts(request, {
      authenticationNamespaceId: 'commerce-portal',
      authMethod: 'session',
    }),
  ).toStrictEqual({ retailPermission: 'retail.profile.read', retailProfileId: profileId });
});
