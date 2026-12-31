import { hostDomainEvents } from '../../src/actions/storefront-action-support.ts';
import { PersistenceFailure } from '@app/core-runtime';
import { StorefrontHostSchema } from '@app/storefront-registry-contracts/storefront-host';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  ClaimStorefrontHostPayloadSchema,
  ReleaseStorefrontHostPayloadSchema,
  StorefrontHostCommandRejected,
  TransferStorefrontHostPayloadSchema,
} from '../../shared/actions/storefront-host.ts';
import { claimStorefrontHostAction } from '../../src/actions/claim-storefront-host.action.ts';
import { releaseStorefrontHostAction } from '../../src/actions/release-storefront-host.action.ts';
import { transferStorefrontHostAction } from '../../src/actions/transfer-storefront-host.action.ts';
import type { StorefrontAdministrationService } from '../../src/services/storefront-administration.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const operatorId = '22222222-2222-4222-8222-222222222222';
const applicationId = '33333333-3333-4333-8333-333333333333';
const otherApplicationId = '55555555-5555-4555-8555-555555555555';
const actionInvocationId = '44444444-4444-4444-8444-444444444444';
const scope = {
  authMethod: 'api_key' as const,
  correlationId: 'storefront-host-actions',
  principalId: operatorId,
  tenantId,
};
const claimPayload = Schema.decodeSync(ClaimStorefrontHostPayloadSchema)({
  host: 'Obchod.Example.CZ.',
  reason: 'Approve the Czech shop host.',
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: applicationId,
});
const releasePayload = Schema.decodeSync(ReleaseStorefrontHostPayloadSchema)({
  expectedRevision: 1,
  host: 'obchod.example.cz',
  reason: 'The Czech shop moves to another domain.',
});
const transferPayload = Schema.decodeSync(TransferStorefrontHostPayloadSchema)({
  expectedRevision: 2,
  host: 'obchod.example.cz',
  reason: 'Move the Czech host to the new application.',
  toStorefrontAppId: 'shop-cz-new',
  toStorefrontApplicationId: otherApplicationId,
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
  Action extends
    | typeof claimStorefrontHostAction
    | typeof releaseStorefrontHostAction
    | typeof transferStorefrontHostAction,
>(
  action: Action,
  services: StorefrontAdministrationService,
) => {
  const collector = createActionCollector(
    hostDomainEvents,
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

const rejectedCode = (failure: { readonly _tag: string }) =>
  Schema.is(StorefrontHostCommandRejected)(failure) ? failure.code : undefined;
const brandedHost = Schema.decodeSync(StorefrontHostSchema);

describe('Storefront host Actions', () => {
  it('keep every host mutation critical, idempotent and Tenant-scoped', () => {
    for (const action of [claimStorefrontHostAction, releaseStorefrontHostAction, transferStorefrontHostAction]) {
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

  it('supports approval for all three critical host commands', () => {
    for (const action of [claimStorefrontHostAction, releaseStorefrontHostAction, transferStorefrontHostAction]) {
      expect(action.descriptor.accessDeclaration?.modes).toEqual(['run', 'propose', 'approve']);
    }
  });

  it('refuses a payload that carries no reason or a mismatched application identity shape', () => {
    const decode = Schema.decodeUnknownSync(ClaimStorefrontHostPayloadSchema);
    expect(() => decode({ ...claimPayload, reason: '' })).toThrow();
    expect(() => decode({ ...claimPayload, storefrontApplicationId: 'not-a-uuid' })).toThrow();
    expect(() => decode({ ...claimPayload, host: '' })).toThrow();
  });

  it.effect('claims by the one normalized spelling, as the authenticated Principal, and audits it', () =>
    Effect.gen(function* claimNormalized() {
      const seen: { host?: string; hostNormalizerVersion?: number; principalId?: string }[] = [];
      const { collector, context } = handlerContext(claimStorefrontHostAction, {
        ...unavailableServices,
        claimHost: (command) => {
          seen.push(command);
          return Effect.succeed({
            _tag: 'claimed' as const,
            changed: true as const,
            host: brandedHost(command.host),
            revision: 1,
            storefrontApplicationId: applicationId,
          });
        },
      });
      const result = yield* getActionHandler(claimStorefrontHostAction)(claimPayload, context);
      expect(seen).toMatchObject([{ host: 'obchod.example.cz', hostNormalizerVersion: 1, principalId: operatorId }]);
      expect(result).toMatchObject({
        actingPrincipalId: operatorId,
        changed: true,
        host: 'obchod.example.cz',
        revision: 1,
      });
      expect(collector.snapshot().auditEvidence).toMatchObject({
        changed: true,
        host: 'obchod.example.cz',
        operation: 'CLAIM_HOST',
      });
      expect(collector.snapshot().dataAccessEvents).toHaveLength(1);
      expect(collector.snapshot().outboxMessages).toHaveLength(1);
      expect(collector.snapshot().domainEvents).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'refuses a host that is no public hostname before it reaches the Registry, naming the rule not the input',
    () =>
      Effect.gen(function* refuseInvalid() {
        for (const host of ['*.example.cz', '192.0.2.10', 'localhost:99999', 'a b.example.cz']) {
          const { context } = handlerContext(claimStorefrontHostAction, unavailableServices);
          const failure = yield* getActionHandler(claimStorefrontHostAction)({ ...claimPayload, host }, context).pipe(
            Effect.flip,
          );
          expect(rejectedCode(failure)).toBe('host_invalid');
          expect(Schema.is(StorefrontHostCommandRejected)(failure) && failure.reason.includes(host)).toBe(false);
        }
      }),
  );

  it.effect('refuses every Registry conflict with its own typed code', () =>
    Effect.gen(function* refuseConflicts() {
      for (const tag of [
        'application_not_found',
        'application_identity_mismatch',
        'application_not_current',
        'host_already_claimed',
        'host_history_protected',
        'host_limit_reached',
        'revision_conflict',
      ] as const) {
        const { context } = handlerContext(claimStorefrontHostAction, {
          ...unavailableServices,
          claimHost: () =>
            Effect.succeed(tag === 'revision_conflict' ? { _tag: tag, actualRevision: 2 } : { _tag: tag }),
        });
        const failure = yield* getActionHandler(claimStorefrontHostAction)(claimPayload, context).pipe(Effect.flip);
        expect(rejectedCode(failure)).toBe(tag);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reports a replay or an identical claim as unchanged', () =>
    Effect.gen(function* reportReplay() {
      const { collector, context } = handlerContext(claimStorefrontHostAction, {
        ...unavailableServices,
        claimHost: (command) =>
          Effect.succeed({
            _tag: 'reused' as const,
            changed: false as const,
            host: brandedHost(command.host),
            revision: 1,
            storefrontApplicationId: applicationId,
          }),
      });
      const result = yield* getActionHandler(claimStorefrontHostAction)(claimPayload, context);
      expect(result).toMatchObject({ changed: false, revision: 1 });
      expect(collector.snapshot().auditEvidence).toMatchObject({ changed: false });
      expect(collector.snapshot().outboxMessages).toHaveLength(0);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reports an unreadable Registry as unavailable, never as a refusal of the host', () =>
    Effect.gen(function* reportUnavailable() {
      const { context } = handlerContext(claimStorefrontHostAction, {
        ...unavailableServices,
        claimHost: () => Effect.fail(new PersistenceFailure({ cause: 'down', reason: 'down' })),
      });
      const failure = yield* getActionHandler(claimStorefrontHostAction)(claimPayload, context).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'storefront_administration_persistence_unavailable' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('releases on the observed revision and refuses a stale one or an unknown host', () =>
    Effect.gen(function* release() {
      const released = handlerContext(releaseStorefrontHostAction, {
        ...unavailableServices,
        releaseHost: (command) =>
          Effect.succeed(
            command.expectedRevision === 1 && command.host === 'obchod.example.cz'
              ? {
                  _tag: 'released' as const,
                  changed: true as const,
                  host: brandedHost(command.host),
                  previousRevision: 1,
                  revision: 2,
                  storefrontApplicationId: applicationId,
                }
              : { _tag: 'host_not_found' as const },
          ),
      });
      const result = yield* getActionHandler(releaseStorefrontHostAction)(releasePayload, released.context);
      expect(result).toMatchObject({ actingPrincipalId: operatorId, changed: true, previousRevision: 1, revision: 2 });
      expect(released.collector.snapshot().outboxMessages).toHaveLength(1);
      expect(released.collector.snapshot().auditEvidence).toMatchObject({ operation: 'RELEASE_HOST', revision: 2 });

      const stale = handlerContext(releaseStorefrontHostAction, {
        ...unavailableServices,
        releaseHost: () => Effect.succeed({ _tag: 'revision_conflict' as const, actualRevision: 2 }),
      });
      expect(
        rejectedCode(
          yield* getActionHandler(releaseStorefrontHostAction)(releasePayload, stale.context).pipe(Effect.flip),
        ),
      ).toBe('revision_conflict');

      const unknown = handlerContext(releaseStorefrontHostAction, {
        ...unavailableServices,
        releaseHost: () => Effect.succeed({ _tag: 'host_not_found' as const }),
      });
      expect(
        rejectedCode(
          yield* getActionHandler(releaseStorefrontHostAction)(releasePayload, unknown.context).pipe(Effect.flip),
        ),
      ).toBe('host_not_found');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('audits a normalized transfer and announces the new holder once', () =>
    Effect.gen(function* transferHost() {
      for (const changed of [true, false]) {
        const { collector, context } = handlerContext(transferStorefrontHostAction, {
          ...unavailableServices,
          transferHost: (command) => {
            expect(command).toMatchObject({
              ...transferPayload,
              actionInvocationId,
              hostNormalizerVersion: 1,
              principalId: operatorId,
            });
            return Effect.succeed({
              _tag: 'transferred' as const,
              changed,
              host: brandedHost(command.host),
              revision: 3,
              storefrontApplicationId: otherApplicationId,
            });
          },
        });
        const outcome = yield* getActionHandler(transferStorefrontHostAction)(
          { ...transferPayload, host: 'Obchod.Example.CZ.' },
          context,
        );
        expect(outcome).toMatchObject({
          actingPrincipalId: operatorId,
          host: transferPayload.host,
          revision: 3,
          storefrontApplicationRef: { resourceId: otherApplicationId, tenantId },
        });
        const evidence = collector.snapshot();
        expect(evidence.auditEvidence).toEqual({
          changed,
          host: transferPayload.host,
          operation: 'TRANSFER_HOST',
          reason: transferPayload.reason,
          revision: 3,
        });
        expect(evidence.dataAccessEvents).toHaveLength(1);
        expect(evidence.domainEvents).toHaveLength(changed ? 1 : 0);
        expect(evidence.outboxMessages).toHaveLength(changed ? 1 : 0);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a protected host without announcing a transfer', () =>
    Effect.gen(function* refuseHistory() {
      const { collector, context } = handlerContext(transferStorefrontHostAction, {
        ...unavailableServices,
        transferHost: () => Effect.succeed({ _tag: 'reservation_preservation_unproven' as const }),
      });
      const failure = yield* getActionHandler(transferStorefrontHostAction)(transferPayload, context).pipe(Effect.flip);
      expect(rejectedCode(failure)).toBe('reservation_preservation_unproven');
      expect(collector.snapshot().domainEvents).toHaveLength(0);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a transfer of a host that is no public hostname before it audits anything', () =>
    Effect.gen(function* refuseNotAHost() {
      const { collector, context } = handlerContext(transferStorefrontHostAction, unavailableServices);
      const failure = yield* getActionHandler(transferStorefrontHostAction)(
        { ...transferPayload, host: '127.0.0.2' },
        context,
      ).pipe(Effect.flip);
      expect(rejectedCode(failure)).toBe('host_invalid');
      expect(collector.snapshot().auditEvidence).toEqual({});
    }),
  );
});

describe('Storefront host command payloads', () => {
  it('bounds the observed revision to what the database stores, so none reaches a cast as a retryable outage', () => {
    for (const decode of [
      Schema.decodeUnknownSync(ClaimStorefrontHostPayloadSchema),
      Schema.decodeUnknownSync(ReleaseStorefrontHostPayloadSchema),
    ]) {
      const base = {
        host: 'obchod.example.cz',
        reason: 'Approve.',
        storefrontAppId: 'shop-cz',
        storefrontApplicationId: applicationId,
      };
      expect(() => decode({ ...base, expectedRevision: 2_147_483_647 })).not.toThrow();
      expect(() => decode({ ...base, expectedRevision: 2_147_483_648 })).toThrow();
      expect(() => decode({ ...base, expectedRevision: 3_000_000_000 })).toThrow();
      expect(() => decode({ ...base, expectedRevision: 0 })).toThrow();
    }
    expect(() =>
      Schema.decodeUnknownSync(TransferStorefrontHostPayloadSchema)({
        ...transferPayload,
        expectedRevision: 3_000_000_000,
      }),
    ).toThrow();
  });
});
