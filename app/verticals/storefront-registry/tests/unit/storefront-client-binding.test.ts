import { PersistenceFailure, ReadPermissionDenied } from '@app/core-runtime';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  CurrentStorefrontClientBindingRequestSchema,
  CurrentStorefrontClientBindingResponseSchema,
} from '@app/storefront-registry-contracts/current-storefront-client-binding';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Match, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import apiRuntime from '../../api/index.ts';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { ConfigureStorefrontClientBindingPayloadSchema } from '../../shared/storefront-client-binding.ts';
import { StorefrontClientBindingRevisionConflict } from '../../shared/storefront-client-binding-conflict.ts';
import { configureStorefrontClientBindingAction } from '../../src/actions/configure-storefront-client-binding.action.ts';
import {
  handleCurrentStorefrontClientBinding,
  currentStorefrontClientBindingRead,
} from '../../src/api/current-storefront-client-binding.read.ts';
import { storefrontClientBindingPersistence } from '../../src/persistence/storefront-client-binding-persistence.ts';
import type { StorefrontClientBindingPersistence } from '../../src/persistence/storefront-client-binding-persistence.ts';
import {
  configureStorefrontClientBindingActionProblem,
  mapConfigureStorefrontClientBindingActionProblem,
} from '../../api/configure-storefront-client-binding-action-problems.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const scope = { authMethod: 'system' as const, correlationId: 'client-binding-unit', principalId, tenantId };
const input = Schema.decodeSync(CurrentStorefrontClientBindingRequestSchema)({
  principalRef: { principalId, tenantId },
  requestedChannel: 'B2C',
  storefrontAppId: 'shop-cz',
});
const command = Schema.decodeSync(ConfigureStorefrontClientBindingPayloadSchema)({
  allowedChannels: ['B2C'],
  effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00.000Z' },
  expectedRevision: 0,
  principalRef: input.principalRef,
  reason: 'Connect the explicitly selected Core Principal.',
  status: 'ACTIVE',
  storefrontApplicationRef: {
    moduleId: 'commerce.storefront-registry',
    resourceId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'commerce.storefront-registry.storefront-application',
    tenantId,
  },
});
const context = (services: StorefrontClientBindingPersistence) => ({
  readKey: 'commerce.storefront-registry.api.current-storefront-client-binding',
  scope,
  services: { ...services, guestAdmitted: false },
});
const unexpected = () => Effect.die('Unexpected binding owner call');
const services: StorefrontClientBindingPersistence = { configure: unexpected, current: unexpected };

// Routine answers below are explicit doubles. SQL isolation, revocation and races are tested in the PostgreSQL suite.
describe('Storefront client binding owner boundaries', () => {
  it('assembles the native API with both generated protected routes', () => {
    expect(apiRuntime.api.groups.currentStorefrontClientBinding.endpoints.execute.path).toBe(
      '/reads/current-storefront-client-binding',
    );
    expect(apiRuntime.api.groups.configureStorefrontClientBindingAction.endpoints.execute.path).toBe(
      '/storefront-registry/actions/configure-storefront-client-binding',
    );
  });

  it('requires explicit revision, exact tenant-qualified references, bounded channels and valid intervals', () => {
    for (const invalid of [
      { ...command, expectedRevision: -1 },
      { ...command, allowedChannels: ['B2C', 'B2C'] },
      { ...command, principalRef: { ...input.principalRef, tenantId: '44444444-4444-4444-8444-444444444444' } },
      {
        ...command,
        effectiveInterval: { effectiveFrom: '2026-02-01T00:00:00.000Z', effectiveTo: '2026-01-01T00:00:00.000Z' },
      },
    ]) {
      expect(() => Schema.decodeUnknownSync(ConfigureStorefrontClientBindingPayloadSchema)(invalid)).toThrow();
    }
    expect(configureStorefrontClientBindingAction.descriptor.idempotency).toBe('required');
    expect(configureStorefrontClientBindingAction.descriptor.entrypoint.authorization.kind).toBe('protected');
    expect(currentStorefrontClientBindingRead.descriptor.entrypoint.authorization.kind).toBe('protected');
  });

  it.effect('rejects a foreign Tenant before calling binding persistence', () =>
    Effect.gen(function* rejectForeignTenant() {
      const failure = yield* handleCurrentStorefrontClientBinding(
        {
          ...input,
          principalRef: { ...input.principalRef, tenantId: '44444444-4444-4444-8444-444444444444' },
        },
        context(services),
      ).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(ReadPermissionDenied);
    }),
  );

  it.effect('limits the pre-seal OAuth lookup to the admitted client’s own B2C binding', () =>
    Effect.gen(function* oauthBindingAdmission() {
      const oauthScope = {
        ...scope,
        authBindingId: '55555555-5555-4555-8555-555555555555',
        authContextRef: 'better-auth-oauth-client:unit-fixture',
        authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'oauth_client' as const,
      };
      const sealed = trustVerifiedGatewayPrincipalContext(oauthScope, 'c'.repeat(64));
      const base = context(services);
      let lookups = 0;
      const admitted = {
        ...base,
        scope: sealed,
        services: {
          current: () =>
            Effect.sync(() => {
              lookups += 1;
              return { outcome: 'NOT_CURRENT' as const };
            }),
          guestAdmitted: true,
        },
      };
      for (const [invalidRequest, invalidContext] of [
        [input, { ...admitted, scope: { ...sealed } }],
        [input, { ...base, scope: sealed }],
        [{ ...input, requestedChannel: 'B2B' }, admitted],
        [
          { ...input, principalRef: { ...input.principalRef, principalId: '33333333-3333-4333-8333-333333333333' } },
          admitted,
        ],
      ] satisfies readonly (readonly [
        Parameters<typeof handleCurrentStorefrontClientBinding>[0],
        Parameters<typeof handleCurrentStorefrontClientBinding>[1],
      ])[]) {
        const refusal = yield* handleCurrentStorefrontClientBinding(invalidRequest, invalidContext).pipe(Effect.flip);
        expect(refusal).toBeInstanceOf(ReadPermissionDenied);
      }
      expect(lookups).toBe(0);
      const binding = yield* handleCurrentStorefrontClientBinding(input, admitted);
      expect(binding.result.outcome).toBe('NOT_CURRENT');
      expect(lookups).toBe(1);
    }),
  );

  it.effect('preserves the owner fact, re-reads on every request and keeps denial distinct from outage', () =>
    Effect.gen(function* readCurrentEveryTime() {
      yield* TestClock.setTime(Date.parse('2026-12-02T10:00:00.000Z'));
      const now = DateTime.formatIso(yield* DateTime.now);
      const observed: string[] = [];
      let revoked = false;
      const owner: StorefrontClientBindingPersistence = {
        ...services,
        current: (request) =>
          Effect.gen(function* ownerAnswerDouble() {
            yield* TestClock.adjust('1 second');
            const at = DateTime.formatIso(yield* DateTime.now);
            observed.push(at);
            const result: typeof CurrentStorefrontClientBindingResponseSchema.Type = revoked
              ? { outcome: 'NOT_CURRENT' }
              : {
                  fact: {
                    ...request,
                    allowedChannels: ['B2C'],
                    applicationRevision: 1,
                    bindingRevision: 1,
                    effectiveAt: at,
                    effectiveInterval: command.effectiveInterval,
                    observedAt: at,
                    storefrontApplicationId: command.storefrontApplicationRef.resourceId,
                  },
                  outcome: 'CURRENT',
                };
            return result;
          }),
      };
      const first = yield* handleCurrentStorefrontClientBinding(input, context(owner));
      expect(first.result.outcome).toBe('CURRENT');
      expect(Schema.is(CurrentStorefrontClientBindingResponseSchema)(first.result)).toBe(true);
      expect(observed[0]).toBe('2026-12-02T10:00:01.000Z');
      if (first.result.outcome === 'CURRENT') {
        const current = first.result;
        const { fact } = current;
        expect(fact.effectiveAt).toBe(observed[0]);
        expect(fact.observedAt).toBe(observed[0]);
        expect(() =>
          Schema.decodeUnknownSync(CurrentStorefrontClientBindingResponseSchema)({
            ...current,
            fact: { ...fact, effectiveAt: now },
          }),
        ).toThrow();
        expect(() =>
          Schema.decodeUnknownSync(CurrentStorefrontClientBindingResponseSchema)({
            ...current,
            fact: {
              ...fact,
              effectiveAt: '2026-12-03T10:00:00.000Z',
              effectiveInterval: { effectiveFrom: '2026-12-03T00:00:00.000Z' },
            },
          }),
        ).toThrow();
      }
      expect(() =>
        Schema.decodeUnknownSync(CurrentStorefrontClientBindingRequestSchema, { onExcessProperty: 'error' })({
          ...input,
          effectiveAt: now,
        }),
      ).toThrow();
      revoked = true;
      const second = yield* handleCurrentStorefrontClientBinding(input, context(owner));
      expect(second).toEqual({ evidence: { resultCount: 0 }, result: { outcome: 'NOT_CURRENT' } });
      expect(observed).toHaveLength(2);
      const unavailable = yield* handleCurrentStorefrontClientBinding(
        input,
        context({
          ...services,
          current: () => Effect.fail(new PersistenceFailure({ cause: 'driver-down', reason: 'unavailable' })),
        }),
      );
      expect(unavailable).toEqual({
        evidence: { resultCount: 0 },
        result: { outcome: 'UNAVAILABLE', retryable: true },
      });
      expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(unavailable)).not.toContain(
        'driver-down',
      );
    }),
  );

  it.effect(
    'records authoritative admin audit evidence and preserves historical idempotent replay without new writes',
    () =>
      Effect.gen(function* recordBindingAudit() {
        for (const outcome of [
          { _tag: 'written', revision: 1 },
          { _tag: 'reused', revision: 1 },
        ] as const) {
          const changed = Match.value(outcome).pipe(
            Match.tag('written', () => true),
            Match.tag('reused', () => false),
            Match.exhaustive,
          );
          const collector = createActionCollector(
            {},
            'commerce.storefront-registry',
            configureStorefrontClientBindingAction.descriptor.accessEvidencePolicy,
            configureStorefrontClientBindingAction.descriptor.auditEvidenceSchema,
          );
          const result = yield* getActionHandler(configureStorefrontClientBindingAction)(command, {
            actionInvocationId: '55555555-5555-4555-8555-555555555555',
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision: 'test-composition',
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services: { ...services, configure: () => Effect.succeed(outcome) },
          });
          expect(result).toEqual({
            changed,
            principalRef: input.principalRef,
            revision: 1,
          });
          expect(collector.snapshot().auditEvidence).toEqual({
            changed,
            reason: command.reason,
            revision: 1,
            status: 'ACTIVE',
          });
          expect(collector.snapshot().dataAccessEvents).toHaveLength(1);
        }
      }),
  );

  it.effect('decodes the actual routine wire shape and rejects malformed Current facts', () =>
    Effect.gen(function* decodeOwnerRoutine() {
      const persistence = storefrontClientBindingPersistence({
        invoke: () => Effect.succeed([{ payload: { outcome: 'NOT_CURRENT' } }]),
      });
      expect(yield* persistence.current(input)).toEqual({ outcome: 'NOT_CURRENT' });
      const invalid = storefrontClientBindingPersistence({
        invoke: () => Effect.succeed([{ payload: { fact: { principalRef: input.principalRef }, outcome: 'CURRENT' } }]),
      });
      expect(yield* invalid.current(input).pipe(Effect.flip)).toBeInstanceOf(PersistenceFailure);
    }),
  );

  it.effect('returns the actual head on an admin conflict even when the binding is no longer Current', () =>
    Effect.gen(function* discoverConflictingHead() {
      const owner = storefrontClientBindingPersistence({
        invoke: () => Effect.succeed([{ payload: { _tag: 'binding_revision_conflict', actualRevision: 2 } }]),
      });
      const collector = createActionCollector(
        {},
        'commerce.storefront-registry',
        configureStorefrontClientBindingAction.descriptor.accessEvidencePolicy,
        configureStorefrontClientBindingAction.descriptor.auditEvidenceSchema,
      );
      const conflict = yield* getActionHandler(configureStorefrontClientBindingAction)(command, {
        actionInvocationId: '55555555-5555-4555-8555-555555555555',
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        compositionRevision: 'test-composition',
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: owner,
      }).pipe(Effect.flip);
      expect(conflict).toBeInstanceOf(StorefrontClientBindingRevisionConflict);
      expect(mapConfigureStorefrontClientBindingActionProblem(conflict)).toMatchObject({
        actualRevision: 2,
        code: 'binding_revision_conflict',
        status: 409,
      });
      expect(collector.snapshot().dataAccessEvents).toHaveLength(0);
    }),
  );

  it('keeps the generated HTTP error mapping exact for conflicts, foreign scope and unavailable dependencies', () => {
    const mapped = mapConfigureStorefrontClientBindingActionProblem(
      new StorefrontClientBindingRevisionConflict({
        actualRevision: 2,
        code: 'binding_revision_conflict',
      }),
    );
    expect(mapped).toMatchObject({ actualRevision: 2, code: 'binding_revision_conflict', status: 409 });
    expect(JSON.stringify(mapped)).not.toContain('internal owner detail');
    expect(
      configureStorefrontClientBindingActionProblem.unavailable('storefront_administration_persistence_unavailable'),
    ).toMatchObject({ retryable: true, status: 503 });
  });
});
