import { refreshCrypto } from '../../support/refresh-world.fixture.ts';
import { createActionCollector, getActionHandler, getActionServiceFactory } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AdmitScheduledRefreshPayloadSchema,
  RecordInvalidationPayloadSchema,
} from '../../../shared/action-contracts.ts';
import { admitScheduledRefreshAction } from '../../../src/actions/admit-scheduled-refresh.action.ts';
import { recordInvalidationAction } from '../../../src/actions/record-invalidation.action.ts';
import { makeLifecycleWorld, scopeFor } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The two system Actions of the refresh lane (#1738) as Core executes them: the registered handler and service factory
 * over a real Tenant transaction, with Core's collector. Core's authorization gate, idempotency store and transport are
 * Core's own and are not run.
 */

const MODULE_KEY = 'commerce.channel-publication';

const admitThroughTheAction = (world: LifecycleWorld, tenantId: string, targetId: string) =>
  world.inTenant(tenantId, (transaction) =>
    Effect.gen(function* handleAdmission() {
      const scope = yield* scopeFor(tenantId);
      const services = yield* getActionServiceFactory(admitScheduledRefreshAction)(transaction, scope, 'test');
      const collector = createActionCollector(
        admitScheduledRefreshAction.descriptor.domainEvents,
        MODULE_KEY,
        admitScheduledRefreshAction.descriptor.accessEvidencePolicy,
      );
      const payload = yield* Schema.decodeUnknownEffect(AdmitScheduledRefreshPayloadSchema)({ targetId }).pipe(
        Effect.orDie,
      );
      const result = yield* getActionHandler(admitScheduledRefreshAction)(payload, {
        ...collector,
        actionInvocationId: yield* uuid,
        compositionRevision: 'test',
        scope,
        services,
      });
      return { events: collector.snapshot(), result };
    }),
  );

const invalidateThroughTheAction = (world: LifecycleWorld, tenantId: string, storefrontApplicationId: string) =>
  world.inTenant(tenantId, (transaction) =>
    Effect.gen(function* handleInvalidation() {
      const scope = yield* scopeFor(tenantId);
      const services = yield* getActionServiceFactory(recordInvalidationAction)(transaction, scope, 'test');
      const collector = createActionCollector(
        recordInvalidationAction.descriptor.domainEvents,
        MODULE_KEY,
        recordInvalidationAction.descriptor.accessEvidencePolicy,
      );
      const payload = yield* Schema.decodeUnknownEffect(RecordInvalidationPayloadSchema)({
        observedAt: '2026-12-11T10:00:00.000Z',
        owner: 'CONTENT',
        reason: 'REVOCATION',
        signalKey: 'revocation-1',
        storefrontApplicationId,
      }).pipe(Effect.orDie);
      const result = yield* getActionHandler(recordInvalidationAction)(payload, {
        ...collector,
        actionInvocationId: yield* uuid,
        compositionRevision: 'test',
        scope,
        services,
      });
      return { events: collector.snapshot(), result };
    }),
  );

it.layer(Layer.merge(refreshCrypto, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'admits and invalidates through the registered handlers, announcing one refresh each',
    () =>
      Effect.gen(function* systemActions() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');

        const admitted = yield* admitThroughTheAction(world, target.tenantId, target.targetId);
        expect(admitted.result).toEqual({ activationEpoch: 1, outcome: 'ADMITTED', reason: 'BOOTSTRAP' });
        expect(admitted.events.outboxMessages.map(({ message }) => message.topic)).toEqual([
          'commerce.channel-publication.refresh-admitted.v1',
        ]);

        const [application] = yield* world.select(
          Schema.Struct({ id: Schema.String }),
          'SELECT storefront_application_id::text AS id FROM "channel_publication".publication_target WHERE id = $1',
          [target.targetId],
        );
        const invalidated = yield* invalidateThroughTheAction(world, target.tenantId, application?.id ?? '');
        expect(invalidated.result).toEqual({ alreadyRecorded: 0, invalidatedTargetIds: [target.targetId] });
        expect(invalidated.events.outboxMessages).toHaveLength(1);
      }),
    60_000,
  );
});
