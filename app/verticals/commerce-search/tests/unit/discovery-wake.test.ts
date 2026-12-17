import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { OutboxWake, OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerLegalEntityScopeFanoutService } from '@app/core-runtime/outbox/worker';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { ProjectionContinuationWakeLive } from '../../src/projection/runner/continuation-wake.ts';
import { recordDiscoveryNotice } from '../../src/projection/runner/notice.ts';
import { recordDiscoveryWake } from '../../src/workers/discovery-wake.ts';
import { outboxWorkers } from '../../src/workers/index.ts';
import { observeContentPublicationChangedWorker } from '../../src/workers/observe-content-publication-changed.worker.ts';
import { observeContentSelectionChangedWorker } from '../../src/workers/observe-content-selection-changed.worker.ts';

/*
 * A Content publication or selection notice reaches the group units through the wake-only intake (D26 design section
 * 4, review finding 1): it brings every verified seller's runner continuation forward and calls no runner routine, so
 * the notice generation and the reconciliation due time stay as they are and no Product lane is re-enrolled. The
 * Product notice intake, by contrast, latches both through `note_runner_wake`.
 */

const tenantId = '0b9f5c1e-7d2a-4c3b-9e8f-1a2b3c4d5e60';
const sellers = ['6f1c2a0e-3b4d-4e5f-8a9b-0c1d2e3f4a51', '6f1c2a0e-3b4d-4e5f-8a9b-0c1d2e3f4a52'];
const context: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  deliveryId: 'delivery',
  domainEventId: 'event',
  messageId: 'message',
  producerModuleKey: 'commerce.content',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.content.publication-changed.v1',
  workerKey: 'commerce.search.observe-content-publication-changed',
};

/** Delivers one notice through `intake`: the routines each seller's scope ran, and the continuation wakes asked. */
const deliver = Effect.fn('test.deliverContentNotice')(function* deliver(intake: typeof recordDiscoveryWake) {
  const routines: string[] = [];
  const wakes: unknown[] = [];
  const fanout: OutboxWorkerLegalEntityScopeFanoutService = {
    forEachScope: (delivery, observe) =>
      Effect.forEach(
        sellers,
        (legalEntityId) =>
          observe({
            completionPublisher: { publish: () => Effect.die('A notice publishes no worker completion') },
            legalEntityId,
            routineInvoker: {
              invoke: (routine) => {
                routines.push(routine.routineKey);
                return Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([
                  { dueAtMs: '0' },
                ]).pipe(Effect.orDie);
              },
            },
            tenantId: delivery.tenantId,
          }),
        { concurrency: 1, discard: true },
      ),
  };
  yield* intake(context).pipe(
    Effect.provideService(OutboxWorkerLegalEntityScopeFanout, fanout),
    Effect.provide(
      ProjectionContinuationWakeLive.pipe(
        Layer.provide(
          Layer.succeed(OutboxWake, {
            advance: (wake) =>
              Effect.sync(() => {
                wakes.push(wake);
                return 1;
              }),
          }),
        ),
      ),
    ),
    Effect.orDie,
  );
  return { routines, wakes };
});

it.effect(
  'a Content notice wakes every seller runner now and leaves the notice generation and Product pass alone',
  () =>
    Effect.gen(function* contentNotice() {
      const noticeAt = DateTime.makeUnsafe('2026-12-17T12:00:00.000Z');
      yield* TestClock.setTime(DateTime.toEpochMillis(noticeAt));
      const now = DateTime.toDateUtc(noticeAt);
      const woken = yield* deliver(recordDiscoveryWake);
      expect(woken.routines).toEqual([]);
      expect(woken.wakes).toEqual(
        sellers.map((seller) => ({
          consumerModuleKey: 'commerce.search',
          payloadEquals: { sellingLegalEntityId: seller },
          producerModuleKey: 'commerce.search',
          tenantId,
          topic: 'commerce.search.projection-work-requested.v1',
          wakeAt: now,
          workerKey: 'commerce.search.run-search-projection-work',
        })),
      );

      // The Product notice intake on the same delivery bumps the generation that restarts the Product pass.
      const latched = yield* deliver(recordDiscoveryNotice);
      expect(latched.routines).toEqual(sellers.map(() => runRoutines.noteRunnerWake.routineKey));
    }),
);

it('registers the Content publication and selection observers in the worker host, on Content contracts topics', () => {
  expect(
    [observeContentPublicationChangedWorker, observeContentSelectionChangedWorker].map(({ descriptor }) => [
      descriptor.producerModuleKey,
      descriptor.topic,
      descriptor.legalEntityScope,
    ]),
  ).toEqual([
    ['commerce.content', 'commerce.content.publication-changed.v1', 'required'],
    ['commerce.content', 'commerce.content.selection-changed.v1', 'required'],
  ]);
  expect(outboxWorkers).toEqual(
    expect.arrayContaining([observeContentPublicationChangedWorker, observeContentSelectionChangedWorker]),
  );
});
