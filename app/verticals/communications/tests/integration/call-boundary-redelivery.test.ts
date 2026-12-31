import { nativePlatform } from '../support/persistence.fixture.ts';
import { DateTime, Deferred, Effect, Fiber, Layer, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { makeCoreDeliveryWorld, MAX_DELIVERIES } from '../support/core-delivery-world.spec.ts';
import { intentIdAt } from '../support/history-world.ts';
import { faithfulReleaseOf, handoffDouble } from '../support/intake-fixtures.ts';
import { decided, intakeWorld, requestFor } from '../support/intake-world.ts';
import { attemptsOf, recoverableType } from '../support/recovery-world.ts';

/**
 * [#1656] The call boundary under Core's own outbox runtime, at the real time: its claim lease, redelivery and deferral. A
 * worker whose begin acknowledgement is lost, and a stalled worker, before or after its permit, whose claim expires and is
 * reclaimed, never end the delivery as done while the attempt is PREPARED, and no case reaches the adapter twice. An attempt
 * that never got its permit is closed as not attempted once its window has passed (T3-2), and the intent continues by a new
 * attempt. Each case owns a separate database, so their real 30 s claim leases can elapse together.
 *
 * LABELLED doubles: the Messaging Adapter (`handoffDouble`, which counts every call that reaches it) and the owners.
 */

const makeTenant = Effect.fn('CallBoundaryRedelivery.tenant')(function* tenant(
  answer?: Parameters<typeof handoffDouble>[0],
) {
  const handoff = handoffDouble(answer);
  const core = yield* makeCoreDeliveryWorld(yield* DateTime.now);
  const tenantId = yield* core.newTenant();
  const world = yield* intakeWorld(core.database, { tenantId, types: [recoverableType(MAX_DELIVERIES)] });
  const submitted = yield* world.runner.submit(tenantId, requestFor(tenantId));
  const outboxMessageId = yield* core.publish(tenantId, submitted);
  const { decision } = decided(submitted);
  const intentId = yield* intentIdAt(decision.kind === 'MESSAGE_INTENTS' ? decision.intents : []);
  const ports = Layer.merge(world.portsFor(world.types), handoff.layer);
  const deliver = (...[fault, options]: [Parameters<typeof core.cycle>[1]?, Parameters<typeof core.cycle>[2]?]) =>
    core.cycle(ports, fault, options);
  return {
    attempts: attemptsOf(world, intentId),
    deliver,
    delivery: core.delivery(outboxMessageId),
    handoff,
    world,
  };
});

/** How long until the call window of the first attempt, and every backoff before it, has passed on the real clock. */
const untilPastWindowOf = (preparedAt: Date | undefined, now: DateTime.Utc) =>
  Math.max(0, (preparedAt?.getTime() ?? 0) + 31_000 - DateTime.toEpochMillis(now));
/** Longer than Core's first backoff of the generated retry policy. */
const PAST_FIRST_BACKOFF = '1500 millis';

const statesOf = (attempts: readonly { readonly state: string }[]) => attempts.map(({ state }) => state);

it.layer(nativePlatform, { concurrent: true, excludeTestServices: true })(
  'Core redelivery of an attempt that stays PREPARED (#1656)',
  (suite) => {
    suite.effect('a restart before handoff resumes; a restart during submission never submits twice', () =>
      Effect.gen(function* interruptedHandoff() {
        const before = yield* makeTenant();
        const preparing = yield* Deferred.make<null>();
        const { answer } = before.world.release.state;
        before.world.release.state.answer = () => Deferred.succeed(preparing, null).pipe(Effect.andThen(Effect.never));
        const first = yield* before.deliver().pipe(Effect.forkChild);
        yield* Deferred.await(preparing);
        yield* Fiber.interrupt(first);
        expect(before.handoff.calls).toHaveLength(0);
        before.world.release.state.answer = answer;
        expect(yield* before.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect(before.handoff.calls).toHaveLength(1);

        const submitted = yield* Deferred.make<null>();
        const after = yield* makeTenant(() => Deferred.succeed(submitted, null).pipe(Effect.andThen(Effect.never)));
        const second = yield* after.deliver().pipe(Effect.forkChild);
        yield* Deferred.await(submitted);
        yield* Fiber.interrupt(second);
        expect(after.handoff.calls).toHaveLength(1);
        expect(yield* after.deliver()).toMatchObject({ claimed: 1 });
        expect(after.handoff.calls).toHaveLength(1);
      }),
    );

    suite.effect(
      'a lost begin acknowledgement: deferred inside the window without spending the budget, closed as not attempted after it, then one call',
      () =>
        Effect.gen(function* lostBeginAck() {
          const one = yield* makeTenant();
          expect(yield* one.deliver('BEGIN_ACK_LOST', { realTime: true })).toMatchObject({ claimed: 1, retried: 1 });
          const [attempt] = yield* one.attempts;
          expect(attempt?.state).toBe('PREPARED');
          yield* Effect.sleep(PAST_FIRST_BACKOFF);
          // the redelivery waits for the end of the window: Core records a deferral, which spends no attempt
          expect(yield* one.deliver('NONE', { realTime: true })).toMatchObject({ claimed: 1, failed: 0, succeeded: 0 });
          expect(yield* one.delivery).toEqual([{ attemptsCount: 1, status: 'pending' }]);
          // and it cannot be claimed before then
          expect(yield* one.deliver('NONE', { realTime: true })).toMatchObject({ claimed: 0 });
          yield* Effect.sleep(untilPastWindowOf(attempt?.preparedAt, yield* DateTime.now));
          // after the window no permit can be written: the permit table proves nothing was asked (T3-2), and the delivery fails
          expect(yield* one.deliver('NONE', { realTime: true })).toMatchObject({ claimed: 1, failed: 1, succeeded: 0 });
          expect(yield* one.delivery).toEqual([{ attemptsCount: 2, status: 'pending' }]);
          expect(one.handoff.calls).toEqual([]);
          expect(statesOf(yield* one.attempts)).toEqual(['NOT_ATTEMPTED']);
          // the next delivery continues the intent by a new attempt with its own permit
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect(one.handoff.calls).toHaveLength(1);
          expect(statesOf(yield* one.attempts)).toEqual(['NOT_ATTEMPTED', 'ACCEPTED']);
          expect(yield* one.delivery).toMatchObject([{ status: 'done' }]);
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'a stalled owner whose claim expires: reclaimed and deferred, not done after the window, refused when it wakes, one call',
      () =>
        Effect.gen(function* stalledOwner() {
          const one = yield* makeTenant();
          // the owner calls take part of the lease, so the window of the attempt outlives the claim
          const releasing = yield* Deferred.make<null>();
          one.world.release.state.answer = (request) =>
            Deferred.await(releasing).pipe(
              Effect.as(
                ProtectedReleaseAnswer.Released({
                  ...faithfulReleaseOf(request),
                  ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make('fictional')] as const)),
                }),
              ),
            );
          const arrived = yield* Deferred.make<null>();
          const released = yield* Deferred.make<null>();
          const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
          const stalled = yield* Effect.forkChild(
            one.deliver('NONE', {
              beforePermit: Deferred.succeed(arrived, null).pipe(Effect.andThen(Deferred.await(released))),
              realTime: true,
            }),
          );
          yield* Effect.sleep('4 seconds');
          yield* Deferred.succeed(releasing, null);
          yield* Deferred.await(arrived);
          const [attempt] = yield* one.attempts;
          expect(attempt?.state).toBe('PREPARED');
          // the claim of the stalled owner expires, the window of its attempt does not yet
          yield* Effect.sleep(Math.max(0, claimedAt + 31_000 - DateTime.toEpochMillis(yield* DateTime.now)));
          const reclaimed = yield* one.deliver('NONE', { realTime: true });
          const deferred = yield* one.delivery;
          yield* Effect.sleep(untilPastWindowOf(attempt?.preparedAt, yield* DateTime.now));
          const afterWindow = yield* one.deliver('NONE', { realTime: true });
          const failed = yield* one.delivery;
          // the owner is released before anything is asserted, so a failing case never leaves it stalled
          yield* Deferred.succeed(released, null);
          // deferred: the reclaim reuses the abandoned claim’s retry slot and deferral gives it back
          expect(reclaimed).toMatchObject({ claimed: 1, failed: 0, succeeded: 0 });
          expect(deferred).toEqual([{ attemptsCount: 0, status: 'pending' }]);
          expect(afterWindow).toMatchObject({ claimed: 1, failed: 1, succeeded: 0 });
          expect(failed).toEqual([{ attemptsCount: 1, status: 'pending' }]);
          // the late owner wakes with the whole message: refused on the database clock, and its claim is no longer its own
          yield* Effect.exit(Fiber.join(stalled));
          expect(one.handoff.calls).toEqual([]);
          expect(statesOf(yield* one.attempts)).toEqual(['NOT_ATTEMPTED']);
          one.world.release.state.answer = (request) =>
            Effect.succeed(ProtectedReleaseAnswer.Released(faithfulReleaseOf(request)));
          // the next delivery continues the intent by a new attempt with its own permit
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect(one.handoff.calls).toHaveLength(1);
          expect(statesOf(yield* one.attempts)).toEqual(['NOT_ATTEMPTED', 'ACCEPTED']);
          expect(yield* one.delivery).toMatchObject([{ status: 'done' }]);
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'a stall after the committed permit: the reclaimed delivery is not done, and the intent continues when the owner wakes',
      () =>
        Effect.gen(function* stalledAfterPermit() {
          const one = yield* makeTenant();
          const arrived = yield* Deferred.make<null>();
          const released = yield* Deferred.make<null>();
          const stalled = yield* Effect.forkChild(
            one.deliver('NONE', {
              afterPermit: Deferred.succeed(arrived, null).pipe(Effect.andThen(Deferred.await(released))),
              realTime: true,
            }),
          );
          yield* Deferred.await(arrived);
          const [attempt] = yield* one.attempts;
          // past the claim of the stalled owner and past the window of its attempt
          yield* Effect.sleep(untilPastWindowOf(attempt?.preparedAt, yield* DateTime.now));
          const reclaimed = yield* one.deliver('NONE', { realTime: true });
          const failed = yield* one.delivery;
          // the owner is released before anything is asserted, so a failing case never leaves it stalled
          yield* Deferred.succeed(released, null);
          expect(reclaimed).toMatchObject({ claimed: 1, failed: 1, succeeded: 0 });
          expect(failed).toEqual([{ attemptsCount: 1, status: 'pending' }]);
          // the owner wakes with no time left: it records that it never called, into a claim that is no longer its own
          yield* Effect.exit(Fiber.join(stalled));
          expect(one.handoff.calls).toEqual([]);
          expect(statesOf(yield* one.attempts)).toEqual(['NOT_ATTEMPTED']);
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect(one.handoff.calls).toHaveLength(1);
          expect(statesOf(yield* one.attempts)).toEqual(['NOT_ATTEMPTED', 'ACCEPTED']);
          expect(yield* one.delivery).toMatchObject([{ status: 'done' }]);
        }),
      { timeout: 120_000 },
    );
  },
);
