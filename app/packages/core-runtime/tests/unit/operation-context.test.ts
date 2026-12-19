import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { supportRecoveryPrincipalContextResolverFromRepository } from '../../src/auth/support-recovery-principal-context.ts';
import {
  decodeTrustedPrincipalContext,
  isVerifiedGatewayPrincipalContext,
  isTrustedSupportRecoveryPrincipalContext,
  readVerifiedGatewayActor,
  readVerifiedGatewayWorkload,
  VerifiedGatewayPrincipalContextSchema,
  isTrustedSystemPrincipalContext,
  readVerifiedGatewayCompositionRevision,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import { systemPrincipalContextResolverFromRepository } from '../../src/auth/system-principal-context.ts';
import { registerSystemWorkload } from '../../src/auth/system-workload-registration.ts';
import { recordSupportImpersonationAction } from '../../src/modules/actions/record-support-impersonation.action.ts';
import { makeOperationalScopeResolver } from '../../src/operations/context.ts';
import { makeTestOperationalScopeAccess } from '../../src/testing/access-gate.ts';
import {
  OperationAuthenticationRequired,
  OperationContextDenied,
  OperationContextUnavailable,
} from '../../src/operations/errors.ts';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000004',
  authContextRef: 'opaque-session-reference',
  authMethod: 'session',
  legalEntityId: '00000000-0000-4000-8000-000000000002',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
});
const active = {
  bindingAuthenticationNamespaceId: null,
  bindingPrincipalId: principal.principalId,
  bindingRevokedAt: null,
  bindingStatus: 'active',
  bindingTenantId: principal.tenantId,
  legalEntityStatus: 'active',
  legalEntityTenantId: principal.tenantId,
  principalStatus: 'active',
  principalTenantId: principal.tenantId,
  tenantStatus: 'active',
};
const access = (decision: 'allowed' | 'denied' | 'unavailable') => makeTestOperationalScopeAccess({ decision });
const InactiveContextError = Schema.Union([OperationAuthenticationRequired, OperationContextDenied]);

it.layer(NodeCrypto.layer)('operation context', (suite) => {
  suite.effect(
    'classifies required, optional, denied, unavailable, and valid scope and runs forbidden in the tenant context',
    () =>
      Effect.gen(function* scopeClassification() {
        const repository = { load: () => Effect.succeed(active) };
        const allowed = yield* makeOperationalScopeResolver(repository, access('allowed'));
        const valid = yield* allowed.resolve({
          correlationId: 'c-1',
          legalEntityScope: 'required',
          principal,
        });
        const { legalEntityId: _legalEntityId, ...principalWithoutLegalEntity } = principal;
        const missing = yield* Effect.flip(
          allowed.resolve({
            correlationId: 'c-1',
            legalEntityScope: 'required',
            principal: principalWithoutLegalEntity,
          }),
        );
        // A tenant-scoped operation runs in the tenant context whatever company the caller selected.
        const forbidden = yield* allowed.resolve({
          correlationId: 'c-1',
          legalEntityScope: 'forbidden',
          principal,
        });
        const denied = yield* Effect.flip(
          (yield* makeOperationalScopeResolver(repository, access('denied'))).resolve({
            correlationId: 'c-1',
            legalEntityScope: 'optional',
            principal,
          }),
        );
        const unavailable = yield* Effect.flip(
          (yield* makeOperationalScopeResolver(repository, access('unavailable'))).resolve({
            correlationId: 'c-1',
            legalEntityScope: 'optional',
            principal,
          }),
        );

        expect(Object.isFrozen(valid)).toBe(true);
        expect(Schema.is(OperationContextDenied)(missing)).toBe(true);
        expect(forbidden.legalEntityId).toBeUndefined();
        expect(forbidden.tenantId).toBe(principal.tenantId);
        expect(Schema.is(OperationContextDenied)(denied)).toBe(true);
        expect(Schema.is(OperationContextUnavailable)(unavailable)).toBe(true);
      }),
  );

  suite.effect('runs only company-free operations under a Tenant-context-only principal', () =>
    Effect.gen(function* tenantContextOnly() {
      const resolver = yield* makeOperationalScopeResolver({ load: () => Effect.succeed(active) }, access('allowed'));
      const { legalEntityId, ...tenantPrincipal } = principal;
      const restricted = { ...tenantPrincipal, tenantContextOnly: true as const };
      const resolve = (legalEntityScope: 'forbidden' | 'optional' | 'required') =>
        resolver.resolve({ correlationId: 'c-1', legalEntityScope, principal: restricted });

      expect((yield* resolve('forbidden')).tenantId).toBe(principal.tenantId);
      for (const legalEntityScope of ['optional', 'required'] as const) {
        expect(Schema.is(OperationContextDenied)(yield* Effect.flip(resolve(legalEntityScope)))).toBe(true);
      }
      const named = yield* Effect.exit(
        Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({ ...restricted, legalEntityId }),
      );
      expect(Exit.isFailure(named)).toBe(true);
    }),
  );

  suite.effect('runs only the named Action under a Tenant-context-only principal that names one', () =>
    Effect.gen(function* tenantContextOnlyAction() {
      const resolver = yield* makeOperationalScopeResolver({ load: () => Effect.succeed(active) }, access('allowed'));
      const { legalEntityId: _selected, ...tenantPrincipal } = principal;
      const named = 'communications.core.record-owner-execution-evidence';
      const bound = { ...tenantPrincipal, tenantActionKey: named, tenantContextOnly: true as const };
      const base = { correlationId: 'c-1', legalEntityScope: 'forbidden' as const, principal: bound };
      const resolve = (operationKey: string) => resolver.resolve({ ...base, operationKey });

      expect((yield* resolve(named)).tenantId).toBe(principal.tenantId);
      // Another company-free Action, a lookalike key, and an operation that names no Action key (a Read) are each
      // refused: the assertion authorizes the one Action it was issued for.
      for (const other of ['communications.core.get-language-policy', `${named}.v2`]) {
        expect(Schema.is(OperationContextDenied)(yield* Effect.flip(resolve(other)))).toBe(true);
      }
      expect(Schema.is(OperationContextDenied)(yield* Effect.flip(resolver.resolve(base)))).toBe(true);
      const unrestricted = yield* Effect.exit(
        Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({ ...tenantPrincipal, tenantActionKey: named }),
      );
      expect(Exit.isFailure(unrestricted)).toBe(true);
    }),
  );

  suite.effect('rejects stale tenant, principal, revoked auth binding, and cross-tenant entity records', () =>
    Effect.gen(function* staleContextRecords() {
      const records = [
        { ...active, tenantStatus: 'suspended' },
        { ...active, principalStatus: 'disabled' },
        {
          ...active,
          bindingRevokedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
        },
        { ...active, bindingTenantId: '00000000-0000-4000-8000-000000000099' },
        {
          ...active,
          legalEntityTenantId: '00000000-0000-4000-8000-000000000099',
        },
      ];
      const errors = yield* Effect.forEach(
        records,
        (record) =>
          makeOperationalScopeResolver({ load: () => Effect.succeed(record) }, access('allowed')).pipe(
            Effect.flatMap((resolver) =>
              Effect.flip(
                resolver.resolve({
                  correlationId: 'c-1',
                  legalEntityScope: 'required',
                  principal,
                }),
              ),
            ),
          ),
        { concurrency: 1 },
      );
      for (const error of errors) {
        expect(Schema.is(InactiveContextError)(error)).toBe(true);
      }
    }),
  );

  suite.effect('preserves resolver-issued system provenance across operational scope construction', () =>
    Effect.gen(function* systemProvenance() {
      const systemContext = yield* systemPrincipalContextResolverFromRepository({
        load: () =>
          Effect.succeed({
            kind: 'system' as const,
            principalStatus: 'active' as const,
            tenantStatus: 'active' as const,
          }).pipe(Effect.asSome),
        loadEnrolled: () => Effect.succeed([{ principalId: principal.principalId }]),
      }).resolveEnrolled({
        registration: registerSystemWorkload({
          jobKey: 'operation-scope-test',
        }),
        runReference: 'run-1',
        tenantId: principal.tenantId,
      });
      const resolver = yield* makeOperationalScopeResolver(
        {
          load: () =>
            Effect.succeed({
              ...active,
              bindingPrincipalId: null,
              bindingStatus: null,
              bindingTenantId: null,
              legalEntityStatus: null,
              legalEntityTenantId: null,
            }),
        },
        access('allowed'),
      );

      const scope = yield* resolver.resolve({
        correlationId: 'system-correlation',
        legalEntityScope: 'forbidden',
        principal: systemContext,
      });

      expect(scope.authMethod).toBe('system');
      expect(scope.correlationId).toBe('system-correlation');
      const decoded = yield* decodeTrustedPrincipalContext(scope);
      expect(decoded.authMethod).toBe('system');
      expect(decoded.principalId).toBe(scope.principalId);
      const untrusted = yield* Effect.exit(decodeTrustedPrincipalContext({ ...scope }));
      expect(Exit.isFailure(untrusted)).toBe(true);
    }),
  );

  suite.effect('preserves verified Storefront scope through persisted tenant and legal-entity checks', () =>
    Effect.gen(function* verifiedStorefrontScope() {
      const storefrontPrincipal = trustVerifiedGatewayPrincipalContext(
        {
          ...principal,
          trustedStorefrontId: 'storefront-tenant-a-b2b',
        },
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      );
      const resolver = yield* makeOperationalScopeResolver({ load: () => Effect.succeed(active) }, access('allowed'));

      const resolved = yield* resolver.resolve({
        correlationId: 'storefront-scope',
        legalEntityScope: 'required',
        principal: storefrontPrincipal,
      });

      expect(resolved.trustedStorefrontId).toBe('storefront-tenant-a-b2b');
      expect(isVerifiedGatewayPrincipalContext(resolved)).toBe(true);
      expect(Object.isFrozen(storefrontPrincipal)).toBe(true);
      expect(Object.isFrozen(resolved)).toBe(true);
      expect(readVerifiedGatewayCompositionRevision(resolved)).toBe(
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      );
      expect(readVerifiedGatewayCompositionRevision({ ...resolved })).toBeUndefined();
      expect(Exit.isFailure(yield* Effect.exit(decodeTrustedPrincipalContext({ ...resolved })))).toBe(true);
    }),
  );

  suite.effect('keeps the calling module of a delegated principal through operational scope resolution', () =>
    Effect.gen(function* delegatedActorScope() {
      const actor = {
        appId: 'commerce-order',
        buildMarker: 'commerce-order-build',
        principalId: '00000000-0000-4000-8000-000000000009',
      };
      const delegated = trustVerifiedGatewayPrincipalContext(
        principal,
        'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        undefined,
        actor,
      );
      const resolver = yield* makeOperationalScopeResolver({ load: () => Effect.succeed(active) }, access('allowed'));

      const resolved = yield* resolver.resolve({
        correlationId: 'delegated-scope',
        legalEntityScope: 'required',
        principal: delegated,
      });

      expect(readVerifiedGatewayActor(resolved)).toEqual(actor);
      expect(readVerifiedGatewayActor({ ...resolved })).toBeUndefined();
    }),
  );

  suite.effect('permits only a resolver-branded support-stop recovery through inactive historical scope', () =>
    Effect.gen(function* supportRecovery() {
      const recoveryPrincipal = yield* supportRecoveryPrincipalContextResolverFromRepository({
        load: () =>
          Effect.succeed({
            bindingPrincipalId: principal.principalId,
            bindingTenantId: principal.tenantId,
            principalKind: 'human' as const,
            principalTenantId: principal.tenantId,
            tenantId: principal.tenantId,
          }).pipe(Effect.asSome),
      }).resolveStoppedImpersonation({
        originalAuthBindingId: principal.authBindingId ?? '00000000-0000-0000-0000-000000000004',
        originalPrincipalId: principal.principalId,
        originalSessionId: 'expired-original-session',
        tenantId: principal.tenantId,
      });
      const resolver = yield* makeOperationalScopeResolver(
        {
          load: () =>
            Effect.succeed({
              ...active,
              bindingRevokedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-08-09T00:00:00.000Z')),
              bindingStatus: 'revoked',
              principalStatus: 'disabled',
              tenantStatus: 'suspended',
            }),
        },
        access('allowed'),
      );

      const scope = yield* resolver.resolve({
        correlationId: 'support-recovery',
        legalEntityScope: 'optional',
        principal: recoveryPrincipal,
      });

      expect(isTrustedSupportRecoveryPrincipalContext(scope, recordSupportImpersonationAction)).toBe(true);
      expect(isTrustedSupportRecoveryPrincipalContext(scope, {})).toBe(false);
      expect(isTrustedSupportRecoveryPrincipalContext({ ...scope })).toBe(false);
    }),
  );
});

it.layer(NodeCrypto.layer)('registered workload operation context', (suite) => {
  suite.effect('derives a registered workload company scope while retaining a tenant-local system Principal', () =>
    Effect.gen(function* registeredWorkloadScope() {
      const runReference = '60000000-0000-4000-8000-000000000002';
      const company = '00000000-0000-4000-8000-000000000002';
      const system = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authContextRef: `job:source-import:run:${runReference}`,
        authMethod: 'system',
        principalId: principal.principalId,
        tenantId: principal.tenantId,
      });
      const verified = trustVerifiedGatewayPrincipalContext(system, 'a'.repeat(64), undefined, undefined, {
        admissionInvocationId: runReference,
        bindingIncarnation: runReference,
        declarationKey: 'inventory.position.write',
        entrypointKey: 'test.operation.read',
        jobKey: 'source-import',
        legalEntityId: company,
        legalEntityScope: 'required',
        originalOwnerBindingIncarnation: '60000000-0000-4000-8000-000000000005',
        originalPrincipalId: principal.principalId,
        originalWorkloadBindingIncarnation: runReference,
        originalWorkloadKey: 'integration.source-admit',
        runReference,
        schemaVersion: '1',
        sourceAppId: 'source-import',
        sourceBuildMarker: 'source-build',
        sourceMode: 'worker',
        workloadKey: 'inventory.position.source-import',
      });
      const resolver = yield* makeOperationalScopeResolver({ load: () => Effect.succeed(active) }, access('denied'));
      const scope = yield* resolver.resolve({
        correlationId: 'registered-workload-scope',
        legalEntityScope: 'required',
        principal: verified,
      });
      expect(system.legalEntityId).toBeUndefined();
      expect(verified.legalEntityId).toBeUndefined();
      expect(scope.legalEntityId).toBe(company);
      expect(isTrustedSystemPrincipalContext(scope)).toBe(true);
      expect(readVerifiedGatewayWorkload(scope)?.legalEntityId).toBe(company);
      expect(Schema.is(VerifiedGatewayPrincipalContextSchema)(scope)).toBe(true);
      expect(yield* decodeTrustedPrincipalContext(scope)).toBe(scope);
      expect(yield* Effect.flip(decodeTrustedPrincipalContext({ ...scope }))).toBeDefined();
      expect(Schema.is(VerifiedGatewayPrincipalContextSchema)({ ...scope })).toBe(false);
      expect(isTrustedSystemPrincipalContext({ ...scope })).toBe(false);
      const other = yield* makeOperationalScopeResolver(
        { load: () => Effect.succeed({ ...active, legalEntityTenantId: 'another-tenant' }) },
        access('allowed'),
      );
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            other.resolve({ correlationId: 'foreign-company', legalEntityScope: 'required', principal: verified }),
          ),
        ),
      ).toBe(true);
    }),
  );
});
