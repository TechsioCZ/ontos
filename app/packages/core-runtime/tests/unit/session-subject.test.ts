import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  AuthenticationNamespaceRegistrationSchema,
  ExternalAuthenticationSubjectSchema,
  TenantIdSchema,
} from '../../src/auth/external-identity-contracts.ts';
import { resolveSessionSubjectRead, SessionSubjectVerifier } from '../../src/auth/external-identity/session-subject.ts';
import { ExternalIdentityAdmission } from '../../src/auth/external-identity/resolve.ts';
import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistry,
  makeTrustedExternalSubjectAdmissionService,
  TrustedAdmissionObservation,
} from '../../src/auth/external-identity/verifier.ts';
import { makeReadTestHarness } from '../../src/testing/reads.ts';

const tenantId = TenantIdSchema.make('33333333-3333-4333-8333-333333333333');
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '11111111-1111-4111-8111-111111111111',
  authContextRef: 'key:resolver',
  authenticationNamespaceId: 'keys',
  authMethod: 'api_key',
  principalId: '22222222-2222-4222-8222-222222222222',
  tenantId,
});
const subject = Schema.decodeSync(ExternalAuthenticationSubjectSchema)({
  authenticationNamespaceId: 'test.realm',
  providerSubjectId: 'alice',
  subjectType: 'user',
});
const sessionRef = 'session:one';
const audience = 'test.resolve';
const registry = makeAuthenticationNamespaceRegistry([
  Schema.decodeSync(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: [audience],
    authenticationNamespaceId: subject.authenticationNamespaceId,
    provider: 'test-provider',
    requiresOperationAdmission: true,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user'],
    trustedAttesterPrincipalIds: [principal.principalId],
  }),
  Schema.decodeSync(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: [audience],
    authenticationNamespaceId: 'keys',
    provider: 'test-keys',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'service',
    subjectTypes: ['api_key'],
    trustedAttesterPrincipalIds: [],
  }),
]);
const request = {
  ...subject,
  audience,
  authContextRef: sessionRef,
  nonce: '44444444-4444-4444-8444-444444444444',
  operationRef: 'core.identity.resolve-session-subject',
  tenantId,
};
const proof = Effect.gen(function* proof() {
  const observedAt = yield* DateTime.now;
  const admission = yield* makeTrustedExternalSubjectAdmissionService({
    attesterPrincipalId: principal.principalId,
    maxAdmissionWindowMillis: 5000,
  })
    .admit(request)
    .pipe(
      Effect.provideService(AuthenticationNamespaceRegistry, registry),
      Effect.provideService(TrustedAdmissionObservation, {
        observeAuthentication: () => Effect.die('bound proof not allowed'),
        observeExternalSubject: () =>
          Effect.succeed({ ...request, expiresAt: DateTime.add(observedAt, { milliseconds: 5000 }), observedAt }),
      }),
    );
  return { admission, match: { expected: request, kind: 'subject' as const } };
});
const invocation = {
  input: { ...subject, sessionRef },
  principal,
  registration: resolveSessionSubjectRead,
  transport: { correlationId: 'exact-session' },
};
const options = {
  access: 'allowed' as const,
  executeOwnerQuery: () => Effect.die('Binding queried without admission'),
  operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-05T12:00:00.000Z')),
  ownerAuthorizationDecision: 'allowed' as const,
  scope: { ...principal, correlationId: 'exact-session' },
  selectedWorkloads: ['core.identity-resolver'],
};
it.layer(Layer.merge(NodeCrypto.layer, Layer.succeed(AuthenticationNamespaceRegistry, registry)))(
  'receiver-owned session resolution',
  (suite) => {
    suite.effect('rejects a proof that expired before consumption', () =>
      Effect.gen(function* expired() {
        const admission = yield* proof;
        yield* TestClock.adjust('6 seconds');
        const harness = yield* makeReadTestHarness({
          ...options,
          sessionSubjectVerifier: { registry, verify: () => Effect.succeed(admission) },
        });
        expect(yield* harness.runtime.runRead(invocation).pipe(Effect.flip)).toMatchObject({
          code: 'identity_invalid',
        });
        expect(harness.snapshot().ownerQueries).toEqual([]);
      }),
    );
    suite.effect('ignores ambient verifier and admission when no verifier was installed', () =>
      Effect.gen(function* missing() {
        const harness = yield* makeReadTestHarness(options);
        const admission = yield* proof;
        const failure = yield* harness.runtime.runRead(invocation).pipe(
          Effect.provideService(SessionSubjectVerifier, {
            registry,
            verify: () => Effect.die('ambient verifier ran'),
          }),
          Effect.provideService(ExternalIdentityAdmission, admission),
          Effect.flip,
        );
        expect(failure).toMatchObject({ code: 'identity_unavailable' });
        expect(harness.snapshot().ownerQueries).toEqual([]);
      }),
    );
    suite.effect('checks the exact session before any lookup and consumes proof only once', () =>
      Effect.gen(function* session() {
        const admission = yield* proof;
        const harness = yield* makeReadTestHarness({
          ...options,
          executeOwnerQuery: () => Effect.succeed([]),
          sessionSubjectVerifier: {
            registry,
            verify: (input) => {
              expect(input.principal).toEqual(principal);
              expect(input.subject).toEqual(subject);
              expect(input.tenantId).toBe(tenantId);
              return Effect.succeed(admission);
            },
          },
        });
        const swapped = yield* harness.runtime
          .runRead({ ...invocation, input: { ...subject, sessionRef: 'session:two' } })
          .pipe(Effect.flip);
        expect(swapped).toMatchObject({ code: 'identity_invalid' });
        expect(harness.snapshot().ownerQueries).toEqual([]);
        expect(yield* harness.runtime.runRead(invocation).pipe(Effect.flip)).toMatchObject({
          code: 'identity_not_found',
        });
        expect(yield* harness.runtime.runRead(invocation).pipe(Effect.flip)).toMatchObject({
          code: 'identity_invalid',
        });
        expect(harness.snapshot().ownerQueries).toHaveLength(1);
      }),
    );
    suite.effect('projects only a current binding after verification and rejects an invalid reference', () =>
      Effect.gen(function* current() {
        const row = {
          authBindingId: '55555555-5555-4555-8555-555555555555',
          authenticationNamespaceId: subject.authenticationNamespaceId,
          bindingRevision: 2,
          bindingStatus: 'active',
          createdByInvocationId: null,
          lastTransitionRef: null,
          principalId: '66666666-6666-4666-8666-666666666666',
          principalKind: 'human',
          principalStatus: 'active',
          provider: 'test-provider',
          providerSubjectId: subject.providerSubjectId,
          revokedAt: null,
          subjectType: 'user',
          tenantId,
          tenantStatus: 'active',
        };
        const harness = yield* makeReadTestHarness({
          ...options,
          executeOwnerQuery: () => Effect.succeed([row]),
          sessionSubjectVerifier: { registry, verify: () => proof },
        });
        expect(
          yield* harness.runtime.runRead({ ...invocation, input: { ...subject, sessionRef: '' } }).pipe(Effect.flip),
        ).toMatchObject({ code: 'read_input_invalid' });
        expect(harness.snapshot().ownerQueries).toHaveLength(0);
        expect(yield* harness.runtime.runRead(invocation)).toEqual({
          authBindingId: row.authBindingId,
          authenticationNamespaceId: row.authenticationNamespaceId,
          bindingRevision: 2,
          bindingStatus: 'active',
          outcome: 'RESOLVED',
          principalId: row.principalId,
          tenantId,
        });
      }),
    );
  },
);
