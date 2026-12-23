import { ReadPermissionDenied, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { OpenSelectionImpactBasisResponseSchema } from '../../shared/apis/open-selection-impact-basis.ts';
import {
  admitImpactBasisCaller,
  impactBasisOf,
  openSelectionImpactBasisRead,
} from '../../src/api/open-selection-impact-basis.read.ts';

const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const otherTenantId = id(2);
const sellingLegalEntityId = id(3);
const digest = 'd'.repeat(64);
const revisionToken = `cart:v1:${tenantId}:7:${digest}`;
const request = { tenantId } as const;
const staff = { principalId: id(4), tenantId } as const;
const cartRef = { moduleId: 'commerce.cart', resourceId: id(5), resourceType: 'commerce.cart.cart', tenantId };
/** A population holding one open selection of a buyer; none of it may reach the staff answer. */
const population = {
  complete: true,
  digest,
  entries: [{ cartRef, legalEntityId: sellingLegalEntityId, preparationPrincipalId: id(6), selectionId: id(7) }],
  generation: '7',
  revisionToken,
  selectionCount: 1,
  tenantId,
};
const refused = (scope: { readonly tenantId: string; readonly trustedStorefrontId?: string }, asked = request) =>
  Effect.gen(function* refusal() {
    const failure = yield* Effect.flip(admitImpactBasisCaller(asked, scope));
    expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
  });

it.effect('answers a Catalog administrator of the Tenant its revision token and nothing of any Cart', () =>
  Effect.gen(function* allowed() {
    yield* admitImpactBasisCaller(request, staff);
    const basis = impactBasisOf(population);
    expect(basis).toEqual({ revisionToken, tenantId });
    expect(
      Schema.decodeUnknownSync(OpenSelectionImpactBasisResponseSchema, { onExcessProperty: 'error' })(basis),
    ).toEqual(basis);
    const answered = JSON.stringify(basis);
    for (const hidden of [cartRef.resourceId, sellingLegalEntityId, id(6), id(7), 'selectionCount', 'entries']) {
      expect(answered.includes(hidden)).toBe(false);
    }
  }),
);

it.effect("refuses another Tenant's staff this Tenant's basis, and this Tenant's staff the other's", () =>
  Effect.gen(function* otherTenant() {
    yield* refused({ tenantId: otherTenantId });
    yield* refused(staff, { tenantId: otherTenantId });
  }),
);

it.effect('refuses a storefront customer as Core hands it over, without the Legal Entity it was relayed in', () =>
  Effect.gen(function* storefront() {
    const relayed = trustVerifiedGatewayPrincipalContext(
      {
        authBindingId: id(8),
        authContextRef: 'unit:shop-cz',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        correlationId: id(9),
        legalEntityId: sellingLegalEntityId,
        principalId: id(10),
        tenantId,
        trustedStorefrontId: 'shop-cz',
        trustedStorefrontResourceId: id(11),
      },
      'a'.repeat(64),
      undefined,
      { appId: 'commerce-storefront-api', buildMarker: 'cart-basis-test', principalId: id(12) },
    );
    // Core runs this Tenant-scoped read in the Tenant context: the scope the handler gets has no Legal Entity.
    const scope = Struct.omit(relayed, ['legalEntityId']);
    expect('legalEntityId' in scope).toBe(false);
    yield* refused(scope);
  }),
);

it('is a protected Tenant-wide staff read that no service relays', () => {
  const { descriptor } = openSelectionImpactBasisRead;
  expect(descriptor.accessActor).toBeUndefined();
  expect(descriptor.legalEntityScope).toBe('forbidden');
  expect(descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
  expect(descriptor.accessDeclaration?.key).toBe('commerce.cart.open-selection-impact-basis.read');
});
