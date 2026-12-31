import { defineDatabaseIdentityEnrollment, makeDatabaseIdentityEnrollmentLive } from '@app/core-runtime';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { Context, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { makeChannelPublicationApiRuntime } from '../../../api/index.ts';
import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import { RecordInvalidationPayloadSchema } from '../../../shared/action-contracts.ts';
import { createTargetAction } from '../../../src/actions/create-target.action.ts';
import { PublicationContextSchema } from '../../../src/domain/context.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  GenerationAttemptIdSchema,
  InvalidationSequenceSchema,
  PublicationRevisionIdSchema,
  PublicationTargetIdSchema,
  PublicationTenantIdSchema,
} from '../../../src/domain/identifiers.ts';
import { stagingOver } from '../../../src/lifecycle/staging.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import { FeedStateTenant } from '../../../src/refresh/feed-state.ts';
import { RefreshSystemActions } from '../../../src/refresh/system-actions.ts';
import { channelPublicationSystemWorkloads } from '../../../src/refresh/system-workloads.ts';
import { targetOperationsService } from '../../../src/services/target-operations.service.ts';
import { channelPublicationWorkerLayer } from '../../../src/worker-host/entry.ts';
import { artifactOf, builtOf, indexListing, textBytes } from '../../support/lifecycle-world.fixture.ts';
import { mountChannelPublication } from '../../support/operator-http.fixture.ts';
import { feedContextPayload, operatorOwners, sitemapContextPayload } from '../../support/operator-owners.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The system Actions as the worker process runs them (#1738, #1739, #1741): the entry's own layer over Core's schema,
 * SpiceDB and the published composition, with the Tenant's system Principals enrolled or not. The Principals and their
 * bindings are written by the administrator; Core's enrollment Action, which writes the same rows, is Core's to prove.
 */

const services = Layer.mergeAll(
  makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
  NodeServices.layer,
  NodeCrypto.layer,
  Reactivity.layer,
);
const workloadKeys = channelPublicationSystemWorkloads.map(({ jobKey }) => jobKey);

const Count = Schema.Array(Schema.Struct({ n: Schema.Number }));
const Holds = Schema.Struct({ holds: Schema.optionalKey(Schema.Array(Schema.String)) });
const NOT_ENROLLED = [
  'REFRESH_SCHEDULER_NOT_ENROLLED',
  'REVISION_BUILDER_NOT_ENROLLED',
  'SIGNAL_INTAKE_NOT_ENROLLED',
  'WITHDRAWAL_WORKER_NOT_ENROLLED',
];

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication system Actions',
  (suite) => {
    suite.effect(
      'run under the enrolled system Principal of the Tenant, and not without it or with the module stopped',
      () =>
        Effect.gen(function* systemActions() {
          const mounted = yield* mountChannelPublication(makeChannelPublicationApiRuntime);
          const { manager, tenantId } = yield* mounted.newTenant;
          const worker = yield* Layer.build(channelPublicationWorkerLayer);
          const actions = Context.get(worker, RefreshSystemActions);
          // The generated layer binds builders over the feed state that fails closed, and the entry's merge order
          // replaces them: what the workers use must read this database, where the unknown target holds no registration.
          const unknown = yield* uuid;
          const { context } = yield* feedContextPayload;
          const answered = yield* Context.get(worker, OutputBuilders)
            .build({
              activationEpoch: ActivationEpochSchema.make(1),
              attemptId: GenerationAttemptIdSchema.make(yield* uuid),
              configurationVersion: ConfigurationVersionSchema.make(1),
              context: yield* Schema.decodeUnknownEffect(PublicationContextSchema)(context),
              invalidationSequenceSeen: InvalidationSequenceSchema.make(0),
              targetId: PublicationTargetIdSchema.make(unknown),
              tenantId: PublicationTenantIdSchema.make(tenantId),
            })
            .pipe(Effect.updateService(FeedStateTenant, () => Option.some(tenantId)));
          expect(answered).toHaveProperty('code', 'FEED_STATE_REFUSED');
          expect(answered).toHaveProperty('detail', expect.stringContaining('CONFIGURATION_INVALID'));
          const countOf = (table: string) =>
            mounted.administrator
              .unsafe(`SELECT count(*)::int AS n FROM channel_publication.${table} WHERE tenant_id = $1`, [tenantId])
              .pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Count)),
                Effect.map(([row]) => row?.n),
                Effect.orDie,
              );

          const stated = yield* sitemapContextPayload;
          const payload = yield* Schema.decodeUnknownEffect(CreateTargetPayloadSchema)(stated);
          const owners = yield* Layer.build(operatorOwners);
          const targetId = yield* mounted.inTenant(tenantId, (transaction) =>
            Effect.gen(function* seed() {
              const operations = yield* targetOperationsService(transaction);
              const collector = createActionCollector(
                createTargetAction.descriptor.domainEvents,
                'commerce.channel-publication',
                createTargetAction.descriptor.accessEvidencePolicy,
              );
              const created = yield* operations.createTarget({ collector, payload, principalId: manager.principalId });
              return PublicationTargetIdSchema.make(created.targetId);
            }).pipe(Effect.provideContext(owners)),
          );
          const admit = actions.admitScheduledRefresh(
            { idempotencyKey: `seam.admit:${targetId}`, tenantId },
            {
              targetId,
            },
          );

          // Nobody is enrolled: the workload is refused and nothing is written.
          const requested = yield* countOf('refresh_intent');
          const unenrolled = yield* admit.pipe(Effect.flip);
          expect(unenrolled).toMatchObject({ failure: 'SystemPrincipalContextDeniedError', refused: true });
          expect(yield* countOf('refresh_intent')).toBe(requested);
          // The status Read says why nothing is being done: no workload is enrolled.
          const holdsNow = mounted.read(manager, 'status-summary', { targetId }).pipe(
            Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Holds)(body)),
            Effect.map(({ holds }) => holds ?? []),
            Effect.orDie,
          );
          expect(yield* holdsNow).toEqual(NOT_ENROLLED);

          for (const workload of workloadKeys) {
            const principalId = yield* uuid;
            yield* mounted.administrator`INSERT INTO core.principals
              (principal_id, tenant_id, kind, display_name, status, system_workload_key)
              VALUES (${principalId}, ${tenantId}, 'system', ${workload}, 'active', ${workload})`;
            yield* mounted.administrator`INSERT INTO core.access_workload_bindings
              (binding_id, incarnation, principal_id, tenant_id, status, workload_key)
              VALUES (${yield* uuid}, ${yield* uuid}, ${principalId}, ${tenantId}, 'active', ${workload})`;
          }

          yield* admit;
          const admitted = yield* countOf('refresh_intent');
          expect(admitted).toBe((requested ?? 0) + 1);
          // The same occasion again is one admission.
          yield* admit;
          expect(yield* countOf('refresh_intent')).toBe(admitted);
          expect(yield* holdsNow).toEqual([]);
          // Work that has waited far longer than a tick is named, whatever keeps it waiting.
          yield* mounted.administrator`UPDATE channel_publication.refresh_schedule
            SET next_due_at = now() - interval '1 day' WHERE tenant_id = ${tenantId}`;
          expect(yield* holdsNow).toEqual(['REFRESH_OVERDUE']);
          // A request nothing answered, as after a delivery Core gave up on.
          yield* mounted.administrator`INSERT INTO channel_publication.refresh_intent
            (tenant_id, id, target_id, activation_epoch, business_intent_key, kind, requested_at)
            SELECT tenant_id, gen_random_uuid(), target_id, activation_epoch, 'seam:unanswered', kind,
                   now() - interval '1 day'
              FROM channel_publication.refresh_intent WHERE tenant_id = ${tenantId} AND target_id = ${targetId} LIMIT 1`;
          expect(yield* holdsNow).toEqual(['REFRESH_OVERDUE', 'REFRESH_REQUEST_UNANSWERED']);

          const [attempt] = yield* mounted.administrator`
            INSERT INTO channel_publication.generation_attempt
              (tenant_id, id, target_id, generation_sequence, activation_epoch, configuration_version, invalidation_sequence_seen, lease_expires_at, lease_holder)
            SELECT tenant_id, gen_random_uuid(), id, 1, activation_epoch, current_configuration_version, invalidation_sequence, now() + interval '5 minutes', 'seam'
              FROM channel_publication.publication_target WHERE tenant_id = ${tenantId} AND id = ${targetId}
            RETURNING id::text AS id`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))),
          );
          const built = yield* builtOf([
            yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([]))),
          ]);
          const staged = yield* mounted.inTenant(tenantId, (transaction) =>
            stagingOver(transaction).stage({
              attemptId: attempt?.id ?? '',
              contextVerified: true,
              fencingToken: 1,
              outcome: built,
            }),
          );
          expect(Predicate.isTagged(staged, 'Staged')).toBe(true);
          const revisionId = PublicationRevisionIdSchema.make(
            Predicate.isTagged(staged, 'Staged') ? staged.revisionId : '',
          );
          const issue = actions.issueRevision({ idempotencyKey: `seam.issue:${revisionId}`, tenantId }, { revisionId });
          expect(yield* issue).toEqual({ outcome: 'ISSUED' });
          expect(yield* issue).toEqual({ outcome: 'ISSUED' });
          expect(yield* countOf('published_revision')).toBe(1);

          const invalidation = yield* Schema.decodeUnknownEffect(RecordInvalidationPayloadSchema)({
            channel: stated.context.channel,
            observedAt: '2026-12-12T00:00:00.000Z',
            owner: 'CONTENT',
            reason: 'REVOCATION',
            signalKey: `seam:${targetId}`,
            storefrontApplicationId: stated.context.application.storefrontApplicationId,
          });
          yield* actions.recordInvalidation({ idempotencyKey: `seam.signal:${targetId}`, tenantId }, invalidation);
          expect(yield* countOf('invalidation')).toBe(1);

          // A stopped module refuses the worker as it refuses everyone.
          yield* mounted.setModuleState(tenantId, 'quarantined');
          const stopped = yield* actions
            .admitScheduledRefresh({ idempotencyKey: `seam.stopped:${targetId}`, tenantId }, { targetId })
            .pipe(Effect.flip);
          expect(stopped).toMatchObject({ failure: 'ModuleStateDeniedError', refused: true });
          yield* mounted.setModuleState(tenantId, 'active');

          // The withdrawal of a retired application's sitemap runs under its own workload, through Core.
          yield* actions.withdrawTarget(
            { idempotencyKey: `seam.withdraw:${targetId}`, tenantId },
            { activationEpoch: ActivationEpochSchema.make(1), targetId },
          );
          expect(yield* countOf('withdrawal')).toBe(1);
          expect(yield* countOf('published_revision')).toBe(0);

          // An ended binding refuses its workload from the next call on.
          yield* mounted.administrator`UPDATE core.access_workload_bindings
            SET status = 'revoked', revoked_at = now() WHERE tenant_id = ${tenantId}`;
          const ended = yield* actions
            .admitScheduledRefresh({ idempotencyKey: `seam.ended:${targetId}`, tenantId }, { targetId })
            .pipe(Effect.flip);
          expect(ended.refused).toBe(true);
        }),
      120_000,
    );
  },
);
