import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { GuestProductClassificationRequestSchema } from '@app/catalog-selection-contracts/guest-product-classification';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  CounterpartyClassificationFenceRequestSchema,
  CounterpartyClassificationFenceResponseSchema,
} from '@app/catalog-selection-contracts/counterparty-classification-fence';
import type { CounterpartyClassificationFenceRequest } from '@app/catalog-selection-contracts/counterparty-classification-fence';
import {
  counterpartyClassificationFenceRead,
  runCounterpartyClassificationFence,
} from '../../src/api/counterparty-classification-fence.read.ts';
import { guestProductClassificationRead } from '../../src/api/guest-product-classification.read.ts';
import { DiscoveryClassificationUnavailable } from '../../src/persistence/catalog-search-classifications.ts';
import type { GuestProductClassificationBinding } from '../../src/persistence/guest-product-classification.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const request = Schema.decodeUnknownSync(GuestProductClassificationRequestSchema)({
  channel: 'B2C',
  request: {
    effectiveAt: '2026-12-02T18:00:00.000Z',
    operation: 'OBSERVE',
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: '33333333-3333-4333-8333-333333333333',
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
  },
  storefrontAppId: 'test-storefront',
});

const signedClient = {
  authBindingId: '44444444-4444-4444-8444-444444444444',
  authContextRef: 'better-auth-api-key:test-storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  legalEntityId: '55555555-5555-4555-8555-555555555555',
  principalId,
  tenantId,
  trustedStorefrontId: request.storefrontAppId,
};
const scopeFor = (appId?: string, unsigned: ReadonlySet<string> = new Set()) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(
        Object.fromEntries(Object.entries(signedClient).filter(([key]) => !unsigned.has(key))),
      ),
      correlationId: 'company-classification-fence-test',
    },
    'c'.repeat(64),
    undefined,
    appId === undefined
      ? undefined
      : {
          appId,
          buildMarker: 'caller-build',
          principalId: '66666666-6666-4666-8666-666666666666',
        },
  );

const foreignTenantId = '77777777-7777-4777-8777-777777777777';
const expectedBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: '88888888-8888-4888-8888-888888888888',
  inventoryEpoch: '2',
  locale: 'cs',
  schemaVersion: '1',
  sourceEpoch: '5',
  tenantId,
});

type Services = GuestProductClassificationBinding;
const untouched: Services = {
  fence: () => Effect.die('must not observe the fence outside the sealed scope'),
  product: { read: () => Effect.die('must not read classification outside the sealed scope') },
};

const companyFence = Schema.decodeUnknownSync(CounterpartyClassificationFenceRequestSchema)({
  channel: 'B2B',
  expectedBasis,
  productIds: ['33333333-3333-4333-8333-333333333333'],
  storefrontAppId: request.storefrontAppId,
});

/** The registered run over a transaction stand-in; a refused request must never open it. */
const run = (
  input: CounterpartyClassificationFenceRequest,
  scope: ReturnType<typeof scopeFor>,
  services: Services,
  refused = false,
) =>
  runCounterpartyClassificationFence(input, {
    scope,
    transaction: (body) =>
      refused
        ? Effect.die('a refused request must not open the owner transaction')
        : body(services, { operationAt: DateTime.makeUnsafe('2026-12-02T18:00:00.000Z'), sequence: 1 }),
  }).pipe(Effect.map(({ result }) => result));

describe('Company classification fence', () => {
  it.effect('answers the same Catalog fence and verdict as the Guest fence, on the exact presented basis', () =>
    Effect.gen(function* observeFence() {
      const scope = scopeFor('assortment');
      const asked: unknown[] = [];
      const observing = (searchBasis: 'CURRENT' | 'STALE'): Services => ({
        ...untouched,
        fence: (expected, productIds) =>
          Effect.sync(() => asked.push([expected, productIds])).pipe(
            Effect.as(
              searchBasis === 'CURRENT'
                ? { classificationBasis: 'assignments:43;hierarchy:17', searchBasis }
                : {
                    catchUp: {
                      oldestImpactAt: DateTime.makeUnsafe('2026-12-02T17:00:00.000Z'),
                      productIds: companyFence.productIds ?? [],
                    },
                    classificationBasis: 'assignments:43;hierarchy:17',
                    searchBasis,
                  },
            ),
          ),
      });
      const current = yield* run(companyFence, scope, observing('CURRENT'));
      expect(current).toEqual({
        classificationBasis: 'assignments:43;hierarchy:17',
        operation: 'OBSERVE_FENCE',
        searchBasis: 'CURRENT',
        status: 'OBSERVED',
      });
      expect(Schema.is(CounterpartyClassificationFenceResponseSchema)(current)).toBe(true);
      expect(yield* run(companyFence, scope, observing('STALE'))).toMatchObject({
        catchUp: { productIds: companyFence.productIds },
        searchBasis: 'STALE',
      });
      expect(asked).toEqual([
        [expectedBasis, companyFence.productIds],
        [expectedBasis, companyFence.productIds],
      ]);
      const absent: Services = {
        ...untouched,
        fence: () => Effect.fail(new DiscoveryClassificationUnavailable({ reason: 'MISSING_FENCE' })),
      };
      expect(yield* run(companyFence, scope, absent)).toEqual({ operation: 'OBSERVE_FENCE', status: 'UNAVAILABLE' });
    }),
  );

  it.effect(
    'refuses anyone but Assortment relaying the signed B2B storefront, and foreign bases, before any statement',
    () =>
      Effect.gen(function* refuses() {
        const foreignBasis = { ...companyFence, expectedBasis: { ...expectedBasis, tenantId: foreignTenantId } };
        const refused: readonly (readonly [CounterpartyClassificationFenceRequest, ReturnType<typeof scopeFor>])[] = [
          [companyFence, scopeFor()],
          [companyFence, scopeFor('commerce-search')],
          [{ ...companyFence, storefrontAppId: 'another-storefront' }, scopeFor('assortment')],
          [foreignBasis, scopeFor('assortment')],
          [companyFence, scopeFor('assortment', new Set(['legalEntityId', 'trustedStorefrontId']))],
          [companyFence, scopeFor('assortment', new Set(['trustedStorefrontId']))],
        ];
        for (const [input, scope] of refused) {
          const failure = yield* Effect.flip(run(input, scope, untouched, true));
          expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
        }
      }),
  );

  it('is a read of its own on B2B only: neither entitlement reaches the other read', () => {
    const decodeCompany = Schema.decodeUnknownOption(CounterpartyClassificationFenceRequestSchema);
    const encoded = Schema.encodeSync(CounterpartyClassificationFenceRequestSchema)(companyFence);
    expect(Option.isSome(decodeCompany(encoded))).toBe(true);
    expect(Option.isSome(decodeCompany({ ...encoded, channel: 'B2C' }))).toBe(false);
    // Only the fence: a company caller can never ask the per-Product classification branch here.
    expect(Option.isSome(decodeCompany({ ...encoded, request: request.request }))).toBe(false);
    const company = counterpartyClassificationFenceRead.descriptor;
    const guest = guestProductClassificationRead.descriptor;
    expect(company.accessDeclaration?.key).toBe('commerce.catalog.counterparty-classification-fence.read');
    expect(company.accessDeclaration?.key).not.toBe(guest.accessDeclaration?.key);
    expect(company.entrypoint.entrypointKey).not.toBe(guest.entrypoint.entrypointKey);
    expect(company.accessActor).toMatchObject({
      callers: ['assortment'],
      subjectWorkloads: ['commerce.storefront-client'],
    });
  });
});
