import { PersistenceFailure, ScopedRoutineInvocationError } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Predicate, Schema } from 'effect';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  RegisterStorefrontClientBindingPayloadSchema,
  RevokeStorefrontClientBindingPayloadSchema,
} from '../../shared/actions/storefront-client-binding.ts';
import { registerStorefrontClientBindingAction } from '../../src/actions/register-storefront-client-binding.action.ts';
import { revokeStorefrontClientBindingAction } from '../../src/actions/revoke-storefront-client-binding.action.ts';
import { storefrontAdministrationPersistence } from '../../src/persistence/storefront-administration-persistence.ts';
import type { StorefrontAdministrationService } from '../../src/services/storefront-administration.service.ts';
import { StorefrontApplicationRefSchema } from '../../shared/resources/storefront-application.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const operatorId = '22222222-2222-4222-8222-222222222222';
const applicationId = '33333333-3333-4333-8333-333333333333';
const clientId = '55555555-5555-4555-8555-55555555555a';
const entityId = '66666666-6666-4666-8666-666666666666';
const actionInvocationId = '44444444-4444-4444-8444-444444444444';
const scope = {
  authMethod: 'api_key' as const,
  correlationId: 'storefront-client-binding-actions',
  principalId: operatorId,
  tenantId,
};
const applicationRef = Schema.decodeSync(StorefrontApplicationRefSchema)({
  moduleId: 'commerce.storefront-registry',
  resourceId: applicationId,
  resourceType: 'commerce.storefront-registry.storefront-application',
  tenantId,
});
const registerPayload = Schema.decodeSync(RegisterStorefrontClientBindingPayloadSchema)({
  clientPrincipalId: clientId,
  reason: 'Enrol the Czech storefront backend.',
  sellingLegalEntityIds: [entityId],
  storefrontAppId: 'shop-cz',
});
const revokePayload = Schema.decodeSync(RevokeStorefrontClientBindingPayloadSchema)({
  clientPrincipalId: clientId,
  expectedRevision: 1,
  reason: 'The storefront backend is retired.',
});
const unexpected = () => Effect.die('unexpected Storefront administration service call');
const unavailableServices: StorefrontAdministrationService = {
  bindClient: unexpected,
  claimHost: unexpected,
  register: unexpected,
  releaseHost: unexpected,
  revise: unexpected,
  revokeClient: unexpected,
  setDispatchTime: unexpected,
  transferHost: unexpected,
};

const handlerContext = <
  Action extends typeof registerStorefrontClientBindingAction | typeof revokeStorefrontClientBindingAction,
>(
  action: Action,
  services: StorefrontAdministrationService,
) => {
  const collector = createActionCollector(
    action.descriptor.domainEvents,
    'commerce.storefront-registry',
    action.descriptor.accessEvidencePolicy,
    action.descriptor.auditEvidenceSchema,
  );
  return {
    collector,
    context: {
      actionInvocationId,
      addDomainEvent: collector.addDomainEvent,
      addOutboxMessage: collector.addOutboxMessage,
      compositionRevision: 'test-composition-revision',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services,
    },
  };
};

describe('Storefront client binding Actions', () => {
  it('keep both mutations critical, idempotent and carried by the same Registry declaration group', () => {
    for (const action of [registerStorefrontClientBindingAction, revokeStorefrontClientBindingAction]) {
      expect(action.descriptor.entrypoint).toMatchObject({
        access: 'write',
        authorization: { kind: 'protected' },
        moduleKey: 'commerce.storefront-registry',
        role: 'action',
        scope: 'tenant',
      });
      expect(action.descriptor.idempotency).toBe('required');
      expect(action.descriptor.accessDeclaration?.risk).toBe('critical');
    }
  });

  it('rejects a repeated Selling Legal Entity, a missing one and a non-canonical Principal', () => {
    const decode = Schema.decodeUnknownSync(RegisterStorefrontClientBindingPayloadSchema);
    expect(() => decode({ ...registerPayload, sellingLegalEntityIds: [entityId, entityId] })).toThrow();
    expect(() => decode({ ...registerPayload, sellingLegalEntityIds: [] })).toThrow();
    expect(() => decode({ ...registerPayload, clientPrincipalId: clientId.toUpperCase() })).toThrow();
  });

  it.effect('records the authenticated Principal as the actor and no free-text operator', () =>
    Effect.gen(function* recordActor() {
      const { collector, context } = handlerContext(registerStorefrontClientBindingAction, {
        ...unavailableServices,
        bindClient: (command) =>
          Effect.succeed(
            command.principalId === operatorId && command.actionInvocationId === actionInvocationId
              ? {
                  _tag: 'created' as const,
                  changed: true as const,
                  revision: 1,
                  storefrontApplicationId: applicationRef.resourceId,
                }
              : { _tag: 'application_not_found' as const },
          ),
      });
      const result = yield* getActionHandler(registerStorefrontClientBindingAction)(registerPayload, context);
      expect(result).toMatchObject({
        actingPrincipalId: operatorId,
        clientPrincipalId: clientId,
        created: true,
        revision: 1,
        storefrontApplicationRef: applicationRef,
      });
      expect(collector.snapshot().auditEvidence).toMatchObject({
        changed: true,
        operation: 'BIND_CLIENT',
        revision: 1,
      });
      expect(collector.snapshot().dataAccessEvents).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reports a replay or an identical binding as unchanged and refuses every conflict with its code', () =>
    Effect.gen(function* refuseConflicts() {
      const reused = handlerContext(registerStorefrontClientBindingAction, {
        ...unavailableServices,
        bindClient: () =>
          Effect.succeed({
            _tag: 'reused' as const,
            changed: false as const,
            revision: 1,
            storefrontApplicationId: applicationRef.resourceId,
          }),
      });
      const replay = yield* getActionHandler(registerStorefrontClientBindingAction)(registerPayload, reused.context);
      expect(replay).toMatchObject({ created: false, revision: 1 });
      expect(reused.collector.snapshot().auditEvidence).toMatchObject({ changed: false });

      for (const tag of [
        'application_not_found',
        'application_already_bound',
        'binding_revoked',
        'principal_already_bound',
      ] as const) {
        const { context } = handlerContext(registerStorefrontClientBindingAction, {
          ...unavailableServices,
          bindClient: () => Effect.succeed({ _tag: tag }),
        });
        const failure = yield* getActionHandler(registerStorefrontClientBindingAction)(registerPayload, context).pipe(
          Effect.flip,
        );
        expect(Predicate.isTagged(failure, 'StorefrontClientBindingCommandRejected')).toBe(true);
        expect(failure).toMatchObject({ code: tag });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fences revocation on the observed revision and finalizes the binding', () =>
    Effect.gen(function* revokeWithFence() {
      const conflict = handlerContext(revokeStorefrontClientBindingAction, {
        ...unavailableServices,
        revokeClient: () => Effect.succeed({ _tag: 'revision_conflict' as const, actualRevision: 2 }),
      });
      const stale = yield* getActionHandler(revokeStorefrontClientBindingAction)(revokePayload, conflict.context).pipe(
        Effect.flip,
      );
      expect(stale).toMatchObject({ code: 'revision_conflict' });

      const missing = handlerContext(revokeStorefrontClientBindingAction, {
        ...unavailableServices,
        revokeClient: () => Effect.succeed({ _tag: 'binding_not_found' as const }),
      });
      const unknown = yield* getActionHandler(revokeStorefrontClientBindingAction)(revokePayload, missing.context).pipe(
        Effect.flip,
      );
      expect(unknown).toMatchObject({ code: 'binding_not_found' });

      const revoked = handlerContext(revokeStorefrontClientBindingAction, {
        ...unavailableServices,
        revokeClient: (command) =>
          Effect.succeed(
            command.principalId === operatorId && command.expectedRevision === 1
              ? {
                  _tag: 'revoked' as const,
                  changed: true as const,
                  previousRevision: 1,
                  revision: 2,
                  storefrontApplicationId: applicationRef.resourceId,
                }
              : { _tag: 'binding_not_found' as const },
          ),
      });
      const result = yield* getActionHandler(revokeStorefrontClientBindingAction)(revokePayload, revoked.context);
      expect(result).toMatchObject({
        actingPrincipalId: operatorId,
        changed: true,
        clientPrincipalId: clientId,
        previousRevision: 1,
        revision: 2,
      });
      expect(revoked.collector.snapshot().auditEvidence).toMatchObject({ operation: 'REVOKE_CLIENT', revision: 2 });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps the routine failure as the cause and out of the contract error', () =>
    Effect.gen(function* persistenceFailureBoundary() {
      const driverError = new ScopedRoutineInvocationError({
        code: 'scoped_routine_invocation_failed',
        constraint: Option.none(),
        ownerModuleKey: 'commerce.storefront-registry',
        postgresCode: Option.some('08006'),
        reason: 'connection lost',
        routineKey: 'storefront-administration.bind-client',
      });
      const services = storefrontAdministrationPersistence({ invoke: () => Effect.fail(driverError) });
      const failure = yield* Effect.flip(
        services.bindClient({
          ...registerPayload,
          actionInvocationId,
          principalId: operatorId,
          recordedAt: '2026-12-02T10:00:00.000Z',
        }),
      );
      expect(failure).toBeInstanceOf(PersistenceFailure);
      expect(failure.cause).toBe(driverError);
    }),
  );
});
