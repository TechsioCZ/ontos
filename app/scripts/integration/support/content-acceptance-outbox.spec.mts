/*
 * Content publishes Outbox messages and no consumer of it exists yet (D25, D26). The acceptance suite therefore declares
 * one reference consumer module with one worker per published topic. Matching, claiming, attempts, retries and dead
 * deliveries are Core's own Outbox worker entry and runtime over the same database the Content server writes to.
 */
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { Deferred, Effect, Layer, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { makeCoreDatabase, DATABASE_POOLS } from '../../../packages/core-runtime/src/db/client.ts';
import type { DatabaseConfigValue } from '../../../packages/core-runtime/src/db/config.ts';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '../../../packages/core-runtime/src/modules/active-application-composition.ts';
import { defineTenantModuleEntrypoint } from '../../../packages/core-runtime/src/modules/module-entrypoint.ts';
import {
  defineOutboxWorker,
  extractOutboxWorkerSubscriptions,
} from '../../../packages/core-runtime/src/outbox/definition.ts';
import { makeOutboxRepository } from '../../../packages/core-runtime/src/outbox/repository.ts';
import { defineOutboxWorkerEntry } from '../../../packages/core-runtime/src/outbox/process.ts';
import { makeOutboxRuntime, OutboxRuntime } from '../../../packages/core-runtime/src/outbox/runtime.ts';
import {
  OutboxPayloadSchema as externalDomainSchema,
  outboxTopic as externalDomainTopic,
} from '../../../verticals/content/shared/outbox/commerce-content-external-domain-changed-v1.ts';
import {
  OutboxPayloadSchema as publicationSchema,
  outboxTopic as publicationTopic,
} from '../../../verticals/content/shared/outbox/commerce-content-publication-changed-v1.ts';
import {
  OutboxPayloadSchema as bindingSchema,
  outboxTopic as bindingTopic,
} from '../../../verticals/content/shared/outbox/commerce-content-reference-binding-changed-v1.ts';
import {
  OutboxPayloadSchema as selectionSchema,
  outboxTopic as selectionTopic,
} from '../../../verticals/content/shared/outbox/commerce-content-selection-changed-v1.ts';
import type { Signal } from '../../../verticals/content/tests/support/reference-consumer.ts';

export const referenceConsumerModule = 'reference.consumer';

export class ReferenceConsumerRefused extends Schema.TaggedError<ReferenceConsumerRefused>()(
  'ReferenceConsumerRefused',
  { reason: Schema.String },
) {}

/** What the reference consumer does with one delivered signal; a failure makes Core deliver it again. */
export type ReferenceInbox = (signal: Signal) => Effect.Effect<void, ReferenceConsumerRefused>;

const ignore: ReferenceInbox = () => Effect.void;

/** The deliveries of one message: the first and, after a failure, one more before Core gives it up. */
export const REFERENCE_MAX_ATTEMPTS = 2;

export const makeReferenceWorkers = Effect.fn('ContentAcceptance.referenceWorkers')(function* referenceWorkers() {
  const inbox = yield* Ref.make<ReferenceInbox>(ignore);
  const worker = <Payload, Encoded>(name: string, topic: string, payloadSchema: Schema.Codec<Payload, Encoded>) =>
    defineOutboxWorker(
      {
        consumerModuleKey: referenceConsumerModule,
        entrypoint: defineTenantModuleEntrypoint({
          access: 'background',
          authorization: { kind: 'owner_local_background' },
          entrypointKey: `${referenceConsumerModule}.${name}`,
          moduleKey: referenceConsumerModule,
          role: 'worker',
        }),
        leaseDurationMs: 60_000,
        payloadSchema,
        producerModuleKey: 'commerce.content',
        retryPolicy: { initialBackoffMs: 0, maxAttempts: REFERENCE_MAX_ATTEMPTS, maxBackoffMs: 0, multiplier: 1 },
        topic,
        workerKey: `${referenceConsumerModule}.${name}`,
      },
      (payload) => Ref.get(inbox).pipe(Effect.flatMap((handle) => handle({ payloadJson: payload, topic }))),
    );
  const registrations = [
    worker('publication', publicationTopic, publicationSchema),
    worker('selection', selectionTopic, selectionSchema),
    worker('binding', bindingTopic, bindingSchema),
    worker('domain', externalDomainTopic, externalDomainSchema),
  ];
  return { inbox, registrations, subscriptions: extractOutboxWorkerSubscriptions(registrations) };
});

type ReferenceWorkers = Effect.Success<ReturnType<typeof makeReferenceWorkers>>;

/** One matching pass and one polling cycle of the consumer's worker entry, with this inbox receiving. */
export const makeReferenceDispatcher = Effect.fn('ContentAcceptance.referenceDispatcher')(
  function* referenceDispatcher(input: {
    readonly deployment: { readonly appId: string; readonly buildMarker: string };
    readonly runtimeDatabase: DatabaseConfigValue;
    readonly snapshot: ActiveApplicationCompositionSnapshot;
    readonly workers: ReferenceWorkers;
  }) {
    const { executor } = yield* makeCoreDatabase(input.runtimeDatabase, DATABASE_POOLS.ownerRequest);
    const runtime = makeOutboxRuntime(makeOutboxRepository(executor, yield* SecureRandom.SecureRandom));
    const compositionRevision = input.snapshot.composition.revision;
    const entry = defineOutboxWorkerEntry({
      claimOwnerPrefix: 'content-acceptance',
      expectedDeployment: input.deployment,
      layer: Layer.mergeAll(
        Layer.succeed(OutboxRuntime, runtime),
        Layer.succeed(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(input.snapshot)),
        ),
      ),
      registrations: input.workers.registrations,
      subscriptions: input.workers.subscriptions,
    });
    return Effect.fn('ContentAcceptance.dispatch')(function* dispatch(handle: ReferenceInbox = ignore) {
      yield* Ref.set(input.workers.inbox, handle);
      yield* runtime.matchMessages({ compositionRevision });
      const cycle = yield* Deferred.make<boolean, ReferenceConsumerRefused>();
      // The loop is stopped as soon as its first cycle ends; the interval keeps a second one from starting.
      yield* Effect.raceFirst(
        entry.runLoop({
          config: { claimOwner: 'content-acceptance', maxDeliveries: 1000, pollIntervalMs: 3_600_000 },
          health: {
            cycleFailed: Deferred.fail(
              cycle,
              new ReferenceConsumerRefused({ reason: 'The Outbox polling cycle failed' }),
            ).pipe(Effect.asVoid),
            cycleSucceeded: Deferred.succeed(cycle, true).pipe(Effect.asVoid),
          },
        }),
        Deferred.await(cycle),
      );
      yield* Ref.set(input.workers.inbox, ignore);
    });
  },
);
