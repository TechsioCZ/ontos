import { NodeCrypto } from '@effect/platform-node';
import {
  CatalogRetailSearchPricingRequestSchema,
  CatalogRetailSearchPricingResponseSchema,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { runCatalogRetailSearchPricing as run } from '../../src/api/catalog-retail-search-pricing.read.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (n: number) => `11111111-1111-4111-8111-00000000000${n}`;
const tenantId = id(1);
const operationAt = DateTime.makeUnsafe(0);
const wire = makeCatalogSearchPricingWire({
  amount: '2',
  assessedAt: operationAt,
  tenantId,
  validUntil: DateTime.makeUnsafe(60_000),
});
const request = Schema.decodeUnknownSync(CatalogRetailSearchPricingRequestSchema)(wire.request);
const verified = Schema.decodeUnknownSync(CatalogRetailSearchPricingResponseSchema)({
  kind: 'verified',
  pricing: wire.response,
  selections: { basis: wire.expectedBasis, kind: 'verified', products: [wire.group] },
});
const principal: OperationalScope = {
  authBindingId: id(2),
  authContextRef: 'better-auth-api-key:storefront',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'retail-search-pricing',
  legalEntityId: id(3),
  principalId: id(4),
  tenantId,
  trustedStorefrontId: 'search-storefront',
};
const relay = (scope: OperationalScope = principal, appId = 'commerce-search') =>
  trustVerifiedGatewayPrincipalContext({ ...scope }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'caller-build',
    principalId: id(5),
  });
const workerKey = 'commerce.search.run-search-projection-work';
const workloadKey = 'commerce.search.discovery-projection';
const worker = trustVerifiedGatewayPrincipalContext(
  {
    authContextRef: `job:${workerKey}:run:${id(8)}`,
    authMethod: 'system',
    correlationId: 'retail-search-pricing',
    legalEntityId: id(3),
    principalId: id(4),
    tenantId,
  },
  'c'.repeat(64),
  undefined,
  undefined,
  Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: id(7),
    bindingIncarnation: id(3),
    declarationKey: 'commerce.catalog.catalog-search-pricing.read',
    entrypointKey: 'commerce.catalog.api.catalog-search-pricing',
    jobKey: workerKey,
    legalEntityId: id(3),
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: id(2),
    originalPrincipalId: id(4),
    originalWorkloadBindingIncarnation: id(9),
    originalWorkloadKey: workloadKey,
    runReference: id(8),
    schemaVersion: '1',
    sourceAppId: 'commerce-search',
    sourceBuildMarker: 'test-build',
    sourceMode: 'worker',
    workerKey,
    workloadKey,
  }),
);
const facts = { operationAt, sequence: 1 };

const rollbackScenario = Effect.gen(function* rollback() {
  let aborted = false;
  const result = yield* run(request, {
    scope: relay(),
    transaction: (body) =>
      body({ storefrontClientAdmitted: true, verify: () => Effect.succeed({ kind: 'unavailable' }) }, facts).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            aborted = true;
          }),
        ),
      ),
  });
  expect(aborted).toBe(true);
  expect(result).toMatchObject({ evidence: { resultCount: 0 }, result: { kind: 'unavailable' } });
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('returns the exact retail answer only for an admitted Search relay', () =>
    Effect.gen(function* admit() {
      const result = yield* run(request, {
        scope: relay(),
        transaction: (body) =>
          body(
            {
              storefrontClientAdmitted: true,
              verify: (input) => {
                expect(input).toEqual(request);
                return Effect.succeed(verified);
              },
            },
            facts,
          ),
      });
      expect(result.result).toEqual(verified);
      expect(result.evidence.resultCount).toBe(wire.response.handoffs.length);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('denies direct, worker, user, foreign and incomplete scopes before opening a transaction', () =>
    Effect.gen(function* rejectCaller() {
      const { legalEntityId: _seller, ...withoutSeller } = principal;
      const { trustedStorefrontId: _storefront, ...withoutStorefront } = principal;
      for (const scope of [
        principal,
        relay(principal, 'assortment'),
        worker,
        relay({ ...principal, authMethod: 'session' }),
        relay({ ...principal, tenantId: id(6) }),
        relay(withoutSeller),
        relay(withoutStorefront),
      ]) {
        expect(
          yield* Effect.flip(run(request, { scope, transaction: () => Effect.die('unexpected transaction') })),
        ).toBeInstanceOf(ReadPermissionDenied);
      }
    }),
  );

  suite.effect('does not infer workload admission from the API key', () =>
    Effect.gen(function* rejectUnenrolled() {
      const denied = yield* Effect.flip(
        run(request, {
          scope: relay(),
          transaction: (body) =>
            body({ storefrontClientAdmitted: false, verify: () => Effect.die('unexpected owner read') }, facts),
        }),
      );
      expect(denied).toBeInstanceOf(ReadPermissionDenied);
    }),
  );

  suite.effect('rolls back unavailable owner reads before returning an empty answer', () => rollbackScenario);

  suite.effect('answers a roster too large for one priced batch as too many, not as an outage', () =>
    Effect.gen(function* tooMany() {
      const result = yield* run(request, {
        scope: relay(),
        transaction: (body) =>
          body({ storefrontClientAdmitted: true, verify: () => Effect.succeed({ kind: 'too_many' }) }, facts),
      });
      expect(result).toMatchObject({ evidence: { resultCount: 0 }, result: { kind: 'too_many' } });
    }),
  );
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('withholds verified handoffs expiring while the owner transaction commits', () =>
    Effect.gen(function* afterCommit() {
      const result = yield* run(request, {
        scope: relay(),
        transaction: (body) =>
          body({ storefrontClientAdmitted: true, verify: () => Effect.succeed(verified) }, facts).pipe(
            Effect.tap(() => TestClock.setTime(60_000)),
          ),
      });
      expect(result).toMatchObject({ evidence: { resultCount: 0 }, result: { kind: 'unavailable' } });
    }).pipe(withStandInDatabaseClock),
  );
});

const expiredBasisScenario = Effect.gen(function* expiredBasis() {
  const basis = { ...wire.expectedBasis, nextBoundary: '1970-01-01T00:00:00.001000Z' };
  const selections = { basis, kind: 'verified', products: [{ ...wire.group, selections: [] }] };
  const empty = yield* Schema.decodeUnknownEffect(CatalogRetailSearchPricingResponseSchema)({
    kind: 'verified',
    pricing: { ...selections, handoffs: [] },
    selections,
  });
  const bounded = yield* Schema.decodeUnknownEffect(CatalogRetailSearchPricingRequestSchema)({
    ...wire.request,
    expectedBasis: basis,
  });
  let committed = false;
  const result = yield* run(bounded, {
    scope: relay(),
    transaction: (body) =>
      body({ storefrontClientAdmitted: true, verify: () => Effect.succeed(empty) }, facts).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            committed = true;
          }),
        ),
        Effect.tap(() => TestClock.setTime(1)),
      ),
  });
  expect(committed).toBe(true);
  expect(result).toMatchObject({ evidence: { resultCount: 0 }, result: { kind: 'unavailable' } });
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('withholds an empty roster if its Catalog basis expires during commit', () =>
    expiredBasisScenario.pipe(withStandInDatabaseClock),
  );
});
