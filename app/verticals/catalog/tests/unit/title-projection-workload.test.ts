import { TrustedPrincipalContextSchema, extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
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

const gateWith = (keys: readonly string[]) =>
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
    principalKinds: { readKind: () => Effect.succeed(Option.some('system' as const)) },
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
        const wrongScope = workerScope(
          accessDeclaration.key,
          entrypoint.entrypointKey,
          'commerce.storefront.guest-discovery',
        );
        const otherReadScope = workerScope(accessDeclaration.key, 'commerce.catalog.api.other-read', workloadKey);
        expect((yield* decide(carrier, scope, [workloadKey])).outcome).toBe('ALLOWED');
        expect((yield* decide(carrier, scope, [])).outcome).toBe('DENIED');
        expect((yield* decide(carrier, wrongScope, [workloadKey, 'commerce.storefront.guest-discovery'])).outcome).toBe(
          'DENIED',
        );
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
          workloads: [workloadKey],
        },
      }),
      expect.objectContaining({
        entrypoint: expect.objectContaining({ entrypointKey: 'commerce.catalog.api.product-detail' }),
        schemaVersion: '1',
        workloadCarrier: { declarationKey: 'commerce.catalog.product-detail.read', workloads: [workloadKey] },
      }),
    ]);
  });
});
