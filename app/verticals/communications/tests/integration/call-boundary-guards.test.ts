import { HandoffStoreUnavailable } from '../../src/handoff/process-intent-handoff.ts';
import type { MessageTransport } from '@app/communications-contracts/prepared-submission';
import { sql } from 'drizzle-orm';
import { Clock, DateTime, Deferred, Effect, Fiber, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { ingestProviderObservation } from '../../src/history/provider-observations.ts';
import {
  around,
  asDatabaseOwner,
  begunAttempt,
  fixtureBinding,
  makeStall,
  PERMIT,
  permitsOf,
  refusedBy,
  routinesOf,
  setup,
  statesOf,
  stepOf,
  unknownAttemptOf,
} from '../support/call-boundary-world.spec.ts';
import { decideOne, ingest, targetOf } from '../support/history-world.ts';
import { faithfulReleaseOf, handoffDouble } from '../support/intake-fixtures.ts';
import { nativePlatform } from '../support/persistence.fixture.ts';
import { answers, attemptsOf } from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1656] One case per guard of the call boundary, each failing when its guard is removed. Native PostgreSQL, the real step
 * and routines; the Messaging Adapter (which counts every call that reaches it), the owners and the provider evidence are
 * LABELLED doubles, and a row written past the guards is a labelled defensive fixture.
 */

const OBSERVED_AT = DateTime.makeUnsafe(Date.UTC(2026, 10, 30, 12, 0));
const LATER = DateTime.makeUnsafe(Date.UTC(2026, 10, 30, 12, 5));

/** A first attempt the provider refused for now, so the approved rule of the type allows a second. */
const refusedOnce = Effect.fnUntraced(function* refused() {
  const world = yield* setup();
  let answered = 0;
  const handoff = handoffDouble(() => {
    answered += 1;
    return answered === 1 ? answers.rateLimited() : answers.accepted();
  });
  const { intentId } = yield* decideOne(world);
  yield* stepOf(world, handoff, intentId);
  const [first] = yield* attemptsOf(world, intentId);
  return { handoff, intentId, target: targetOf(world, intentId, first?.attemptId ?? ''), world };
});

const conflictingScenario = Effect.gen(function* conflicting() {
  const { handoff, intentId, target, world } = yield* refusedOnce();
  // a non-acceptance proves no presence, so only the conflict of its redelivery can block
  const absent = (observedAt: DateTime.Utc) => step22Double.nonAcceptanceProven(target, { key: 'absent', observedAt });
  expect(yield* ingest(world, absent(OBSERVED_AT))).toBe('RECORDED');
  const processing = yield* stepOf(world, handoff, intentId, {
    scoped: around(world, PERMIT, (transaction) =>
      ingest(world, absent(LATER)).pipe(
        Effect.tap((outcome) => Effect.sync(() => expect(outcome).toBe('CONFLICT'))),
        Effect.orDie,
        Effect.andThen(transaction),
      ),
    ),
  });
  expect(processing).toMatchObject({ evidence: { outcome: refusedBy('BLOCKED') }, followUp: 'CALL_DUE' });
  expect(handoff.calls).toHaveLength(1);
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'what blocks a permit (#1656 M3)',
  (suite) => {
    suite.effect(
      'an unresolved conflict of provider evidence between the begin and the permit: zero further calls',
      () => conflictingScenario,
    );

    // no routine begins an attempt beside an accepted one, so the second row is a fixture
    suite.effect('another attempt of the intent is accepted', () =>
      Effect.gen(function* acceptedSibling() {
        const world = yield* setup();
        const attempt = yield* begunAttempt(world);
        const routines = routinesOf(world, attempt);
        yield* routines.bind(fixtureBinding);
        yield* asDatabaseOwner(
          sql`insert into communications.delivery_attempts
          (attempt_id, tenant_id, intent_id, attempt_number, state, evidence, prepared_at, finished_at)
          values (gen_random_uuid(), ${world.tenantId}, ${attempt.intentId}, 2, 'ACCEPTED',
            '{"kind":"ACCEPTED"}'::jsonb, clock_timestamp(), clock_timestamp())`,
        );
        expect((yield* routines.authorize(30_000)).outcome).toBe('BLOCKED');
      }),
    );
  },
);

/** Long enough for a statement that waits at no lock to have returned, and for the release to take its time. */
const A_MOMENT = '1500 millis';
const SLOW_RELEASE = '3 seconds';

/** Whether the forked program is still waiting after a moment; the holder is released whatever it shows. */
const stillWaiting = <Value, Failure>(fiber: Fiber.Fiber<Value, Failure>, release: Effect.Effect<unknown>) =>
  Effect.sleep(A_MOMENT).pipe(
    Effect.andThen(Effect.sync(() => fiber.pollUnsafe() === undefined)),
    Effect.ensuring(release),
  );

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the intent lock of the permit and of the close (#1656 M3)',
  (suite) => {
    suite.effect('an uncommitted ingest holds the permit back, and the permit then sees what it recorded', () =>
      Effect.gen(function* racingPermit() {
        const { handoff, intentId, target, world } = yield* refusedOnce();
        const acceptance = step22Double.acceptanceProven(target, { key: 'late', observedAt: OBSERVED_AT });
        const stall = yield* makeStall();
        const atPermit = yield* Deferred.make<null>();
        // the ingest records and then holds its transaction open
        const uncommitted = world.database.inTenant(world.tenantId, (invoker) =>
          ingestProviderObservation(invoker, acceptance).pipe(Effect.tap(() => stall.here)),
        );
        const ingesting = yield* Effect.forkChild(Deferred.await(atPermit).pipe(Effect.andThen(uncommitted)));
        // the permit transaction starts once the ingest holds its locks
        const calling = yield* Effect.forkChild(
          stepOf(world, handoff, intentId, {
            scoped: around(world, PERMIT, (transaction) =>
              Deferred.succeed(atPermit, null).pipe(Effect.andThen(stall.arrived), Effect.andThen(transaction)),
            ),
          }),
        );
        yield* stall.arrived;
        expect(yield* stillWaiting(calling, stall.release)).toBe(true);
        yield* Fiber.join(ingesting);
        const processing = yield* Fiber.join(calling);
        expect(processing).toMatchObject({ evidence: { outcome: refusedBy('BLOCKED') } });
        expect(handoff.calls).toHaveLength(1);
      }),
    );

    suite.effect('a transaction that holds only the intent lock holds the close of an unanswered attempt back', () =>
      Effect.gen(function* racingClose() {
        const world = yield* setup();
        const attempt = yield* begunAttempt(world);
        const holder = yield* unknownAttemptOf(world, attempt.intentId);
        const stall = yield* makeStall();
        // binding an attempt that does not exist takes the intent lock and touches no row
        const holding = yield* Effect.forkChild(
          world.database.inTenant(world.tenantId, (invoker) =>
            holder.bindIn(invoker).pipe(Effect.tap(() => stall.here)),
          ),
        );
        yield* stall.arrived;
        const closing = yield* Effect.forkChild(routinesOf(world, attempt).close);
        expect(yield* stillWaiting(closing, stall.release)).toBe(true);
        yield* Fiber.join(holding);
        expect((yield* Fiber.join(closing)).outcome).toBe('CLOSED');
      }),
    );
  },
);

/** A provider that never answers, so only the deadline ends the call. */
const silent = () => handoffDouble(() => Effect.never);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the call is cut at the smaller of the two deadlines (#1656 M3)',
  (suite) => {
    suite.effect(
      'a short window on the database clock under a long local lease',
      () =>
        Effect.gen(function* databaseDeadline() {
          const world = yield* setup();
          const handoff = silent();
          const { intentId } = yield* decideOne(world);
          const startedAt = yield* Clock.currentTimeMillis;
          // DEFENSIVE FIXTURE: a database clock ahead of the worker leaves little of the window
          const processing = yield* stepOf(world, handoff, intentId, {
            scoped: around(world, PERMIT, (transaction) =>
              asDatabaseOwner(
                sql`update communications.delivery_attempts set prepared_at = clock_timestamp() - interval '28500 milliseconds'
                where tenant_id = ${world.tenantId} and intent_id = ${intentId}`,
              ).pipe(Effect.orDie, Effect.andThen(transaction)),
            ),
          });
          expect(processing).toMatchObject({ evidence: { outcome: { reason: 'timeout' } } });
          expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(10_000);
          expect(handoff.calls).toHaveLength(1);
        }),
      { timeout: 60_000 },
    );

    suite.effect(
      'a short rest of the local lease under a long window on the database clock',
      () =>
        Effect.gen(function* localDeadline() {
          const world = yield* setup();
          const handoff = silent();
          const { intentId } = yield* decideOne(world);
          // the release takes three of the four seconds before the attempt is stamped, so its database window ends later
          const releasing = yield* makeStall();
          world.release.state.answer = (request) =>
            releasing.here.pipe(Effect.as(ProtectedReleaseAnswer.Released(faithfulReleaseOf(request))));
          const startedAt = yield* Clock.currentTimeMillis;
          const calling = yield* Effect.forkChild(stepOf(world, handoff, intentId, { callLeaseMs: 4000 }));
          yield* releasing.arrived;
          yield* Effect.sleep(SLOW_RELEASE);
          yield* releasing.release;
          const processing = yield* Fiber.join(calling);
          expect(processing).toMatchObject({ evidence: { outcome: { reason: 'timeout' } } });
          expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(5500);
          expect(handoff.calls).toHaveLength(1);
        }),
      { timeout: 60_000 },
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'no call starts with less time than the transport may take (#1605, #1656 GOLD F5)',
  (suite) => {
    suite.effect(
      'a slow owner leaves less than the transport timeout: refused NO_TIME_LEFT before any permit, nothing called',
      () =>
        Effect.gen(function* slowOwner() {
          const world = yield* setup();
          // the labelled transport declares that its one request may take two seconds
          const handoff = handoffDouble(undefined, undefined, 2000);
          const { intentId } = yield* decideOne(world);
          const releasing = yield* makeStall();
          world.release.state.answer = (request) =>
            releasing.here.pipe(Effect.as(ProtectedReleaseAnswer.Released(faithfulReleaseOf(request))));
          const calling = yield* Effect.forkChild(stepOf(world, handoff, intentId, { callLeaseMs: 4000 }));
          yield* releasing.arrived;
          yield* Effect.sleep(SLOW_RELEASE);
          yield* releasing.release;
          const processing = yield* Fiber.join(calling);
          expect(processing).toMatchObject({ evidence: { outcome: refusedBy('NO_TIME_LEFT') }, followUp: 'CALL_DUE' });
          expect(handoff.calls).toEqual([]);
          expect(yield* permitsOf(world, intentId)).toEqual([]);
          expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
        }),
      { timeout: 60_000 },
    );

    suite.effect('a lease shorter than the transport timeout never takes a permit', () =>
      Effect.gen(function* shortLease() {
        const world = yield* setup();
        const handoff = handoffDouble(undefined, undefined, 60_000);
        const { intentId } = yield* decideOne(world);
        const processing = yield* stepOf(world, handoff, intentId);
        expect(processing).toMatchObject({ evidence: { outcome: refusedBy('NO_TIME_LEFT') }, followUp: 'CALL_DUE' });
        expect(handoff.calls).toEqual([]);
        expect(yield* permitsOf(world, intentId)).toEqual([]);
      }),
    );

    suite.effect('control: a budget that covers the transport timeout calls once', () =>
      Effect.gen(function* covered() {
        const world = yield* setup();
        const handoff = handoffDouble(undefined, undefined, 10_000);
        const { intentId } = yield* decideOne(world);
        const processing = yield* stepOf(world, handoff, intentId);
        expect(processing).toMatchObject({ evidence: { outcome: { kind: 'ACCEPTED' } }, followUp: 'NONE' });
        expect(handoff.calls).toHaveLength(1);
        expect(yield* permitsOf(world, intentId)).toHaveLength(1);
      }),
    );
  },
);

/** LABELLED double: a transport whose binding carries a field the published shape does not have. */
const excessBinding = (handoff: ReturnType<typeof handoffDouble>) => ({
  ...handoff,
  layer: Layer.effect(
    MessageHandoff,
    MessageHandoff.pipe(
      Effect.map((transport): MessageTransport => ({
        bind: (message) =>
          transport.bind(message).pipe(
            Effect.map((bound) => {
              if (bound.kind !== 'BOUND') {
                return bound;
              }
              const binding = { ...bound.binding, apiKey: 'never-stored' };
              return { ...bound, binding };
            }),
          ),
      })),
    ),
  ).pipe(Layer.provide(handoff.layer)),
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a binding that is not the published shape (#1656 M3)',
  (suite) => {
    suite.effect('is a defect of the adapter at the binding itself: nothing is recorded and nothing is called', () =>
      Effect.gen(function* excess() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const failure = yield* Effect.flip(stepOf(world, excessBinding(handoff), intentId));
        expect(failure).toBeInstanceOf(HandoffStoreUnavailable);
        expect(yield* statesOf(world, intentId)).toEqual([]);
        expect(handoff.calls).toEqual([]);
      }),
    );
  },
);
