import { PersistenceFailure, ScopedRoutineInvocationError } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Predicate, Schema } from 'effect';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  RegisterStorefrontApplicationPayloadSchema,
  registerStorefrontApplicationAction,
} from '../../src/actions/register-storefront-application.action.ts';
import {
  ReviseStorefrontApplicationPayloadSchema,
  reviseStorefrontApplicationAction,
} from '../../src/actions/revise-storefront-application.action.ts';
import { changeStorefrontLanguageAction } from '../../src/actions/change-storefront-language.action.ts';
import { ChangeStorefrontLanguagePayloadSchema } from '../../shared/action-contracts.ts';
import { StorefrontAdministrationPersistenceUnavailable } from '../../src/actions/storefront-action-support.ts';
import { storefrontAdministrationPersistence } from '../../src/persistence/storefront-administration-persistence.ts';
import type { StorefrontAdministrationService } from '../../src/services/storefront-administration.service.ts';
import { StorefrontApplicationRefSchema } from '../../shared/resources/storefront-application.ts';
import { withUnrecordedStaffWrites } from '../support/unrecorded-staff-writers.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const applicationId = '33333333-3333-4333-8333-333333333333';
const actionInvocationId = '44444444-4444-4444-8444-444444444444';
const scope = {
  authMethod: 'system' as const,
  correlationId: 'storefront-administration-actions',
  principalId,
  tenantId,
};
const applicationRef = Schema.decodeSync(StorefrontApplicationRefSchema)({
  moduleId: 'commerce.storefront-registry',
  resourceId: applicationId,
  resourceType: 'commerce.storefront-registry.storefront-application',
  tenantId,
});
const registerPayload = Schema.decodeSync(RegisterStorefrontApplicationPayloadSchema)({
  allowedChannels: ['B2C', 'B2B'],
  allowedOrigins: ['https://shop.example.cz'],
  effectiveInterval: { effectiveFrom: '2026-09-22T10:00:00.000Z' },
  lifecycle: 'ACTIVE',
  reason: 'Approve the Czech Storefront application.',
  storefrontAppId: 'shop-cz',
});
const revisePayload = Schema.decodeSync(ReviseStorefrontApplicationPayloadSchema)({
  allowedChannels: ['B2B'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: '2026-10-01T00:00:00.000Z' },
  expectedRevision: 1,
  lifecycle: 'SUSPENDED',
  reason: 'Suspend while the B2C channel is reconfigured.',
  routing: {
    indexable: false,
    languages: Array.from({ length: 200 }, (_, index) => ({
      catalogLocale: 'cs-CZ',
      enabled: false,
      language: `cs-x-${index}`,
      namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
      preferredHost: 'shop.example.cz',
      urlSegment: `lang-${index}`,
    })),
  },
  storefrontApplicationRef: applicationRef,
});
const publishPayload = Schema.decodeSync(ReviseStorefrontApplicationPayloadSchema)({
  allowedChannels: ['B2B'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: '2026-10-01T00:00:00.000Z' },
  expectedRevision: 1,
  lifecycle: 'ACTIVE',
  publicPublicationChannels: ['B2B'],
  reason: 'Publish the B2B Channel to anyone.',
  storefrontApplicationRef: applicationRef,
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

const collectRegister = (changed: boolean) =>
  Effect.gen(function* collectRegisterEvidence() {
    const collector = createActionCollector(
      registerStorefrontApplicationAction.descriptor.domainEvents,
      'commerce.storefront-registry',
      registerStorefrontApplicationAction.descriptor.accessEvidencePolicy,
      registerStorefrontApplicationAction.descriptor.auditEvidenceSchema,
    );
    const result = yield* getActionHandler(registerStorefrontApplicationAction)(registerPayload, {
      actionInvocationId,
      addDomainEvent: collector.addDomainEvent,
      addOutboxMessage: collector.addOutboxMessage,
      compositionRevision: 'test-composition-revision',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services: {
        ...unavailableServices,
        register: () =>
          changed
            ? Effect.succeed({
                _tag: 'created' as const,
                changed: true as const,
                generation: 1,
                revision: 1 as const,
                storefrontApplicationId: applicationRef.resourceId,
              })
            : Effect.succeed({
                _tag: 'reused' as const,
                changed: false as const,
                generation: 1,
                revision: 1 as const,
                storefrontApplicationId: applicationRef.resourceId,
              }),
      },
    });
    return { evidence: collector.snapshot(), result };
  });

describe('Storefront Registry administration Actions', () => {
  it('keeps both mutations on idempotent governed write boundaries', () => {
    for (const action of [registerStorefrontApplicationAction, reviseStorefrontApplicationAction]) {
      expect(action.descriptor.entrypoint).toMatchObject({
        access: 'write',
        authorization: { kind: 'protected' },
        moduleKey: 'commerce.storefront-registry',
        role: 'action',
        scope: 'tenant',
      });
      expect(action.descriptor.idempotency).toBe('required');
      expect(action.descriptor.legalEntityScope).toBe('optional');
    }
  });

  it('rejects duplicate channels, invalid intervals, and direct terminal registration', () => {
    expect(() =>
      Schema.decodeSync(RegisterStorefrontApplicationPayloadSchema)({
        ...registerPayload,
        allowedChannels: ['B2C', 'B2C'],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeSync(RegisterStorefrontApplicationPayloadSchema)({
        ...registerPayload,
        effectiveInterval: {
          effectiveFrom: '2026-10-01T00:00:00.000Z',
          effectiveTo: '2026-09-01T00:00:00.000Z',
        },
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(RegisterStorefrontApplicationPayloadSchema)({
        ...registerPayload,
        lifecycle: 'RETIRED',
      }),
    ).toThrow();
  });

  it.effect('records audit, access, domain, and outbox evidence once while idempotent replay stays quiet', () =>
    Effect.gen(function* recordAdministrationEvidence() {
      const created = yield* collectRegister(true);
      expect(created.result).toMatchObject({ created: true, generation: 1, revision: 1 });
      expect(created.evidence.auditEvidence).toMatchObject({ changed: true, operation: 'REGISTER', revision: 1 });
      expect(created.evidence.dataAccessEvents).toHaveLength(1);
      expect(created.evidence.domainEvents).toHaveLength(1);
      expect(created.evidence.outboxMessages.map(({ message }) => message.topic)).toEqual([
        'commerce.storefront-registry.storefront-application-registered.v1',
        'commerce.storefront-registry.storefront-application-changed.v1',
      ]);
      expect(created.evidence.outboxMessages[1]?.message.payloadJson).toEqual({ changed: true });
      expect(created.evidence.outboxMessages.map(({ domainEventIndex }) => domainEventIndex)).toEqual([0, 0]);

      const replay = yield* collectRegister(false);
      expect(replay.result).toMatchObject({ created: false });
      expect(replay.evidence.auditEvidence).toMatchObject({ changed: false });
      expect(replay.evidence.domainEvents).toHaveLength(0);
      expect(replay.evidence.outboxMessages).toHaveLength(0);
    }).pipe(withUnrecordedStaffWrites, withStandInDatabaseClock),
  );

  it.effect('audits a single language operation and signals exactly once without granting application revision', () =>
    Effect.gen(function* languageChanges() {
      const { descriptor } = changeStorefrontLanguageAction;
      expect(descriptor.accessDeclaration?.key).toBe('commerce.storefront-registry.storefront-language.change');
      expect(descriptor.idempotency).toBe('required');
      const payload = yield* Schema.decodeUnknownEffect(ChangeStorefrontLanguagePayloadSchema)({
        expectedRevision: 1,
        language: 'cs-x-0',
        languages: revisePayload.routing?.languages,
        operation: 'PREPARE',
        reason: 'Prepare the language without changing visibility.',
        storefrontApplicationRef: applicationRef,
      });
      expect(Schema.is(ChangeStorefrontLanguagePayloadSchema)({ ...payload, language: 'en' })).toBe(false);
      for (const changed of [true, false]) {
        const collector = createActionCollector(
          descriptor.domainEvents,
          'commerce.storefront-registry',
          descriptor.accessEvidencePolicy,
          descriptor.auditEvidenceSchema,
        );
        const handler = getActionHandler(changeStorefrontLanguageAction);
        const context = {
          actionInvocationId,
          addDomainEvent: collector.addDomainEvent,
          addOutboxMessage: collector.addOutboxMessage,
          compositionRevision: 'test-composition-revision',
          recordAuditEvidence: collector.recordAuditEvidence,
          recordDataAccess: collector.recordDataAccess,
          scope,
          services: unavailableServices,
        };
        const denied = yield* handler(payload, { ...context, scope: { ...scope, tenantId: principalId } }).pipe(
          Effect.flip,
        );
        expect(denied).toMatchObject({ code: 'storefront_language_conflict' });
        expect(collector.snapshot().domainEvents).toHaveLength(0);
        const revision = {
          generation: 2,
          previousRevision: 1,
          revision: 2,
          storefrontApplicationId: applicationRef.resourceId,
        };
        yield* handler(payload, {
          ...context,
          services: {
            ...unavailableServices,
            revise: (command) => {
              expect(command).toMatchObject({ actionInvocationId, operation: 'PREPARE', principalId });
              expect(command).not.toHaveProperty('lifecycle');
              return Effect.succeed(
                changed
                  ? { ...revision, _tag: 'revised', changed: true }
                  : { ...revision, _tag: 'reused', changed: false },
              );
            },
          },
        });
        const evidence = collector.snapshot();
        expect(evidence.auditEvidence).toMatchObject({
          changed,
          language: payload.language,
          operation: payload.operation,
          revision: 2,
          storefrontApplicationRef: applicationRef,
        });
        expect(evidence.auditEvidence).not.toHaveProperty('languages');
        expect(evidence.dataAccessEvents).toHaveLength(1);
        expect(evidence.domainEvents).toHaveLength(changed ? 1 : 0);
        expect(evidence.outboxMessages).toHaveLength(changed ? 2 : 0);
        if (changed) {
          expect(evidence.outboxMessages.map(({ message }) => message.topic)).toEqual([
            'commerce.storefront-registry.storefront-language-changed.v1',
            'commerce.storefront-registry.storefront-application-changed.v1',
          ]);
          expect(evidence.outboxMessages[1]?.message.payloadJson).toEqual({ changed: true });
          expect(evidence.outboxMessages.map(({ domainEventIndex }) => domainEventIndex)).toEqual([0, 0]);
          expect(evidence.domainEvents[0]).toMatchObject({
            eventType: 'commerce.storefront-registry.storefront-language-changed.v1',
            payloadJson: { language: payload.language, operation: payload.operation, revision: 2 },
          });
        }
      }
    }).pipe(withUnrecordedStaffWrites, withStandInDatabaseClock),
  );

  it.effect('requires the observed revision and publishes a lifecycle revision only after optimistic success', () =>
    Effect.gen(function* reviseWithOptimisticConcurrency() {
      const conflictCollector = createActionCollector(
        reviseStorefrontApplicationAction.descriptor.domainEvents,
        'commerce.storefront-registry',
        reviseStorefrontApplicationAction.descriptor.accessEvidencePolicy,
        reviseStorefrontApplicationAction.descriptor.auditEvidenceSchema,
      );
      const conflict = yield* getActionHandler(reviseStorefrontApplicationAction)(revisePayload, {
        actionInvocationId,
        addDomainEvent: conflictCollector.addDomainEvent,
        addOutboxMessage: conflictCollector.addOutboxMessage,
        compositionRevision: 'test-composition-revision',
        recordAuditEvidence: conflictCollector.recordAuditEvidence,
        recordDataAccess: conflictCollector.recordDataAccess,
        scope,
        services: {
          ...unavailableServices,
          revise: () => Effect.succeed({ _tag: 'revision_conflict', actualRevision: 2 }),
        },
      }).pipe(Effect.flip);
      expect(Predicate.isTagged(conflict, 'StorefrontApplicationCommandRejected')).toBe(true);
      expect(conflict).toMatchObject({ code: 'revision_conflict' });
      expect(conflictCollector.snapshot().domainEvents).toHaveLength(0);

      const successCollector = createActionCollector(
        reviseStorefrontApplicationAction.descriptor.domainEvents,
        'commerce.storefront-registry',
        reviseStorefrontApplicationAction.descriptor.accessEvidencePolicy,
        reviseStorefrontApplicationAction.descriptor.auditEvidenceSchema,
      );
      const revised = yield* getActionHandler(reviseStorefrontApplicationAction)(revisePayload, {
        actionInvocationId,
        addDomainEvent: successCollector.addDomainEvent,
        addOutboxMessage: successCollector.addOutboxMessage,
        compositionRevision: 'test-composition-revision',
        recordAuditEvidence: successCollector.recordAuditEvidence,
        recordDataAccess: successCollector.recordDataAccess,
        scope,
        services: {
          ...unavailableServices,
          revise: () =>
            Effect.succeed({
              _tag: 'revised',
              changed: true,
              generation: 2,
              previousRevision: 1,
              revision: 2,
              storefrontApplicationId: applicationRef.resourceId,
            }),
        },
      });
      expect(revised).toMatchObject({ changed: true, previousRevision: 1, revision: 2 });
      expect(successCollector.snapshot().auditEvidence).toMatchObject({
        enabledLanguageCount: 0,
        languageCount: 200,
        operation: 'REVISE',
        revision: 2,
      });
      expect(successCollector.snapshot().domainEvents).toHaveLength(1);
      expect(successCollector.snapshot().outboxMessages.map(({ message }) => message.topic)).toEqual([
        'commerce.storefront-registry.storefront-application-revised.v1',
        'commerce.storefront-registry.storefront-application-changed.v1',
      ]);
      expect(successCollector.snapshot().outboxMessages[1]?.message.payloadJson).toEqual({ changed: true });
      expect(successCollector.snapshot().outboxMessages.map(({ domainEventIndex }) => domainEventIndex)).toEqual([
        0, 0,
      ]);
    }).pipe(withUnrecordedStaffWrites, withStandInDatabaseClock),
  );

  it.effect('passes on the public publication channels a revision states, and none for a silent one', () =>
    Effect.gen(function* passPublicGrant() {
      for (const stated of [{ publicPublicationChannels: ['B2B'] as const }, {}]) {
        const collector = createActionCollector(
          reviseStorefrontApplicationAction.descriptor.domainEvents,
          'commerce.storefront-registry',
          reviseStorefrontApplicationAction.descriptor.accessEvidencePolicy,
          reviseStorefrontApplicationAction.descriptor.auditEvidenceSchema,
        );
        yield* getActionHandler(reviseStorefrontApplicationAction)(
          { ...revisePayload, ...stated },
          {
            actionInvocationId,
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision: 'test-composition-revision',
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services: {
              ...unavailableServices,
              revise: (command) => {
                expect('publicPublicationChannels' in command ? command.publicPublicationChannels : undefined).toEqual(
                  stated.publicPublicationChannels,
                );
                return Effect.succeed({
                  _tag: 'revised',
                  changed: true,
                  generation: 2,
                  previousRevision: 1,
                  revision: 2,
                  storefrontApplicationId: applicationRef.resourceId,
                });
              },
            },
          },
        );
        expect(collector.snapshot().auditEvidence).toMatchObject({
          publicPublicationChannels: stated.publicPublicationChannels ?? [],
        });
      }
    }).pipe(withUnrecordedStaffWrites, withStandInDatabaseClock),
  );

  it.effect('hands the channels a revision publishes to anyone to the revise routine, as register does', () =>
    Effect.gen(function* revisePublishes() {
      const collector = createActionCollector(
        reviseStorefrontApplicationAction.descriptor.domainEvents,
        'commerce.storefront-registry',
        reviseStorefrontApplicationAction.descriptor.accessEvidencePolicy,
        reviseStorefrontApplicationAction.descriptor.auditEvidenceSchema,
      );
      const asked: unknown[] = [];
      yield* getActionHandler(reviseStorefrontApplicationAction)(publishPayload, {
        actionInvocationId,
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        compositionRevision: 'test-composition-revision',
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          ...unavailableServices,
          revise: (command) => {
            asked.push(command);
            return Effect.succeed({
              _tag: 'revised',
              changed: true,
              generation: 2,
              previousRevision: 1,
              revision: 2,
              storefrontApplicationId: applicationRef.resourceId,
            });
          },
        },
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ publicPublicationChannels: ['B2B'] });
    }).pipe(withUnrecordedStaffWrites, withStandInDatabaseClock),
  );

  it.effect('keeps the routine failure as the cause and out of the contract error', () =>
    Effect.gen(function* persistenceFailureBoundary() {
      const driverError = new ScopedRoutineInvocationError({
        code: 'scoped_routine_invocation_failed',
        constraint: Option.none(),
        ownerModuleKey: 'commerce.storefront-registry',
        postgresCode: Option.some('08006'),
        reason: 'connection lost',
        routineKey: 'storefront-administration.register',
      });
      const services = storefrontAdministrationPersistence({ invoke: () => Effect.fail(driverError) });
      const persistenceFailure = yield* Effect.flip(
        services.register({
          ...registerPayload,
          actionInvocationId,
          principalId,
          recordedAt: '2026-09-22T10:00:00.000Z',
        }),
      );
      expect(persistenceFailure).toBeInstanceOf(PersistenceFailure);
      expect(persistenceFailure.cause).toBe(driverError);

      const collector = createActionCollector(
        registerStorefrontApplicationAction.descriptor.domainEvents,
        'commerce.storefront-registry',
        registerStorefrontApplicationAction.descriptor.accessEvidencePolicy,
        registerStorefrontApplicationAction.descriptor.auditEvidenceSchema,
      );
      const contractFailure = yield* getActionHandler(registerStorefrontApplicationAction)(registerPayload, {
        actionInvocationId,
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        compositionRevision: 'test-composition-revision',
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services,
      }).pipe(Effect.flip);
      expect(Schema.is(StorefrontAdministrationPersistenceUnavailable)(contractFailure)).toBe(true);
      const encoded = Schema.is(StorefrontAdministrationPersistenceUnavailable)(contractFailure)
        ? yield* Schema.encodeEffect(StorefrontAdministrationPersistenceUnavailable)(contractFailure)
        : contractFailure;
      expect(encoded).not.toHaveProperty('cause');
      expect(encoded).toHaveProperty('code', 'storefront_administration_persistence_unavailable');
      expect(collector.snapshot().domainEvents).toHaveLength(0);
    }).pipe(withUnrecordedStaffWrites, withStandInDatabaseClock),
  );
});
