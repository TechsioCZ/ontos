import {
  IdentityTargetInvalidError,
  PrincipalBindingMissingError,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { Effect, Redacted, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ApiKeyProviderUnavailableError,
  ApiKeyStateInconsistentError,
  classifyPendingApiKeyCleanup,
} from '../../api/auth/api-key-service.ts';
import { makeIdentityLifecycleService } from '../../api/auth/identity-lifecycle.ts';
import {
  actionDefect,
  actionDomainFailure,
  actionSuccess,
  makeActionRuntimeDouble,
} from '../support/action-runtime-double.ts';
import { makeApiKeyServiceDouble, makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:identity-lifecycle-test',
  authenticationNamespaceId: 'test.staff.better-auth.v1',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
});
const issued = {
  createdAt: '2026-08-09T00:00:00.000Z',
  enabled: true,
  expiresAt: null,
  name: 'automation',
  providerKeyId: 'private-provider-key-id',
  secret: Redacted.make('ontos-secret'),
  start: 'onto',
};
const resolver = makePrincipalResolverDouble({
  loadApiKeyBindingForAdministration: () =>
    Effect.succeed({
      providerSubjectId: 'old-provider-key-id',
      status: 'active',
    }),
});
const pendingMetadata = (
  lifecycleOperationId: string,
  scope: {
    readonly issuerPrincipalId?: string;
    readonly tenantId?: string;
  } = {},
) =>
  JSON.stringify({
    issuerPrincipalId: scope.issuerPrincipalId ?? principal.principalId,
    lifecycleOperationId,
    ontosLifecycle: 'binding_pending_v1',
    tenantId: scope.tenantId ?? principal.tenantId,
  });

it.effect('compensates a failed Core bind and never exposes the provider key identifier', () =>
  Effect.gen(function* testProgram1() {
    const disabled: string[] = [];
    const bindFailure = new IdentityTargetInvalidError({
      code: 'identity_target_invalid',
      reason: 'The requested binding target is invalid',
    });
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([actionDomainFailure(bindFailure)]).runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: () => Effect.void,
        issue: () => Effect.succeed(issued),
        pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
        setEnabled: (keyId) => {
          disabled.push(keyId);
          return Effect.succeed({ ...issued, providerKeyId: keyId });
        },
      }),
      resolver,
    );

    const failure = yield* Effect.flip(
      service.issue({
        correlationId: 'correlation-1',
        idempotencyKey: 'issue-1',
        principal,
        requestHeaders: new Headers(),
      }),
    );
    expect(failure).toBe(bindFailure);
    expect(Predicate.isTagged(failure, 'IdentityTargetInvalidError')).toBe(true);
    expect(disabled).toEqual(['private-provider-key-id']);
  }),
);

it.effect('preserves resolver lifecycle failures instead of rewriting them as an outage', () =>
  Effect.gen(function* testProgram2() {
    const resolverFailure = new PrincipalBindingMissingError();
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([actionDefect('must not run')]).runtime,
      makeApiKeyServiceDouble(),
      makePrincipalResolverDouble({
        loadApiKeyBindingForAdministration: () => Effect.fail(resolverFailure),
      }),
    );

    const failure = yield* Effect.flip(
      service.setStatus({
        authBindingId: '00000000-0000-4000-8000-000000000005',
        correlationId: 'correlation-resolver-failure',
        expectedStatus: 'active',
        idempotencyKey: 'status-resolver-failure',
        newStatus: 'disabled',
        principal,
      }),
    );

    expect(failure).toBe(resolverFailure);
    expect(Predicate.isTagged(failure, 'PrincipalBindingMissingError')).toBe(true);
  }),
);

it.effect('preserves a typed Core status-transition failure before touching provider state', () =>
  Effect.gen(function* testProgram3() {
    const actionFailure = new IdentityTargetInvalidError({
      code: 'identity_target_invalid',
      reason: 'The requested status transition is invalid',
    });
    let providerCalls = 0;
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([actionDomainFailure(actionFailure)]).runtime,
      makeApiKeyServiceDouble({
        setEnabled: () => {
          providerCalls += 1;
          return Effect.succeed(issued);
        },
      }),
      resolver,
    );

    const failure = yield* Effect.flip(
      service.setStatus({
        authBindingId: '00000000-0000-4000-8000-000000000005',
        correlationId: 'correlation-core-failure',
        expectedStatus: 'active',
        idempotencyKey: 'status-core-failure',
        newStatus: 'disabled',
        principal,
      }),
    );

    expect(failure).toBe(actionFailure);
    expect(Predicate.isTagged(failure, 'IdentityTargetInvalidError')).toBe(true);
    expect(providerCalls).toBe(0);
  }),
);

it('reconciles only expired pending leases in the trusted tenant and issuer scope', () => {
  const nowEpochMillis = new Date('2026-08-09T12:00:00.000Z').getTime();
  const selected = classifyPendingApiKeyCleanup(
    [
      {
        createdAt: new Date(nowEpochMillis - 1000),
        metadata: pendingMetadata('same-operation'),
        providerKeyId: 'same-key',
      },
      {
        createdAt: new Date(nowEpochMillis - 1000),
        metadata: pendingMetadata('concurrent-operation'),
        providerKeyId: 'concurrent-key',
      },
      {
        createdAt: new Date(nowEpochMillis - 6 * 60 * 1000),
        metadata: pendingMetadata('abandoned-operation'),
        providerKeyId: 'abandoned-key',
      },
      {
        createdAt: new Date(nowEpochMillis - 6 * 60 * 1000),
        metadata: pendingMetadata('foreign-tenant', {
          tenantId: '00000000-0000-4000-8000-000000000099',
        }),
        providerKeyId: 'foreign-tenant-key',
      },
      {
        createdAt: new Date(nowEpochMillis - 6 * 60 * 1000),
        metadata: pendingMetadata('foreign-issuer', {
          issuerPrincipalId: '00000000-0000-4000-8000-000000000098',
        }),
        providerKeyId: 'foreign-issuer-key',
      },
    ],
    {
      issuerPrincipalId: principal.principalId,
      lifecycleOperationId: 'same-operation',
      nowEpochMillis,
      tenantId: principal.tenantId,
    },
  );

  expect(selected).toEqual(['abandoned-key']);
});

it.effect('returns a secret only after bind succeeds and strips the private provider key identifier', () =>
  Effect.gen(function* testProgram4() {
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([
        actionSuccess({
          authBindingId: '00000000-0000-4000-8000-000000000004',
          status: 'active',
        }),
      ]).runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: () => Effect.void,
        issue: () => Effect.succeed(issued),
        pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
        setEnabled: () => Effect.succeed(issued),
      }),
      resolver,
    );

    const result = yield* service.issue({
      correlationId: 'correlation-2',
      idempotencyKey: 'issue-2',
      principal,
      requestHeaders: new Headers(),
    });
    expect(Redacted.value(result.secret)).toBe('ontos-secret');
    expect(Object.hasOwn(result, 'providerKeyId')).toBe(false);
  }),
);

const oldBindingId = '00000000-0000-4000-8000-000000000005';
const replacementBinding = actionSuccess({ authBindingId: '00000000-0000-4000-8000-000000000004', status: 'active' });
const rotateInput = {
  correlationId: 'correlation-rotate',
  idempotencyKey: 'rotate-1',
  oldAuthBindingId: oldBindingId,
  principal,
  reason: 'Scheduled credential rotation',
  requestHeaders: new Headers(),
};

it.effect('installs the replacement and closes the old Core binding in one Action, then disables the old key', () =>
  Effect.gen(function* testProgram5() {
    const actionRuntime = makeActionRuntimeDouble([replacementBinding]);
    const disabled: string[] = [];
    const service = makeIdentityLifecycleService(
      actionRuntime.runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: () => Effect.void,
        issue: () => Effect.succeed(issued),
        pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
        setEnabled: (keyId, enabled) => {
          if (!enabled) {
            disabled.push(keyId);
          }
          return Effect.succeed({ ...issued, providerKeyId: keyId });
        },
      }),
      resolver,
    );

    const result = yield* service.rotate(rotateInput);

    expect(Redacted.value(result.secret)).toBe('ontos-secret');
    expect(result.cleanupPending).toBe(false);
    expect(actionRuntime.invocationCount()).toBe(1);
    expect(actionRuntime.payloads).toEqual([
      {
        providerSubjectId: 'private-provider-key-id',
        replaces: { authBindingId: oldBindingId, reason: 'Scheduled credential rotation' },
      },
    ]);
    expect(disabled).toEqual(['old-provider-key-id']);
  }),
);

it.effect('answers the new secret with cleanup debt when only the old provider key could not be disabled', () =>
  Effect.gen(function* testProgram6() {
    const providerUnavailable = new ApiKeyProviderUnavailableError({
      code: 'api_key_provider_unavailable',
      reason: 'The provider is unavailable',
    });
    const actionRuntime = makeActionRuntimeDouble([replacementBinding]);
    const service = makeIdentityLifecycleService(
      actionRuntime.runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: () => Effect.void,
        issue: () => Effect.succeed(issued),
        pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
        setEnabled: () => Effect.fail(providerUnavailable),
      }),
      resolver,
    );

    const result = yield* service.rotate(rotateInput);

    expect(Redacted.value(result.secret)).toBe('ontos-secret');
    expect(result.cleanupPending).toBe(true);
    expect(actionRuntime.invocationCount()).toBe(1);
  }),
);

it.effect('leaves the old key and binding untouched and disables the new key when the atomic Action fails', () =>
  Effect.gen(function* testProgram7() {
    const oldFailure = new IdentityTargetInvalidError({
      code: 'identity_target_invalid',
      reason: 'The old binding could not be closed',
    });
    const actionRuntime = makeActionRuntimeDouble([actionDomainFailure(oldFailure)]);
    const disabled: string[] = [];
    const service = makeIdentityLifecycleService(
      actionRuntime.runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: () => Effect.void,
        issue: () => Effect.succeed(issued),
        pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
        setEnabled: (keyId, enabled) => {
          if (!enabled) {
            disabled.push(keyId);
          }
          return Effect.succeed({ ...issued, providerKeyId: keyId });
        },
      }),
      resolver,
    );

    expect(yield* Effect.flip(service.rotate(rotateInput))).toBe(oldFailure);
    expect(actionRuntime.invocationCount()).toBe(1);
    expect(disabled).toEqual(['private-provider-key-id']);
  }),
);

it.effect('issues nothing when the binding to rotate out cannot be found', () =>
  Effect.gen(function* testProgram8() {
    let issueCalls = 0;
    const missing = new PrincipalBindingMissingError();
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([actionDefect('must not run')]).runtime,
      makeApiKeyServiceDouble({
        issue: () => {
          issueCalls += 1;
          return Effect.succeed(issued);
        },
        pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
      }),
      makePrincipalResolverDouble({ loadApiKeyBindingForAdministration: () => Effect.fail(missing) }),
    );

    expect(yield* Effect.flip(service.rotate(rotateInput))).toBe(missing);
    expect(issueCalls).toBe(0);
  }),
);

it.effect('issues nothing and answers a conflict when the binding to rotate out is no longer active', () =>
  Effect.gen(function* testProgramRevoked() {
    for (const status of ['revoked', 'disabled'] as const) {
      let issueCalls = 0;
      const actionRuntime = makeActionRuntimeDouble([actionDefect('must not run')]);
      const service = makeIdentityLifecycleService(
        actionRuntime.runtime,
        makeApiKeyServiceDouble({
          issue: () => {
            issueCalls += 1;
            return Effect.succeed(issued);
          },
          pendingCleanup: () => Effect.succeed({ hasMore: false, providerKeyIds: [] }),
        }),
        makePrincipalResolverDouble({
          loadApiKeyBindingForAdministration: () =>
            Effect.succeed({ providerSubjectId: 'old-provider-key-id', status }),
        }),
      );

      const failure = yield* Effect.flip(service.rotate(rotateInput));
      expect(failure).toMatchObject({ _tag: 'IdentityLifecycleConflictError', code: 'identity_lifecycle_conflict' });
      expect(issueCalls).toBe(0);
      expect(actionRuntime.invocationCount()).toBe(0);
    }
  }),
);

it.effect('cleans one bounded pending batch and requires a retry before issuing another key', () =>
  Effect.gen(function* testProgram9() {
    const disabled: string[] = [];
    let issueCalls = 0;
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([actionDefect('must not bind')]).runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: () => Effect.void,
        issue: () => {
          issueCalls += 1;
          return Effect.succeed(issued);
        },
        pendingCleanup: () =>
          Effect.succeed({
            hasMore: true,
            providerKeyIds: ['bounded-orphan'],
          }),
        setEnabled: (keyId, enabled) => {
          if (!enabled) {
            disabled.push(keyId);
          }
          return Effect.succeed({ ...issued, providerKeyId: keyId });
        },
      }),
      makePrincipalResolverDouble({
        resolveBetterAuthApiKey: () => Effect.fail(new PrincipalBindingMissingError()),
      }),
    );

    const failure = yield* Effect.flip(
      service.issue({
        correlationId: 'correlation-bounded-cleanup',
        idempotencyKey: 'bounded-cleanup',
        principal,
        requestHeaders: new Headers(),
      }),
    );

    expect(Predicate.isTagged(failure, 'IdentityLifecycleOperationError')).toBe(true);
    expect(disabled).toEqual(['bounded-orphan']);
    expect(issueCalls).toBe(0);
  }),
);

it.effect('retries provider cleanup without repeating an already committed Core transition', () =>
  Effect.gen(function* testProgram10() {
    const actionRuntime = makeActionRuntimeDouble([actionDefect(new Error('must not run'))]);
    const service = makeIdentityLifecycleService(
      actionRuntime.runtime,
      makeApiKeyServiceDouble({
        metadata: () => Effect.succeed({ ...issued, enabled: false }),
        setEnabled: () => Effect.succeed({ ...issued, enabled: false }),
      }),
      makePrincipalResolverDouble({
        loadApiKeyBindingForAdministration: () =>
          Effect.succeed({
            providerSubjectId: 'old-provider-key-id',
            status: 'revoked',
          }),
      }),
    );

    const result = yield* service.setStatus({
      authBindingId: '00000000-0000-4000-8000-000000000005',
      correlationId: 'correlation-5',
      expectedStatus: 'active',
      idempotencyKey: 'revoke-retry',
      newStatus: 'revoked',
      principal,
      reason: 'Retry provider cleanup',
    });
    expect(result.cleanupPending).toBe(false);
    expect(actionRuntime.invocationCount()).toBe(0);
  }),
);

it.effect('preserves provider metadata failure after a safe Core disable instead of fabricating state', () =>
  Effect.gen(function* testProgram11() {
    const metadataFailure = new ApiKeyStateInconsistentError({
      code: 'api_key_state_inconsistent',
      reason: 'The provider key row is missing',
    });
    const actionRuntime = makeActionRuntimeDouble([actionSuccess({ previousStatus: 'active', status: 'disabled' })]);
    const service = makeIdentityLifecycleService(
      actionRuntime.runtime,
      makeApiKeyServiceDouble({
        metadata: () => Effect.fail(metadataFailure),
        setEnabled: () =>
          Effect.fail(
            new ApiKeyProviderUnavailableError({
              code: 'api_key_provider_unavailable',
              reason: 'The provider is unavailable',
            }),
          ),
      }),
      resolver,
    );

    const failure = yield* Effect.flip(
      service.setStatus({
        authBindingId: '00000000-0000-4000-8000-000000000005',
        correlationId: 'correlation-provider-metadata-failure',
        expectedStatus: 'active',
        idempotencyKey: 'disable-provider-metadata-failure',
        newStatus: 'disabled',
        principal,
        reason: 'Disable a missing provider key',
      }),
    );

    expect(failure).toBe(metadataFailure);
    expect(actionRuntime.invocationCount()).toBe(1);
  }),
);

it.effect('reconciles a provider key left pending by failed bind compensation before retrying issue', () =>
  Effect.gen(function* testProgram12() {
    const disabled: string[] = [];
    const cleared: string[] = [];
    const service = makeIdentityLifecycleService(
      makeActionRuntimeDouble([
        actionSuccess({
          authBindingId: '00000000-0000-4000-8000-000000000004',
          status: 'active',
        }),
      ]).runtime,
      makeApiKeyServiceDouble({
        clearPendingCleanup: (keyId) => {
          cleared.push(keyId);
          return Effect.void;
        },
        issue: () => Effect.succeed(issued),
        pendingCleanup: () =>
          Effect.succeed({
            hasMore: false,
            providerKeyIds: ['orphan-provider-key-id'],
          }),
        setEnabled: (keyId, enabled) => {
          if (!enabled) {
            disabled.push(keyId);
          }
          return Effect.succeed({ ...issued, providerKeyId: keyId });
        },
      }),
      makePrincipalResolverDouble({
        resolveBetterAuthApiKey: () => Effect.fail(new PrincipalBindingMissingError()),
      }),
    );

    const result = yield* service.issue({
      correlationId: 'correlation-6',
      idempotencyKey: 'issue-retry',
      principal,
      requestHeaders: new Headers(),
    });

    expect(Redacted.value(result.secret)).toBe('ontos-secret');
    expect(disabled).toEqual(['orphan-provider-key-id']);
    expect(cleared).toEqual(['orphan-provider-key-id', 'private-provider-key-id']);
  }),
);
