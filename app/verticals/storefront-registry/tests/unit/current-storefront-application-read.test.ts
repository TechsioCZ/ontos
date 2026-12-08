import type { OperationalScope } from '@app/core-runtime';
import type { RegisteredGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  RegisteredGatewayRecoverySchema,
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { PersistenceFailure, ReadPermissionDenied, ScopedRoutineInvocationError } from '@app/core-runtime';
import {
  CurrentStorefrontApplicationRequestSchema,
  CurrentStorefrontApplicationResponseSchema,
} from '@app/storefront-registry-contracts';
import {
  CurrentStorefrontApplicationApi,
  currentStorefrontApplicationOperation,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import {
  currentStorefrontApplicationRead,
  handleCurrentStorefrontApplication,
} from '../../src/api/current-storefront-application.read.ts';
import { currentStorefrontApplicationPersistence } from '../../src/persistence/current-storefront-application-persistence.ts';
import type {
  CurrentStorefrontApplicationPersistence,
  CurrentStorefrontApplicationSnapshot,
} from '../../src/persistence/current-storefront-application-persistence.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const request = Schema.decodeSync(CurrentStorefrontApplicationRequestSchema)({
  effectiveAt: '2026-09-22T10:00:00.000Z',
  requestedChannel: 'B2C',
  storefrontAppId: 'shop-cz',
  tenantId,
});
const scope: OperationalScope = {
  authMethod: 'system',
  correlationId: 'storefront-registry-read',
  principalId: '22222222-2222-4222-8222-222222222222',
  tenantId,
};
const active: CurrentStorefrontApplicationSnapshot = {
  allowedChannels: ['B2C', 'B2B'],
  effectiveFrom: '2026-09-01T00:00:00.000Z',
  effectiveTo: '2026-10-01T00:00:00.000Z',
  generation: 7,
  lifecycle: 'ACTIVE',
  observedAt: '2026-09-22T09:59:59.000Z',
  revision: 3,
};
const persistence = (
  snapshot: Option.Option<CurrentStorefrontApplicationSnapshot>,
): CurrentStorefrontApplicationPersistence => ({
  load: () => Effect.succeed({ generation: 7, observedAt: active.observedAt, snapshot }),
});
const context = (
  services: CurrentStorefrontApplicationPersistence,
  scopeOverride: OperationalScope = scope,
  buildAdmitted = false,
) => ({
  readKey: 'commerce.storefront-registry.api.current-storefront-application',
  scope: scopeOverride,
  services: { ...services, buildAdmitted },
});

const buildWorkload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
  admissionInvocationId: '33333333-3333-4333-8333-333333333333',
  bindingIncarnation: '44444444-4444-4444-8444-444444444444',
  declarationKey: 'commerce.storefront-registry.storefront-application.read-current',
  entrypointKey: 'commerce.storefront-registry.api.current-storefront-application',
  jobKey: 'commerce.search.run-search-projection-work',
  legalEntityId: '44444444-4444-4444-8444-444444444444',
  legalEntityScope: 'optional',
  originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
  originalPrincipalId: scope.principalId,
  originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
  originalWorkloadKey: 'commerce.search.discovery-projection',
  runReference: '55555555-5555-4555-8555-555555555555',
  schemaVersion: '1',
  sourceAppId: 'commerce-customer-context',
  sourceBuildMarker: 'test-build',
  sourceMode: 'worker',
  workloadKey: 'commerce.customer-context.discovery-build-facts',
});
const buildScope: OperationalScope = { ...scope, legalEntityId: '44444444-4444-4444-8444-444444444444' };
const workloadScope = (
  overrides: Partial<RegisteredGatewayWorkload> = {},
  scopeOverrides: OperationalScope = buildScope,
): OperationalScope => {
  const workload = { ...buildWorkload, ...overrides };
  return trustVerifiedGatewayPrincipalContext(
    {
      ...scopeOverrides,
      authContextRef: `job:${workload.jobKey}:run:${workload.runReference}`,
    },
    'c'.repeat(64),
    undefined,
    undefined,
    workload,
  );
};
const recovery = Schema.decodeUnknownSync(RegisteredGatewayRecoverySchema)({
  originalActionInvocationId: buildWorkload.admissionInvocationId,
  originalActionKey: 'commerce.search.run-projection',
  originalAuthContextRef: 'job:commerce.search.run-search-projection-work:run:original',
  originalIdempotencyKey: 'original-projection-command',
  originalPrincipalId: scope.principalId,
  originalRequestHash: 'a'.repeat(64),
  requestHash: 'b'.repeat(64),
});

describe('Current Storefront Application governed owner read', () => {
  it.effect('reads application applicability for a projection build without a pinned identity', () =>
    Effect.gen(function* buildApplicationApplicability() {
      const loads: unknown[] = [];
      const application: CurrentStorefrontApplicationPersistence = {
        load: (input) => {
          loads.push(input);
          return persistence(Option.some(active)).load(input);
        },
      };
      const missing = yield* handleCurrentStorefrontApplication(request, context(application, buildScope, true)).pipe(
        Effect.flip,
      );
      expect(missing).toBeInstanceOf(ReadPermissionDenied);
      expect(loads).toEqual([]);
      const result = yield* handleCurrentStorefrontApplication(request, context(application, workloadScope(), true));
      expect(result.result).toMatchObject({
        effectiveInterval: { effectiveFrom: active.effectiveFrom, effectiveTo: active.effectiveTo },
        nextApplicabilityBoundary: active.effectiveTo,
        outcome: 'CURRENT',
      });
      expect(loads).toEqual([request]);
      const disallowed = yield* handleCurrentStorefrontApplication(
        request,
        context(persistence(Option.some({ ...active, allowedChannels: ['B2B'] })), workloadScope(), true),
      );
      expect(disallowed.result.outcome).toBe('CHANNEL_NOT_ALLOWED');
    }),
  );

  it.effect('denies foreign tenant, non-B2C, pinned identity and invalid build provenance before loading', () =>
    Effect.gen(function* rejectInvalidBuild() {
      const application: CurrentStorefrontApplicationPersistence = {
        load: () => Effect.die('Invalid build must not load application facts'),
      };
      const pinned = {
        ...request,
        expectedStorefrontApplicationId: '66666666-6666-4666-8666-666666666666',
      };
      const inputs = [
        { input: { ...request, tenantId: '33333333-3333-4333-8333-333333333333' }, scope: workloadScope() },
        { input: { ...request, requestedChannel: 'B2B' as const }, scope: workloadScope() },
        { input: pinned, scope: workloadScope() },
        { input: request, scope: workloadScope({ sourceAppId: 'assortment' }) },
        { input: request, scope: workloadScope({ sourceMode: 'admission' }) },
        { input: request, scope: workloadScope({ recovery }) },
        { input: request, scope: workloadScope({ jobKey: 'commerce.search.other-job' }) },
        { input: request, scope: workloadScope({}, scope) },
      ];
      yield* Effect.forEach(
        inputs,
        ({ input, scope: invalidScope }) =>
          handleCurrentStorefrontApplication(input, context(application, invalidScope, true)).pipe(
            Effect.flip,
            Effect.tap((failure) => Effect.sync(() => expect(failure).toBeInstanceOf(ReadPermissionDenied))),
          ),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('returns owner revision, currentness boundary, and channel applicability evidence', () =>
    Effect.gen(function* returnCurrentApplicationEvidence() {
      const output = yield* Option.some(active).pipe(persistence, context, (readContext) =>
        handleCurrentStorefrontApplication(request, readContext),
      );
      expect(output.result).toEqual({
        ...request,
        allowedChannels: ['B2C', 'B2B'],
        effectiveInterval: {
          effectiveFrom: active.effectiveFrom,
          effectiveTo: active.effectiveTo,
        },
        lifecycle: 'ACTIVE',
        nextApplicabilityBoundary: active.effectiveTo,
        observedAt: active.observedAt,
        outcome: 'CURRENT',
        ownerRevision: 'storefront-application:shop-cz:r3:g7',
      });
      expect(Schema.is(CurrentStorefrontApplicationResponseSchema)(output.result)).toBe(true);
      expect(output.evidence.resultCount).toBe(1);
    }),
  );

  it.effect('distinguishes missing, lifecycle, channel, interval, and owner-unavailable outcomes', () =>
    Effect.gen(function* distinguishOwnerReadOutcomes() {
      const missing = yield* Option.none<CurrentStorefrontApplicationSnapshot>().pipe(
        persistence,
        context,
        (readContext) => handleCurrentStorefrontApplication(request, readContext),
      );
      expect(missing.result.outcome).toBe('NOT_FOUND');

      const inactive = yield* Option.some({ ...active, lifecycle: 'SUSPENDED' } as const).pipe(
        persistence,
        context,
        (readContext) => handleCurrentStorefrontApplication(request, readContext),
      );
      expect(inactive.result).toMatchObject({ lifecycle: 'SUSPENDED', outcome: 'NOT_CURRENT' });

      const channel = yield* Option.some({ ...active, allowedChannels: ['B2B'] } as const).pipe(
        persistence,
        context,
        (readContext) => handleCurrentStorefrontApplication(request, readContext),
      );
      expect(channel.result).toMatchObject({ allowedChannels: ['B2B'], outcome: 'CHANNEL_NOT_ALLOWED' });

      const interval = yield* Option.some({ ...active, effectiveFrom: '2026-09-23T00:00:00.000Z' }).pipe(
        persistence,
        context,
        (readContext) => handleCurrentStorefrontApplication(request, readContext),
      );
      expect(interval.result.outcome).toBe('UNVERIFIABLE');

      const unavailable: CurrentStorefrontApplicationPersistence = {
        load: () => Effect.fail(new PersistenceFailure({ cause: 'fixture driver failure', reason: 'fixture' })),
      };
      const ownerUnavailable = yield* handleCurrentStorefrontApplication(request, context(unavailable));
      expect(ownerUnavailable.result).toMatchObject({ outcome: 'UNAVAILABLE', retryable: true });
    }),
  );

  it.effect('rejects a cross-Tenant request before owner persistence access', () =>
    Effect.gen(function* rejectCrossTenantRequest() {
      const calls: string[] = [];
      const services: CurrentStorefrontApplicationPersistence = {
        load: () => {
          calls.push('load');
          return Effect.succeed({ generation: 0, observedAt: active.observedAt, snapshot: Option.none() });
        },
      };
      const failure = yield* handleCurrentStorefrontApplication(
        request,
        context(services, { ...scope, tenantId: '33333333-3333-4333-8333-333333333333' }),
      ).pipe(Effect.flip);
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect('answers a trusted Storefront only about its own application, before owner persistence access', () =>
    Effect.gen(function* requireTrustedStorefront() {
      const services = persistence(Option.some(active));
      const storefrontScope: OperationalScope = {
        authBindingId: '44444444-4444-4444-8444-444444444444',
        authContextRef: 'better-auth-api-key:storefront',
        authMethod: 'api_key',
        correlationId: scope.correlationId,
        legalEntityId: '55555555-5555-4555-8555-555555555555',
        principalId: scope.principalId,
        tenantId,
      };
      const own = yield* handleCurrentStorefrontApplication(
        request,
        context(services, { ...storefrontScope, trustedStorefrontId: 'shop-cz' }),
      );
      expect(own.result.outcome).toBe('CURRENT');

      // The Storefront API edge always relays the storefront it verified; without one nothing is answered.
      const throughEdge = (relayedScope: OperationalScope) =>
        trustVerifiedGatewayPrincipalContext(relayedScope, 'a'.repeat(64), undefined, {
          appId: 'commerce-storefront-api',
          buildMarker: 'edge-build',
          principalId: scope.principalId,
        });
      const relayed = yield* handleCurrentStorefrontApplication(
        request,
        context(services, throughEdge({ ...storefrontScope, trustedStorefrontId: 'shop-cz' })),
      );
      expect(relayed.result.outcome).toBe('CURRENT');
      for (const [label, refused] of [
        ['another storefront', { ...storefrontScope, trustedStorefrontId: 'shop-sk' }],
        ['edge, another storefront', throughEdge({ ...storefrontScope, trustedStorefrontId: 'shop-sk' })],
        ['edge, no storefront', throughEdge(storefrontScope)],
      ] as const) {
        const outcome = yield* handleCurrentStorefrontApplication(request, context(services, refused)).pipe(
          Effect.map(() => 'answered'),
          Effect.catch((error) => Effect.succeed(Schema.is(ReadPermissionDenied)(error) ? 'denied' : 'failed')),
        );
        expect(`${label}: ${outcome}`).toBe(`${label}: denied`);
      }
    }),
  );

  it.effect('states the owner identity of a Current application', () =>
    Effect.gen(function* stateOwnerIdentity() {
      const storefrontApplicationId = '66666666-6666-4666-8666-666666666666';
      const services = persistence(Option.some({ ...active, storefrontApplicationId }));
      const output = yield* handleCurrentStorefrontApplication(request, context(services));
      expect(output.result).toMatchObject({ outcome: 'CURRENT', storefrontApplicationId });
      expect(Schema.is(CurrentStorefrontApplicationResponseSchema)(output.result)).toBe(true);
    }),
  );

  it.effect('admits Assortment as a caller and refuses it without the Storefront it serves', () =>
    Effect.gen(function* admitAssortmentCaller() {
      expect(currentStorefrontApplicationRead.descriptor.accessActor).toMatchObject({
        callers: expect.arrayContaining(['assortment']),
        subjectWorkloads: ['commerce.storefront-client'],
      });
      const services = persistence(Option.some(active));
      const storefrontScope: OperationalScope = {
        authBindingId: '44444444-4444-4444-8444-444444444444',
        authContextRef: 'better-auth-api-key:storefront',
        authMethod: 'api_key',
        correlationId: scope.correlationId,
        legalEntityId: '55555555-5555-4555-8555-555555555555',
        principalId: scope.principalId,
        tenantId,
      };
      const throughAssortment = (relayedScope: OperationalScope) =>
        trustVerifiedGatewayPrincipalContext(relayedScope, 'a'.repeat(64), undefined, {
          appId: 'assortment',
          buildMarker: 'assortment-build',
          principalId: scope.principalId,
        });
      const relayed = yield* handleCurrentStorefrontApplication(
        request,
        context(services, throughAssortment({ ...storefrontScope, trustedStorefrontId: 'shop-cz' })),
      );
      expect(relayed.result.outcome).toBe('CURRENT');
      const refused = yield* handleCurrentStorefrontApplication(
        request,
        context(services, throughAssortment(storefrontScope)),
      ).pipe(Effect.flip);
      expect(Schema.is(ReadPermissionDenied)(refused)).toBe(true);
    }),
  );

  it.effect('carries the routine failure as the native cause of the persistence failure', () =>
    Effect.gen(function* persistenceFailureCause() {
      const driverError = new ScopedRoutineInvocationError({
        code: 'scoped_routine_invocation_failed',
        constraint: Option.none(),
        ownerModuleKey: 'commerce.storefront-registry',
        postgresCode: Option.some('08006'),
        reason: 'connection lost',
        routineKey: 'storefront-application.read-current',
      });
      const failure = yield* Effect.flip(
        currentStorefrontApplicationPersistence({ invoke: () => Effect.fail(driverError) }, tenantId).load(request),
      );
      expect(failure).toBeInstanceOf(PersistenceFailure);
      expect(failure.cause).toBe(driverError);
    }),
  );

  it('is relayed by the Assortment, Market, customer, Storefront API edge and Content modules only', () => {
    const { accessActor, accessWorkload } = currentStorefrontApplicationRead.descriptor;
    expect({
      callers: accessActor?.callers,
      relaysWorkloads: accessActor?.subjectWorkloads !== undefined,
      subject: accessActor?.subject,
      workloads: accessWorkload?.workloads,
    }).toEqual({
      // Content confirms a Storefront context or target for the person using it.
      callers: [
        'assortment',
        'commerce-market-catalog',
        'commerce-customer-context',
        'commerce-storefront-api',
        'content',
      ],
      relaysWorkloads: true,
      subject: 'identity',
      workloads: ['commerce.assortment.symmy-fixture-currentness', 'commerce.customer-context.discovery-build-facts'],
    });
  });

  it('publishes the operation reference of exactly this read for another module to call', () => {
    const { entrypoint, schemaVersion } = currentStorefrontApplicationRead.descriptor;
    const { path } = CurrentStorefrontApplicationApi.groups.currentStorefrontApplication.endpoints.execute;
    expect(currentStorefrontApplicationOperation).toMatchObject({
      kind: 'read',
      provider: { entrypointKey: entrypoint.entrypointKey, moduleId: entrypoint.moduleKey, schemaVersion },
      route: { path },
    });
    expect(currentStorefrontApplicationOperation.request).toBe(CurrentStorefrontApplicationRequestSchema);
    expect(currentStorefrontApplicationOperation.response).toBe(CurrentStorefrontApplicationResponseSchema);
  });
});
