import type { OpenSelectionPopulationV2Response } from '@app/commerce-cart-contracts/open-selection-population-v2';
import { ReadHandlerUnavailable, ReadPermissionDenied, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';
import { createHash } from 'node:crypto';

import { OpenSelectionImpactBasisResponseSchema } from '../../shared/apis/open-selection-impact-basis.ts';
import {
  admitImpactBasisCaller,
  impactBasisTokenOf,
  openSelectionImpactBasisRead,
} from '../../src/api/open-selection-impact-basis.read.ts';

const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const otherTenantId = id(2);
const sellingLegalEntityId = id(3);
const sha256Hex = (material: string) => createHash('sha256').update(material).digest('hex');
const request = { tenantId } as const;
const staff = { principalId: id(4), tenantId } as const;
/** The digest a token ends with: of the digests of its pages, in order. */
const digestOfPages = (...materials: readonly string[]) =>
  sha256Hex(materials.map((material) => sha256Hex(material)).join(','));
/** The fields of a population page its token is taken over; the entries it holds never reach the staff answer. */
const page = (material: string, generation: string, next: Option.Option<{ cartId: string; position: number }>) =>
  ({ generation, next, pageDigest: sha256Hex(material) }) satisfies Partial<OpenSelectionPopulationV2Response>;
/** Two-page populations whose generation moves with every read until the given one. */
const changesFor = (reads: number) => {
  let read = 0;
  return () => {
    read += 1;
    const generation = String(Math.min(read, reads));
    return Effect.succeed(
      page('same', generation, read % 2 === 1 ? Option.some({ cartId: id(5), position: 0 }) : Option.none()),
    );
  };
};
const refused = (scope: { readonly tenantId: string; readonly trustedStorefrontId?: string }, asked = request) =>
  Effect.gen(function* refusal() {
    const failure = yield* Effect.flip(admitImpactBasisCaller(asked, scope));
    expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
  });

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('states the token Catalog compares for no open selection, and nothing of any Cart', () =>
    Effect.gen(function* empty() {
      yield* admitImpactBasisCaller(request, staff);
      const revisionToken = yield* impactBasisTokenOf(() => Effect.succeed(page('[]', '7', Option.none())), tenantId);
      // Catalog (`cartPopulationEvidenceOfPages`) binds the generation and the digest of the joined page digests.
      expect(revisionToken).toBe(`cart:v2:${tenantId}:7:${digestOfPages('[]')}`);
      const basis = { revisionToken, tenantId };
      expect(
        yield* Schema.decodeUnknownEffect(OpenSelectionImpactBasisResponseSchema, { onExcessProperty: 'error' })(basis),
      ).toEqual(basis);
    }),
  );

  suite.effect('binds every page of the population, at the page size Catalog reads', () =>
    Effect.gen(function* pages() {
      const cursor = { cartId: id(5), position: 3 };
      const asked: unknown[] = [];
      const revisionToken = yield* impactBasisTokenOf((input) => {
        asked.push(input);
        return Effect.succeed(
          Option.isNone(input.after) ? page('first', '7', Option.some(cursor)) : page('second', '7', Option.none()),
        );
      }, tenantId);
      expect(revisionToken).toBe(`cart:v2:${tenantId}:7:${digestOfPages('first', 'second')}`);
      expect(asked).toEqual([
        { after: Option.none(), pageSize: Option.none(), tenantId },
        { after: Option.some(cursor), pageSize: Option.none(), tenantId },
      ]);
    }),
  );

  suite.effect('reads again when a Cart changes between two pages, and is unavailable when Carts keep changing', () =>
    Effect.gen(function* changing() {
      const settled = yield* impactBasisTokenOf(changesFor(3), tenantId);
      expect(settled).toBe(`cart:v2:${tenantId}:3:${digestOfPages('same', 'same')}`);
      const failure = yield* Effect.flip(impactBasisTokenOf(changesFor(1000), tenantId));
      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    }),
  );
});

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
