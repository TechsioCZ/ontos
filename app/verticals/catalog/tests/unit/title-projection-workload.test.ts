import { TrustedPrincipalContextSchema, extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { catalogProductInventoryRead } from '../../src/api/catalog-product-inventory.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import { catalogRegistration } from '../../vertical.registration.ts';

const principalId = '11111111-1111-4111-8111-111111111111';
const tenantId = '22222222-2222-4222-8222-222222222222';
const jobKey = 'commerce.search.rebuild-product-title-projection-worker';
const workloadKey = 'commerce.search.product-title-projection';
const guestWorkloadKey = 'commerce.storefront.guest-discovery';
const carriers = [catalogProductInventoryRead.descriptor, productDetailRead.descriptor];

const workerScope = (declarationKey: string, entrypointKey: string, key: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authContextRef: 'job:commerce.search.rebuild-product-title-projection-worker:run:1',
        authMethod: 'system',
        principalId,
        tenantId,
      }),
      correlationId: 'title-projection-worker-test',
    },
    'c'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: '33333333-3333-4333-8333-333333333333',
      bindingIncarnation: '44444444-4444-4444-8444-444444444444',
      declarationKey,
      entrypointKey,
      jobKey,
      legalEntityScope: 'forbidden',
      originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
      originalWorkloadKey: key,
      runReference: '55555555-5555-4555-8555-555555555555',
      schemaVersion: '1',
      sourceAppId: 'commerce-search',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: jobKey,
      workerModuleKey: 'commerce.search',
      workloadKey: key,
    }),
  );

const gateWith = (keys: readonly string[], kind: 'service' | 'system' = 'system') =>
  makeAccessDecisionService({
    authorityFor: () => ({
      readCells: () => Effect.die('worker must not read human grants'),
      readConnection: () => Effect.succeedNone,
      readScope: () => Effect.succeedNone,
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('worker must not check human grants') },
    decisionLog: { record: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed([]) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(kind)) },
    workloadBindings: {
      readActiveWorkloadKeys: (query) =>
        Effect.succeed(new Set(query.principalId === principalId && query.tenantId === tenantId ? keys : [])),
    },
  });

const decide = (carrier: (typeof carriers)[number], scope: ReturnType<typeof workerScope>, keys: readonly string[]) =>
  gateWith(keys).decide({
    carrier,
    legalEntityScope: carrier.legalEntityScope,
    now: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-02T18:00:00Z')),
    scope,
  });

describe('registered Catalog reads for Commerce Search title projection', () => {
  it.effect('admits only a current binding on the exact signed read and not the Guest workload', () =>
    Effect.gen(function* exactWorkerAdmission() {
      for (const carrier of carriers) {
        const { accessDeclaration, entrypoint } = carrier;
        if (accessDeclaration === undefined) {
          yield* Effect.die('Expected a Catalog access declaration');
          return;
        }
        const scope = workerScope(accessDeclaration.key, entrypoint.entrypointKey, workloadKey);
        const wrongScope = workerScope(accessDeclaration.key, entrypoint.entrypointKey, guestWorkloadKey);
        const otherReadScope = workerScope(accessDeclaration.key, 'commerce.catalog.api.other-read', workloadKey);
        expect((yield* decide(carrier, scope, [workloadKey])).outcome).toBe('ALLOWED');
        expect((yield* decide(carrier, scope, [])).outcome).toBe('DENIED');
        expect((yield* decide(carrier, wrongScope, [workloadKey, guestWorkloadKey])).outcome).toBe('DENIED');
        expect((yield* decide(carrier, otherReadScope, [workloadKey])).outcome).toBe('DENIED');
      }
    }),
  );

  it('publishes the workload carrier for the worker’s two declared calls', () => {
    const { operationContracts } = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
    expect(
      operationContracts.filter(
        ({ workloadCarrier }) => workloadCarrier?.workloads.some((key) => key === workloadKey) === true,
      ),
    ).toEqual([
      expect.objectContaining({
        entrypoint: expect.objectContaining({ entrypointKey: 'commerce.catalog.api.catalog-product-inventory' }),
        schemaVersion: '1',
        workloadCarrier: {
          declarationKey: 'commerce.catalog.catalog-product-inventory.read',
          workloads: [workloadKey, guestWorkloadKey],
        },
      }),
      expect.objectContaining({
        entrypoint: expect.objectContaining({ entrypointKey: 'commerce.catalog.api.product-detail' }),
        schemaVersion: '1',
        workloadCarrier: {
          declarationKey: 'commerce.catalog.product-detail.read',
          workloads: [workloadKey, guestWorkloadKey],
        },
      }),
    ]);
  });

  it.effect('admits the bound OAuth subject only through the signed Commerce Search caller', () =>
    Effect.gen(function* guestCurrentTitleAdmission() {
      const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authBindingId: '88888888-8888-4888-8888-888888888888',
        authContextRef: 'better-auth-oauth-access-token:guest-title-test',
        authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'oauth_client',
        principalId,
        tenantId,
      });
      for (const carrier of carriers) {
        for (const [appId, bindings, expected] of [
          ['commerce-search', [guestWorkloadKey], 'ALLOWED'],
          ['commerce-search', [], 'DENIED'],
          ['commerce-search', [workloadKey], 'DENIED'],
          ['assortment', [guestWorkloadKey], 'DENIED'],
          [undefined, [guestWorkloadKey], 'DENIED'],
        ] as const) {
          const scope = trustVerifiedGatewayPrincipalContext(
            { ...principal, correlationId: 'guest-title-admission-test' },
            'c'.repeat(64),
            undefined,
            appId === undefined
              ? undefined
              : { appId, buildMarker: 'caller-build', principalId: '99999999-9999-4999-8999-999999999999' },
          );
          const decision = yield* gateWith(bindings, 'service').decide({
            carrier,
            legalEntityScope: carrier.legalEntityScope,
            now: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-02T18:00:00Z')),
            scope,
          });
          expect(decision.outcome).toBe(expected);
        }
      }
    }),
  );
});
