import type { OperationalScope } from '@app/core-runtime';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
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
  StorefrontApplicationIdSchema,
  StorefrontRegistryResourceIdSchema,
  currentStorefrontApplicationOperation,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { StorefrontClientSellingLegalEntityIdSchema } from '@app/storefront-registry-contracts/resolve-storefront-client-binding';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Result, Schema } from 'effect';
import {
  currentStorefrontApplicationRead,
  handleCurrentStorefrontApplication,
} from '../../src/api/current-storefront-application.read.ts';
import { currentStorefrontApplicationPersistence } from '../../src/persistence/current-storefront-application-persistence.ts';
import type {
  CurrentStorefrontApplicationPersistence,
  CurrentStorefrontApplicationSnapshot,
} from '../../src/persistence/current-storefront-application-persistence.ts';
import type {
  ResolveStorefrontClientBindingPersistence,
  StorefrontClientBinding,
} from '../../src/persistence/resolve-storefront-client-binding-persistence.ts';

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
const activeFrom = '2026-09-01T00:00:00.000Z';
const activeTo = '2026-10-01T00:00:00.000Z';
const active: CurrentStorefrontApplicationSnapshot = {
  allowedChannels: ['B2C', 'B2B'],
  allowedOrigins: ['https://shop.example.cz'],
  effectiveFrom: activeFrom,
  effectiveTo: activeTo,
  generation: 7,
  lifecycle: 'ACTIVE',
  observedAt: '2026-09-22T09:59:59.000Z',
  revision: 3,
  storefrontApplicationId: 'abababab-abab-4bab-8bab-abababababab',
};
const persistence = (
  snapshot: Option.Option<CurrentStorefrontApplicationSnapshot>,
): CurrentStorefrontApplicationPersistence => ({
  load: () => Effect.succeed({ generation: 7, observedAt: active.observedAt, snapshot }),
});
interface ClientServices {
  readonly clientAdmitted: boolean;
  readonly clientBinding: ResolveStorefrontClientBindingPersistence;
}
const noClient: ClientServices = {
  clientAdmitted: false,
  clientBinding: { load: () => Effect.die('Only the live Guest relay loads a storefront client binding') },
};
const context = (
  services: CurrentStorefrontApplicationPersistence,
  scopeOverride: OperationalScope = scope,
  buildAdmitted = false,
  client: ClientServices = noClient,
  publicationAdmitted = false,
) => ({
  readKey: 'commerce.storefront-registry.api.current-storefront-application',
  scope: scopeOverride,
  services: { ...services, ...client, buildAdmitted, publicationAdmitted },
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

const subjectId = '88888888-8888-4888-8888-888888888888';
const callerId = '99999999-9999-4999-8999-999999999999';
const sellerId = '55555555-5555-4555-8555-555555555555';
const boundApplicationId = '66666666-6666-4666-8666-666666666666';
const clientScope: OperationalScope = {
  authBindingId: '44444444-4444-4444-8444-444444444444',
  authContextRef: 'better-auth-api-key:storefront',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: scope.correlationId,
  legalEntityId: sellerId,
  principalId: subjectId,
  tenantId,
  trustedStorefrontId: 'shop-cz',
};
const relayedBy = (appId: string, relayedScope: OperationalScope = clientScope) =>
  trustVerifiedGatewayPrincipalContext(relayedScope, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: `${appId}-build`,
    principalId: callerId,
  });
const guestScope = relayedBy('commerce-customer-context');
const foreignNamespace = Schema.decodeUnknownSync(AuthenticationNamespaceIdSchema)('ontos.customer.foreign.v1');
const otherSellerId = '77777777-7777-4777-8777-777777777777';
const bindingOf = (
  overrides: Partial<Record<'storefrontAppId', string>> & { readonly sellers?: readonly string[] } = {},
) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      revision: Schema.Int,
      sellingLegalEntityIds: Schema.Array(StorefrontClientSellingLegalEntityIdSchema),
      storefrontAppId: StorefrontApplicationIdSchema,
      storefrontApplicationId: StorefrontRegistryResourceIdSchema,
    }),
  )({
    revision: 1,
    sellingLegalEntityIds: overrides.sellers ?? [otherSellerId, sellerId],
    storefrontAppId: overrides.storefrontAppId ?? 'shop-cz',
    storefrontApplicationId: boundApplicationId,
  });
const boundBinding: StorefrontClientBinding = bindingOf();
const reboundApplicationId = Schema.decodeUnknownSync(StorefrontRegistryResourceIdSchema)(
  '12121212-1212-4121-8121-121212121212',
);
const requestOf = (overrides: Record<string, string>) =>
  Schema.decodeUnknownSync(CurrentStorefrontApplicationRequestSchema)({ ...request, ...overrides });
const boundActive: CurrentStorefrontApplicationSnapshot = {
  ...active,
  revision: 7,
  storefrontApplicationId: boundApplicationId,
};
const recordingClient = (
  lookups: unknown[],
  binding: Option.Option<StorefrontClientBinding> = Option.some(boundBinding),
  clientAdmitted = true,
): ClientServices => ({
  clientAdmitted,
  clientBinding: {
    load: (lookup) => {
      lookups.push(lookup);
      return Effect.succeed(binding);
    },
  },
});
const guestOutcome = (
  input: typeof request,
  services: CurrentStorefrontApplicationPersistence,
  client: ClientServices,
  guestScopeOverride: OperationalScope = guestScope,
  buildAdmitted = false,
) =>
  handleCurrentStorefrontApplication(input, context(services, guestScopeOverride, buildAdmitted, client)).pipe(
    Effect.map(({ result }) => result.outcome),
    Effect.catchIf(Schema.is(ReadPermissionDenied), () => Effect.succeed('DENIED')),
    Effect.orElseSucceed(() => 'FAILED'),
  );

/** What the publication integration is told when Core admitted it by its owner-reads binding. */
const askedByPublicationIntegration = (scopeOverride: OperationalScope) =>
  handleCurrentStorefrontApplication(
    request,
    context(persistence(Option.some(active)), scopeOverride, false, noClient, true),
  ).pipe(
    Effect.map(({ result }) => result.outcome),
    Effect.catchIf(Schema.is(ReadPermissionDenied), () => Effect.succeed('DENIED')),
  );

const askedByMerchandise = (relayedScope: OperationalScope) =>
  guestOutcome(request, persistence(Option.some(active)), noClient, relayedBy('merchandise', relayedScope));

describe('Current Storefront Application governed owner read', () => {
  it.effect('reads B2C and B2B application applicability for a projection build without a pinned identity', () =>
    Effect.forEach(
      [
        { channel: 'B2C', otherChannel: 'B2B' },
        { channel: 'B2B', otherChannel: 'B2C' },
      ] as const,
      ({ channel, otherChannel }) =>
        Effect.gen(function* buildApplicationApplicability() {
          const input = { ...request, requestedChannel: channel };
          const loads: unknown[] = [];
          const application: CurrentStorefrontApplicationPersistence = {
            load: (loaded) => {
              loads.push(loaded);
              return persistence(Option.some(active)).load(loaded);
            },
          };
          const missing = yield* handleCurrentStorefrontApplication(input, context(application, buildScope, true)).pipe(
            Effect.flip,
          );
          expect(missing).toBeInstanceOf(ReadPermissionDenied);
          expect(loads).toEqual([]);
          const result = yield* handleCurrentStorefrontApplication(input, context(application, workloadScope(), true));
          // The build learns the application's existence and current facts; nothing about a company or a buyer.
          expect(result.result).toEqual({
            ...input,
            allowedChannels: active.allowedChannels,
            allowedOrigins: active.allowedOrigins,
            effectiveInterval: { effectiveFrom: active.effectiveFrom, effectiveTo: active.effectiveTo },
            lifecycle: 'ACTIVE',
            nextApplicabilityBoundary: active.effectiveTo,
            observedAt: active.observedAt,
            outcome: 'CURRENT',
            ownerRevision: `storefront-application:${active.storefrontApplicationId}:r${active.revision}`,
            storefrontApplicationId: active.storefrontApplicationId,
          });
          expect(loads).toEqual([input]);
          const disallowed = yield* handleCurrentStorefrontApplication(
            input,
            context(persistence(Option.some({ ...active, allowedChannels: [otherChannel] })), workloadScope(), true),
          );
          expect(disallowed.result.outcome).toBe('CHANNEL_NOT_ALLOWED');
        }),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect('refuses an invalid build on B2B exactly as on B2C, before loading', () =>
    Effect.gen(function* rejectInvalidBuild() {
      const application: CurrentStorefrontApplicationPersistence = {
        load: () => Effect.die('Invalid build must not load application facts'),
      };
      const build = 'Projection applicability requires the unpinned seller-scoped Customer Context build workload';
      const pin =
        'Only the exact Assortment fixture or a staff Binding proof may pin the Storefront application identity';
      const tenant = 'The requested Storefront Tenant is outside the trusted operational context';
      const guest =
        'Guest applicability requires the relayed managed storefront client, its signed seller and its signed Storefront';
      interface InvalidBuild {
        readonly admitted?: boolean;
        readonly b2c?: string;
        readonly name: string;
        readonly overrides?: Readonly<Record<string, string>>;
        readonly reason: string;
        readonly scope: OperationalScope;
      }
      const cases = [
        { admitted: false, name: 'claimWithoutAdmission', reason: build, scope: workloadScope() },
        {
          name: 'foreignTenant',
          overrides: { tenantId: '33333333-3333-4333-8333-333333333333' },
          reason: tenant,
          scope: workloadScope(),
        },
        { name: 'noSeller', reason: build, scope: workloadScope({}, scope) },
        { name: 'otherJob', reason: build, scope: workloadScope({ jobKey: 'commerce.search.other-job' }) },
        { name: 'otherSource', reason: build, scope: workloadScope({ sourceAppId: 'assortment' }) },
        {
          name: 'otherWorkload',
          reason: build,
          scope: workloadScope({ workloadKey: 'commerce.search.discovery-projection' }),
        },
        {
          name: 'pinned',
          overrides: { expectedStorefrontApplicationId: '66666666-6666-4666-8666-666666666666' },
          reason: pin,
          scope: workloadScope(),
        },
        { name: 'recovery', reason: build, scope: workloadScope({ recovery }) },
        { name: 'sessionWithoutWorkload', reason: build, scope: buildScope },
        { name: 'sourceAdmission', reason: build, scope: workloadScope({ sourceMode: 'admission' }) },
        // On B2C a storefront client's claim selects the Guest relay, which refuses it there; on B2B it reaches the
        // build branch and is refused as a build. Neither reads anything.
        { b2c: guest, name: 'storefrontClient', reason: build, scope: guestScope },
      ] satisfies readonly InvalidBuild[];
      const refusal = (channel: string, { admitted = true, overrides = {}, scope: invalidScope }: InvalidBuild) =>
        handleCurrentStorefrontApplication(
          requestOf({ ...overrides, requestedChannel: channel }),
          context(application, invalidScope, admitted),
        ).pipe(
          Effect.flip,
          Effect.map((failure) => (Schema.is(ReadPermissionDenied)(failure) ? failure.reason : 'NOT_DENIED')),
        );
      const refusals = yield* Effect.forEach(
        cases,
        (invalid) =>
          Effect.all({ b2b: refusal('B2B', invalid), b2c: refusal('B2C', invalid) }).pipe(
            Effect.map((reasons) => ({ ...reasons, name: invalid.name })),
          ),
        { concurrency: 1 },
      );
      expect(refusals).toEqual(cases.map(({ b2c, name, reason }) => ({ b2b: reason, b2c: b2c ?? reason, name })));
    }),
  );

  it.effect('admits a live Guest only for the application its client binding names, pinned by Registry', () =>
    Effect.gen(function* admitBoundGuest() {
      const trace: unknown[] = [];
      const application: CurrentStorefrontApplicationPersistence = {
        load: (input) => {
          trace.push(input);
          return persistence(Option.some(boundActive)).load(input);
        },
      };
      const output = yield* handleCurrentStorefrontApplication(
        request,
        context(application, guestScope, false, recordingClient(trace)),
      );
      // Binding revision 1 beside application revision 7 is not skew; the answer carries no binding facts.
      expect(output.result).toEqual({
        ...request,
        allowedChannels: ['B2C', 'B2B'],
        allowedOrigins: active.allowedOrigins,
        effectiveInterval: { effectiveFrom: active.effectiveFrom, effectiveTo: active.effectiveTo },
        lifecycle: 'ACTIVE',
        nextApplicabilityBoundary: active.effectiveTo,
        observedAt: active.observedAt,
        outcome: 'CURRENT',
        ownerRevision: `storefront-application:${boundApplicationId}:r7`,
        storefrontApplicationId: boundApplicationId,
      });
      expect(Schema.is(CurrentStorefrontApplicationResponseSchema)(output.result)).toBe(true);
      // Binding, then the bound application, then the same subject's binding again before CURRENT is released.
      expect(trace).toEqual([
        { principalId: subjectId },
        { ...request, expectedStorefrontApplicationId: boundApplicationId },
        { principalId: subjectId },
      ]);
      // The application interval is half-open: CURRENT from its first instant, not at its end.
      const endpoints = yield* Effect.all({
        effectiveFrom: guestOutcome(requestOf({ effectiveAt: activeFrom }), application, recordingClient([])),
        effectiveTo: guestOutcome(requestOf({ effectiveAt: activeTo }), application, recordingClient([])),
      });
      expect(endpoints).toEqual({ effectiveFrom: 'CURRENT', effectiveTo: 'UNVERIFIABLE' });
    }),
  );

  it.effect('never answers CURRENT for a wrong Guest tenant, slug, seller, binding, channel or carrier', () =>
    Effect.gen(function* refuseInvalidGuest() {
      const application = persistence(Option.some(boundActive));
      const pinned = requestOf({ expectedStorefrontApplicationId: boundApplicationId });
      // Core refuses a signed Storefront without its seller, so a seller-less carrier also lacks the Storefront.
      const { legalEntityId: _seller, trustedStorefrontId: _signed, ...withoutSeller } = clientScope;
      const { trustedStorefrontId: _storefront, ...withoutStorefront } = clientScope;
      const { authenticationNamespaceId: _namespace, ...withoutNamespace } = clientScope;
      const carrierLookups: unknown[] = [];
      const carrier = (carrierScope: OperationalScope) =>
        guestOutcome(
          request,
          application,
          recordingClient(carrierLookups),
          relayedBy('commerce-customer-context', carrierScope),
        );
      const cases = [
        ['missing namespace', carrier(withoutNamespace)],
        ['foreign namespace', carrier({ ...clientScope, authenticationNamespaceId: foreignNamespace })],
        ['session subject', carrier({ ...clientScope, authMethod: 'session' })],
        [
          'foreign tenant',
          guestOutcome(
            { ...request, tenantId: '33333333-3333-4333-8333-333333333333' },
            application,
            recordingClient([]),
          ),
        ],
        ['absent binding', guestOutcome(request, application, recordingClient([], Option.none()))],
        [
          'binding for another slug',
          guestOutcome(
            request,
            application,
            recordingClient([], Option.some(bindingOf({ storefrontAppId: 'shop-sk' }))),
          ),
        ],
        [
          'binding without the seller',
          guestOutcome(request, application, recordingClient([], Option.some(bindingOf({ sellers: [otherSellerId] })))),
        ],
        [
          'signed another storefront',
          guestOutcome(
            request,
            application,
            recordingClient([]),
            relayedBy('commerce-customer-context', { ...clientScope, trustedStorefrontId: 'shop-sk' }),
          ),
        ],
        [
          'no signed storefront',
          guestOutcome(
            request,
            application,
            recordingClient([]),
            relayedBy('commerce-customer-context', withoutStorefront),
          ),
        ],
        [
          'no signed seller',
          guestOutcome(
            request,
            application,
            recordingClient([]),
            relayedBy('commerce-customer-context', withoutSeller),
          ),
        ],
        ['external pin', guestOutcome(pinned, application, recordingClient([]))],
        [
          'build admission beside the client',
          guestOutcome(request, application, recordingClient([]), guestScope, true),
        ],
        [
          'B2B-only application',
          guestOutcome(
            request,
            persistence(Option.some({ ...boundActive, allowedChannels: ['B2B'] })),
            recordingClient([]),
          ),
        ],
        [
          'suspended application',
          guestOutcome(
            request,
            persistence(Option.some({ ...boundActive, lifecycle: 'SUSPENDED' })),
            recordingClient([]),
          ),
        ],
      ] as const;
      const outcomes = yield* Effect.forEach(
        cases,
        ([label, outcome]) => outcome.pipe(Effect.map((value) => [label, value] as const)),
        { concurrency: 1 },
      );
      expect(Object.fromEntries(outcomes)).toEqual({
        'absent binding': 'DENIED',
        'B2B-only application': 'CHANNEL_NOT_ALLOWED',
        'binding for another slug': 'DENIED',
        'binding without the seller': 'DENIED',
        'build admission beside the client': 'DENIED',
        'external pin': 'DENIED',
        'foreign namespace': 'DENIED',
        'foreign tenant': 'DENIED',
        'missing namespace': 'DENIED',
        'no signed seller': 'DENIED',
        'no signed storefront': 'DENIED',
        'session subject': 'DENIED',
        'signed another storefront': 'DENIED',
        'suspended application': 'NOT_CURRENT',
      });
      expect(carrierLookups).toEqual([]);
    }),
  );

  it.effect('refuses a claimed Guest or build carrier without its admission before any persistence', () =>
    Effect.gen(function* refuseUnadmittedClaims() {
      const calls: string[] = [];
      const application: CurrentStorefrontApplicationPersistence = {
        load: (input) => {
          calls.push('application');
          return persistence(Option.some(boundActive)).load(input);
        },
      };
      const unadmittedClient: ClientServices = {
        clientAdmitted: false,
        clientBinding: {
          load: () => {
            calls.push('binding');
            return Effect.succeed(Option.some(boundBinding));
          },
        },
      };
      const outcomes = yield* Effect.all({
        build: guestOutcome(request, application, unadmittedClient, workloadScope()),
        guest: guestOutcome(request, application, unadmittedClient),
      });
      expect(outcomes).toEqual({ build: 'DENIED', guest: 'DENIED' });
      expect(calls).toEqual([]);
    }),
  );

  it.effect('answers retryable UNAVAILABLE for unreadable or contradictory Guest authority', () =>
    Effect.gen(function* guestAuthorityUnavailable() {
      const failure = new PersistenceFailure({ cause: 'fixture driver failure', reason: 'fixture' });
      const failingBinding: ClientServices = {
        clientAdmitted: true,
        clientBinding: { load: () => Effect.fail(failure) },
      };
      const cases = [
        ['binding unreadable', guestOutcome(request, persistence(Option.some(boundActive)), failingBinding)],
        ['application unreadable', guestOutcome(request, { load: () => Effect.fail(failure) }, recordingClient([]))],
        ['bound application absent', guestOutcome(request, persistence(Option.none()), recordingClient([]))],
        [
          'another application UUID',
          guestOutcome(
            request,
            persistence(
              Option.some({ ...boundActive, storefrontApplicationId: '12121212-1212-4121-8121-121212121212' }),
            ),
            recordingClient([]),
          ),
        ],
        ['application UUID missing', guestOutcome(request, persistence(Option.some(active)), recordingClient([]))],
      ] as const;
      const outcomes = yield* Effect.forEach(
        cases,
        ([label, outcome]) => outcome.pipe(Effect.map((value) => [label, value] as const)),
        { concurrency: 1 },
      );
      expect(Object.fromEntries(outcomes)).toEqual({
        'another application UUID': 'UNAVAILABLE',
        'application unreadable': 'UNAVAILABLE',
        'application UUID missing': 'UNAVAILABLE',
        'binding unreadable': 'UNAVAILABLE',
        'bound application absent': 'UNAVAILABLE',
      });
      const answer = yield* handleCurrentStorefrontApplication(
        request,
        context(persistence(Option.none()), guestScope, false, recordingClient([])),
      );
      expect(answer.result).toMatchObject({ outcome: 'UNAVAILABLE', retryable: true });
    }),
  );

  it.effect('re-reads the binding before CURRENT and denies a binding revoked while the application loads', () =>
    Effect.gen(function* recheckBindingBeforeRelease() {
      const failure = new PersistenceFailure({ cause: 'fixture driver failure', reason: 'fixture' });
      type BindingAnswer = ReturnType<ResolveStorefrontClientBindingPersistence['load']>;
      // A stateful Registry: the first binding read authorizes, the pinned application load then moves the binding.
      const interleaved = (recheck: BindingAnswer) => {
        const calls: string[] = [];
        const state = { moved: false };
        const application: CurrentStorefrontApplicationPersistence = {
          load: (input) => {
            calls.push('application');
            state.moved = true;
            return persistence(Option.some(boundActive)).load(input);
          },
        };
        const client: ClientServices = {
          clientAdmitted: true,
          clientBinding: {
            load: () => {
              calls.push('binding');
              return state.moved ? recheck : Effect.succeed(Option.some(boundBinding));
            },
          },
        };
        return handleCurrentStorefrontApplication(request, context(application, guestScope, false, client)).pipe(
          Effect.map(({ result }) => result),
          Effect.result,
          Effect.map((answer) => ({ answer, calls })),
        );
      };
      const revoked = yield* Option.none().pipe(Effect.succeed, interleaved);
      expect(revoked.calls).toEqual(['binding', 'application', 'binding']);
      expect(Result.isFailure(revoked.answer) && Schema.is(ReadPermissionDenied)(revoked.answer.failure)).toBe(true);
      const outcomes = yield* Effect.forEach(
        [
          ['revoked', Effect.succeed(Option.none())],
          ['moved to another slug', Effect.succeed(Option.some(bindingOf({ storefrontAppId: 'shop-sk' })))],
          ['seller removed', Effect.succeed(Option.some(bindingOf({ sellers: [otherSellerId] })))],
          ['conflicting revision', Effect.succeed(Option.some({ ...boundBinding, revision: 2 }))],
          [
            'rebound to another application',
            Effect.succeed(Option.some({ ...boundBinding, storefrontApplicationId: reboundApplicationId })),
          ],
          ['final binding unreadable', Effect.fail(failure)],
        ] as const,
        ([label, recheck]) =>
          interleaved(recheck).pipe(
            Effect.map(({ answer }) => {
              if (Result.isFailure(answer)) {
                return [label, Schema.is(ReadPermissionDenied)(answer.failure) ? 'DENIED' : 'FAILED'] as const;
              }
              return [
                label,
                answer.success.outcome === 'UNAVAILABLE' && answer.success.retryable
                  ? 'UNAVAILABLE retryable'
                  : answer.success.outcome,
              ] as const;
            }),
          ),
        { concurrency: 1 },
      );
      expect(Object.fromEntries(outcomes)).toEqual({
        'conflicting revision': 'UNAVAILABLE retryable',
        'final binding unreadable': 'UNAVAILABLE retryable',
        'moved to another slug': 'DENIED',
        'rebound to another application': 'UNAVAILABLE retryable',
        revoked: 'DENIED',
        'seller removed': 'DENIED',
      });
    }),
  );

  it.effect('does not recheck the binding when the pinned application is not CURRENT', () =>
    Effect.gen(function* noRecheckWithoutCurrent() {
      const lookups: unknown[] = [];
      const outcome = yield* guestOutcome(
        request,
        persistence(Option.some({ ...boundActive, lifecycle: 'SUSPENDED' })),
        recordingClient(lookups),
      );
      expect(outcome).toBe('NOT_CURRENT');
      expect(lookups).toEqual([{ principalId: subjectId }]);
    }),
  );

  it.effect('keeps build, fixture, Market and ordinary B2B reads application-only without a binding load', () =>
    Effect.gen(function* applicationOnlyPaths() {
      const lookups: unknown[] = [];
      const application = persistence(Option.some(boundActive));
      const fixtureScope = workloadScope(
        {
          jobKey: 'commerce.assortment.symmy-fixture-currentness',
          sourceAppId: 'assortment',
          workloadKey: 'commerce.assortment.symmy-fixture-currentness',
        },
        scope,
      );
      const outcomes = yield* Effect.all({
        build: guestOutcome(request, application, recordingClient(lookups, undefined, false), workloadScope(), true),
        fixture: guestOutcome(
          { ...request, expectedStorefrontApplicationId: boundApplicationId },
          application,
          recordingClient(lookups, undefined, false),
          fixtureScope,
        ),
        market: guestOutcome(
          request,
          application,
          recordingClient(lookups, undefined, false),
          relayedBy('commerce-market-catalog', scope),
        ),
        ordinaryB2B: guestOutcome(
          { ...request, requestedChannel: 'B2B' },
          application,
          recordingClient(lookups),
          guestScope,
        ),
        person: guestOutcome(
          request,
          application,
          recordingClient(lookups, undefined, false),
          relayedBy('commerce-customer-context', { ...clientScope, authMethod: 'session' }),
        ),
      });
      expect(outcomes).toEqual({
        build: 'CURRENT',
        fixture: 'CURRENT',
        market: 'CURRENT',
        ordinaryB2B: 'CURRENT',
        person: 'CURRENT',
      });
      expect(lookups).toEqual([]);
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
        allowedOrigins: active.allowedOrigins,
        effectiveInterval: {
          effectiveFrom: active.effectiveFrom,
          effectiveTo: active.effectiveTo,
        },
        lifecycle: 'ACTIVE',
        nextApplicabilityBoundary: active.effectiveTo,
        observedAt: active.observedAt,
        outcome: 'CURRENT',
        ownerRevision: `storefront-application:${active.storefrontApplicationId}:r3`,
        storefrontApplicationId: active.storefrontApplicationId,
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

  it.effect('keeps a live Guest seal of application A across application B and refuses changes to A', () =>
    Effect.gen(function* applicationLocalSeal() {
      // Two persisted applications share the Tenant collection generation; registering or revising B bumps it.
      const liveRead = (
        snapshot: CurrentStorefrontApplicationSnapshot,
        collectionGeneration: number,
        client = recordingClient([]),
      ) =>
        handleCurrentStorefrontApplication(
          request,
          context(
            {
              load: () =>
                Effect.succeed({
                  generation: collectionGeneration,
                  observedAt: active.observedAt,
                  snapshot: Option.some(snapshot),
                }),
            },
            guestScope,
            false,
            client,
          ),
        ).pipe(
          Effect.map(({ result }) => (result.outcome === 'CURRENT' ? result.ownerRevision : result.outcome)),
          Effect.catchIf(Schema.is(ReadPermissionDenied), () => Effect.succeed('DENIED')),
        );
      const sealed = yield* liveRead({ ...boundActive, generation: 7 }, 7);
      expect(sealed).toBe(`storefront-application:${boundApplicationId}:r7`);
      expect(yield* liveRead({ ...boundActive, generation: 8 }, 8)).toBe(sealed);
      expect(yield* liveRead({ ...boundActive, generation: 9, revision: 8 }, 9)).not.toBe(sealed);
      expect(yield* liveRead({ ...boundActive, effectiveTo: request.effectiveAt }, 8)).toBe('UNVERIFIABLE');
      expect(yield* liveRead(boundActive, 8, recordingClient([], Option.none()))).toBe('DENIED');
      // A recreated slug is a new application: its binding names the new UUID and its identity is distinct.
      const recreated = { ...boundActive, revision: 7, storefrontApplicationId: reboundApplicationId };
      const recreatedBinding = { ...boundBinding, storefrontApplicationId: reboundApplicationId };
      const recreatedSeal = yield* liveRead(recreated, 8, recordingClient([], Option.some(recreatedBinding)));
      expect(recreatedSeal).toBe(`storefront-application:${reboundApplicationId}:r7`);
      expect(recreatedSeal).not.toBe(sealed);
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
        subjectWorkloads: ['commerce.storefront-client', 'commerce.channel-publication.owner-reads'],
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

  it.effect('answers Merchandise for its staff and for the storefront it serves, never for another one', () =>
    Effect.gen(function* merchandiseCaller() {
      const { trustedStorefrontId: _storefront, ...withoutStorefront } = clientScope;
      expect(yield* askedByMerchandise({ ...withoutStorefront, authMethod: 'session' })).toBe('CURRENT');
      expect(yield* askedByMerchandise(clientScope)).toBe('CURRENT');
      expect(yield* askedByMerchandise({ ...clientScope, trustedStorefrontId: 'shop-sk' })).toBe('DENIED');
    }),
  );

  it.effect('answers Assortment proving a staff Binding only for the application the proof pins', () =>
    Effect.gen(function* staffBindingProof() {
      const storefrontApplicationId = '66666666-6666-4666-8666-666666666666';
      const services = persistence(Option.some({ ...active, storefrontApplicationId }));
      const staffScope = relayedBy('assortment', {
        authBindingId: '44444444-4444-4444-8444-444444444444',
        authContextRef: 'better-auth-session:staff',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'session',
        correlationId: scope.correlationId,
        legalEntityId: '55555555-5555-4555-8555-555555555555',
        principalId: scope.principalId,
        tenantId,
      });
      const proved = yield* handleCurrentStorefrontApplication(
        { ...request, expectedStorefrontApplicationId: storefrontApplicationId },
        context(services, staffScope),
      );
      expect(proved.result).toMatchObject({ outcome: 'CURRENT', storefrontApplicationId });
      const unpinned = yield* handleCurrentStorefrontApplication(request, context(services, staffScope)).pipe(
        Effect.flip,
      );
      expect(Schema.is(ReadPermissionDenied)(unpinned)).toBe(true);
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

  it.effect('refuses the publication integration asking with its key alone', () =>
    Effect.gen(function* keyAlone() {
      const key: OperationalScope = {
        ...scope,
        authBindingId: '44444444-4444-4444-8444-444444444444',
        authContextRef: 'better-auth-api-key:publication',
        authMethod: 'api_key',
      };
      expect(yield* askedByPublicationIntegration(key)).toBe('DENIED');
      expect(yield* askedByPublicationIntegration(relayedBy('channel-publication', key))).toBe('CURRENT');
    }),
  );

  it.effect('states the channels the current revision publishes to anyone, and nothing when it publishes none', () =>
    Effect.gen(function* publicationStatement() {
      const publishing = { ...active, publicPublicationChannels: ['B2C'] as const };
      const published = yield* handleCurrentStorefrontApplication(
        request,
        context(persistence(Option.some(publishing)), relayedBy('channel-publication', scope)),
      );
      expect(published.result).toMatchObject({ outcome: 'CURRENT', publicPublicationChannels: ['B2C'] });
      expect(Schema.is(CurrentStorefrontApplicationResponseSchema)(published.result)).toBe(true);
      for (const silent of [active, { ...active, publicPublicationChannels: [] }]) {
        const unstated = yield* handleCurrentStorefrontApplication(
          request,
          context(persistence(Option.some(silent)), relayedBy('channel-publication', scope)),
        );
        expect(unstated.result).not.toHaveProperty('publicPublicationChannels');
      }
    }),
  );

  it('refuses a publication statement for a channel the application does not allow', () => {
    const statement = {
      ...request,
      allowedChannels: ['B2C'],
      allowedOrigins: [],
      effectiveInterval: { effectiveFrom: activeFrom },
      lifecycle: 'ACTIVE',
      observedAt: active.observedAt,
      outcome: 'CURRENT',
      ownerRevision: 'storefront-application:revision',
    };
    expect(Schema.is(CurrentStorefrontApplicationResponseSchema)(statement)).toBe(true);
    expect(
      Schema.is(CurrentStorefrontApplicationResponseSchema)({ ...statement, publicPublicationChannels: ['B2B'] }),
    ).toBe(false);
  });

  it('is relayed by the Assortment, Availability, Market, customer, Storefront API edge, Content, Channel Publication, Inventory and Merchandise modules only', () => {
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
        'availability',
        'commerce-market-catalog',
        'commerce-customer-context',
        'commerce-storefront-api',
        'content',
        'channel-publication',
        'inventory',
        'merchandise',
      ],
      relaysWorkloads: true,
      subject: 'identity',
      workloads: [
        'commerce.assortment.symmy-fixture-currentness',
        'commerce.customer-context.discovery-build-facts',
        'commerce.channel-publication.owner-reads',
      ],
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
