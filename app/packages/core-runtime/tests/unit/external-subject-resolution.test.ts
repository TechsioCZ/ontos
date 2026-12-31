import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  AuthenticationNamespaceRegistrationSchema,
  ExternalAuthenticationSubjectSchema,
  TenantIdSchema,
} from '../../src/auth/external-identity-contracts.ts';
import { GrantedProvisioningNamespaces } from '../../src/auth/external-identity/namespace-authority.ts';
import { readPrincipalBinding, resolveExternalSubjectRead } from '../../src/auth/external-identity/read.ts';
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
  authContextRef: 'key:provider',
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
const bob = Schema.decodeSync(ExternalAuthenticationSubjectSchema)({ ...subject, providerSubjectId: 'bob' });
const audience = 'test.resolve';
/** The test clock never moves from here. */
const observedAt = DateTime.makeUnsafe(0);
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

const current = {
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

/** The provider's answer for `admitted`, which names the subject and never a binding. */
const admissionFor = Effect.fn(function* admissionFor(admitted: typeof subject) {
  const expected = {
    ...admitted,
    audience,
    authContextRef: 'session:one',
    nonce: '44444444-4444-4444-8444-444444444444',
    operationRef: '77777777-7777-4777-8777-777777777777',
    tenantId,
  };
  const admission = yield* makeTrustedExternalSubjectAdmissionService({
    attesterPrincipalId: principal.principalId,
    maxAdmissionWindowMillis: 5000,
  })
    .admit(expected)
    .pipe(
      Effect.provideService(AuthenticationNamespaceRegistry, registry),
      Effect.provideService(TrustedAdmissionObservation, {
        observeAuthentication: () => Effect.die('A subject proof names no binding'),
        observeExternalSubject: () =>
          Effect.succeed({ ...expected, expiresAt: DateTime.add(observedAt, { milliseconds: 5000 }), observedAt }),
      }),
    );
  return { admission, match: { expected, kind: 'subject' as const } };
});

const resolveWith = Effect.fn(
  function* resolveWith(
    rows: readonly object[],
    options: { readonly admitted?: typeof subject; readonly granted?: readonly string[] } = {},
  ) {
    const harness = yield* makeReadTestHarness({
      access: 'allowed',
      executeOwnerQuery: () => Effect.succeed(rows),
      operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-05T12:00:00.000Z')),
      ownerAuthorizationDecision: 'allowed',
      scope: { ...principal, correlationId: 'one-subject' },
      selectedWorkloads: ['core.identity-provider'],
    });
    const admission = yield* admissionFor(options.admitted ?? subject);
    const run = harness.runtime
      .runRead({
        input: subject,
        principal,
        registration: resolveExternalSubjectRead,
        transport: { correlationId: 'one-subject' },
      })
      .pipe(
        Effect.provideService(ExternalIdentityAdmission, admission),
        Effect.provideService(GrantedProvisioningNamespaces, {
          authenticationNamespaceIds: options.granted ?? [subject.authenticationNamespaceId],
        }),
      );
    return { ownerQueries: () => harness.snapshot().ownerQueries.length, run };
  },
  Effect.provideService(AuthenticationNamespaceRegistry, registry),
);

it.layer(NodeCrypto.layer)('external subject resolution', (suite) => {
  // The resolve Read alone now admits a workload that formerly had to pass both.
  suite('keeps one workload rule for the binding Read and the resolve Read', () => {
    for (const { descriptor } of [readPrincipalBinding, resolveExternalSubjectRead]) {
      expect(descriptor.accessWorkload?.workloads).toEqual(['core.identity-provider']);
      expect(descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
      expect(descriptor.legalEntityScope).toBe('forbidden');
      expect(descriptor.policies).toEqual([]);
    }
  });

  suite.effect('decides an admitted subject from one binding statement and consumes the proof once', () =>
    Effect.gen(function* oneStatement() {
      const { ownerQueries, run } = yield* resolveWith([current]);
      expect(yield* run.pipe(Effect.provideService(AuthenticationNamespaceRegistry, registry))).toEqual({
        authBindingId: current.authBindingId,
        authenticationNamespaceId: current.authenticationNamespaceId,
        bindingRevision: 2,
        bindingStatus: 'active',
        outcome: 'RESOLVED',
        principalId: current.principalId,
        tenantId,
      });
      expect(ownerQueries()).toBe(1);
      expect(
        yield* run.pipe(Effect.provideService(AuthenticationNamespaceRegistry, registry), Effect.flip),
      ).toMatchObject({ code: 'identity_invalid' });
      expect(ownerQueries()).toBe(1);
    }),
  );

  suite.effect('refuses every binding that is not the current one of the admitted subject', () =>
    Effect.gen(function* refusedBindings() {
      for (const [code, rows] of [
        ['identity_not_found', []],
        ['identity_unusable', [{ ...current, bindingStatus: 'revoked' }]],
        ['identity_unusable', [{ ...current, bindingStatus: 'disabled' }]],
        ['identity_unusable', [{ ...current, bindingStatus: 'pending' }]],
        ['identity_unusable', [{ ...current, principalStatus: 'disabled' }]],
        ['identity_unusable', [{ ...current, tenantStatus: 'suspended' }]],
        ['identity_ineligible', [{ ...current, provider: 'other-provider' }]],
        ['identity_ineligible', [{ ...current, principalKind: 'service' }]],
        ['identity_invalid', [{ ...current, tenantId: '88888888-8888-4888-8888-888888888888' }]],
        ['identity_invalid', [{ ...current, providerSubjectId: 'bob' }]],
        ['identity_conflict', [current, current]],
      ] as const) {
        const { ownerQueries, run } = yield* resolveWith(rows);
        expect(
          yield* run.pipe(Effect.provideService(AuthenticationNamespaceRegistry, registry), Effect.flip),
        ).toMatchObject({ code });
        expect(ownerQueries()).toBe(1);
      }
    }),
  );

  suite.effect('never looks a binding up for another subject or an ungranted namespace', () =>
    Effect.gen(function* refusedBeforeLookup() {
      for (const [code, options] of [
        ['identity_invalid', { admitted: bob }],
        ['identity_forbidden', { granted: [] }],
      ] as const) {
        const { ownerQueries, run } = yield* resolveWith([current], options);
        expect(
          yield* run.pipe(Effect.provideService(AuthenticationNamespaceRegistry, registry), Effect.flip),
        ).toMatchObject({ code });
        expect(ownerQueries()).toBe(0);
      }
    }),
  );
});
