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
  readVerifiedGatewayRouteScope,
  RegisteredGatewayRouteScopeSchema,
  VerifiedGatewayPrincipalContextSchema,
  isTrustedSystemPrincipalContext,
  readVerifiedGatewayCompositionRevision,
  trustRepeatableReadPrincipalContext,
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

  suite.effect('resolves no scope from a read assertion until the read runtime had its time judged', () =>
    Effect.gen(function* unjudgedReadAssertion() {
      let loads = 0;
      let judged = false;
      const load = () =>
        Effect.sync(() => {
          loads += 1;
          return active;
        });
      const resolver = yield* makeOperationalScopeResolver({ load }, access('allowed'));
      const leased = trustRepeatableReadPrincipalContext(
        trustVerifiedGatewayPrincipalContext(principal, 'a'.repeat(64), undefined, {
          appId: 'pricing',
          buildMarker: 'pricing@1',
          principalId: '10000000-0000-4000-8000-000000000002',
        }),
        {
          admit: () =>
            Effect.sync(() => {
              judged = true;
            }),
          admitted: Effect.sync(() => judged),
        },
      );
      const resolve = resolver.resolve({ correlationId: 'c-1', legalEntityScope: 'required', principal: leased });
      expect(Schema.is(OperationAuthenticationRequired)(yield* Effect.flip(resolve))).toBe(true);
      expect(loads).toBe(0);
      judged = true;
      expect((yield* resolve).principalId).toBe(principal.principalId);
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

  suite.effect('binds agent API key admission to its audited issuing company, not the principal’s other roles', () => {
    const apiPrincipal = { ...principal, authMethod: 'api_key' as const };
    const record = {
      ...active,
      bindingIssuingLegalEntityId: principal.legalEntityId ?? null,
      bindingSubjectType: 'api_key',
      principalKind: 'agent',
    };
    const resolve = (
      persisted: Omit<typeof record, 'bindingIssuingLegalEntityId'> & { bindingIssuingLegalEntityId: string | null },
      target: typeof principal = apiPrincipal,
    ) =>
      makeOperationalScopeResolver({ load: () => Effect.succeed(persisted) }, access('allowed')).pipe(
        Effect.flatMap((resolver) =>
          resolver.resolve({ correlationId: 'agent-key-admission', legalEntityScope: 'optional', principal: target }),
        ),
      );
    return Effect.gen(function* companyAgentKeyAdmission() {
      yield* resolve(record);
      const wrongCompany = yield* Effect.flip(resolve({ ...record, bindingIssuingLegalEntityId: 'other-company' }));
      expect(Schema.is(OperationContextDenied)(wrongCompany)).toBe(true);
      const missingAudit = yield* Effect.flip(resolve({ ...record, bindingIssuingLegalEntityId: null }));
      expect(Schema.is(OperationContextDenied)(missingAudit)).toBe(true);
      const { legalEntityId: _company, ...tenantPrincipal } = apiPrincipal;
      const tenantContext = yield* Effect.flip(resolve(record, tenantPrincipal));
      expect(Schema.is(OperationContextDenied)(tenantContext)).toBe(true);
      // Native tenant-managed workloads retain their existing scope rules.
      yield* resolve({ ...record, bindingIssuingLegalEntityId: null, principalKind: 'service' }, tenantPrincipal);
    });
  });
});

it.layer(NodeCrypto.layer)('registered workload operation context', (suite) => {
  suite.effect(
    'derives the signed native Read company without inventing an Action or adding company to its system Principal',
    () =>
      Effect.gen(function* nativeReadScope() {
        const readAttempt = '60000000-0000-4000-8000-000000000002';
        const company = principal.legalEntityId;
        const system = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authContextRef: `job:integration.symmy.route-read:run:${readAttempt}`,
          authMethod: 'system',
          principalId: principal.principalId,
          tenantId: principal.tenantId,
        });
        const route = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
          legalEntityId: company,
          nativeReadReceiver: {
            bindingIncarnation: readAttempt,
            enrollmentLegalEntityId: company,
            originalPrincipalId: '60000000-0000-4000-8000-000000000003',
            originalWorkloadBindingIncarnation: '60000000-0000-4000-8000-000000000004',
            originalWorkloadKey: 'integration.symmy-poll',
            workloadKey: 'party.registry.source-read',
          },
          operations: [{ entrypointKey: 'party.registry.api.source-profile-export', schemaVersion: '1' }],
          principalId: principal.principalId,
          routeId: readAttempt,
          routeKey: 'adminCustomers',
          routeRevision: '1',
          sourceRouteId: readAttempt,
          sourceRouteRevision: '1',
          tenantId: principal.tenantId,
        });
        const verified = trustVerifiedGatewayPrincipalContext(
          system,
          'a'.repeat(64),
          undefined,
          undefined,
          undefined,
          route,
        );
        const resolver = yield* makeOperationalScopeResolver({ load: () => Effect.succeed(active) }, access('denied'));
        const scope = yield* resolver.resolve({
          correlationId: 'native-read-scope',
          legalEntityScope: 'required',
          principal: verified,
        });
        expect(verified.legalEntityId).toBeUndefined();
        expect(scope.legalEntityId).toBe(company);
        expect(isTrustedSystemPrincipalContext(scope)).toBe(true);
        expect(readVerifiedGatewayRouteScope(scope)).toEqual(route);
        expect(readVerifiedGatewayWorkload(scope)).toBeUndefined();
        expect(yield* decodeTrustedPrincipalContext(scope)).toBe(scope);
        expect(Schema.is(VerifiedGatewayPrincipalContextSchema)({ ...scope })).toBe(false);
        const actor = {
          appId: 'symmy-integration',
          buildMarker: 'symmy-build',
          principalId: '60000000-0000-4000-8000-000000000005',
        };
        const delegated = trustVerifiedGatewayPrincipalContext(
          system,
          'a'.repeat(64),
          undefined,
          actor,
          undefined,
          route,
        );
        const delegatedScope = yield* resolver.resolve({
          correlationId: 'delegated-native-read-scope',
          legalEntityScope: 'required',
          principal: delegated,
        });
        expect(readVerifiedGatewayActor(delegatedScope)).toEqual(actor);
        expect(readVerifiedGatewayRouteScope(delegatedScope)).toEqual(route);
        expect(isTrustedSystemPrincipalContext(delegatedScope)).toBe(true);
        const foreign = yield* makeOperationalScopeResolver(
          { load: () => Effect.succeed({ ...active, legalEntityTenantId: 'another-tenant' }) },
          access('allowed'),
        );
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              foreign.resolve({
                correlationId: 'foreign-native-read-company',
                legalEntityScope: 'required',
                principal: verified,
              }),
            ),
          ),
        ).toBe(true);
      }),
  );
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
