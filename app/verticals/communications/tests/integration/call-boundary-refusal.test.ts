import { loadDatabaseConnectionPair, DATABASE_POOLS } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { sql } from 'drizzle-orm';
import { Layer, Cause, Deferred, Effect, Exit, Fiber } from 'effect';
import { expect, it } from 'effect-rstest';

import { HandoffStoreUnavailable } from '../../src/handoff/process-intent-handoff.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import {
  workerBindAttemptRoutine,
  workerRecordRecoveryEvaluationRoutine,
} from '../../src/persistence/communications-routines.ts';
import {
  ackLost,
  ANSWER,
  around,
  asDatabaseOwner,
  BEGIN,
  deliveryAfter,
  diesBefore,
  failsAt,
  makeStall,
  PERMIT,
  permitsOf,
  refusedBy,
  setup,
  statesOf,
  stepOf,
} from '../support/call-boundary-world.spec.ts';
import type { Intent } from '../support/call-boundary-world.spec.ts';
import { diagnostics } from '../support/diagnostics.ts';
import { decideOne, scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { nativePlatform } from '../support/persistence.fixture.ts';
import { answers, attemptsOf, kindOf } from '../support/recovery-world.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1656] What refuses a call and what the holder of a bound message records when it never made it: native PostgreSQL, the
 * real step and routines, faults injected between the transactions. The Messaging Adapter (which counts every call that
 * reaches it) and the owners are LABELLED doubles.
 */

const PROVEN_STOP = [{ category: 'SOURCE_STALE', cause: 'SOURCE_NO_LONGER_VALID', proven: true }];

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
  return { firstAttemptId: first?.attemptId ?? '', handoff, intentId, world };
});

const recoveryStop = (world: World, intentId: Intent, basisAttemptId: string) =>
  world.database.inTenant(world.tenantId, (invoker) =>
    invoker.invoke(workerRecordRecoveryEvaluationRoutine, [
      intentId,
      basisAttemptId,
      'STOPPED',
      'SOURCE_NO_LONGER_VALID',
      PROVEN_STOP,
    ]),
  );

const handoffStopFixture = (world: World, intentId: Intent) =>
  asDatabaseOwner(
    sql`insert into communications.intent_handoff_stops (tenant_id, intent_id, evaluation_seq, reasons, recorded_at)
      values (${world.tenantId}, ${intentId}, 1, ${JSON.stringify(PROVEN_STOP)}::jsonb, clock_timestamp())`,
  );

const notPendingFixture = (world: World, intentId: Intent) =>
  asDatabaseOwner(
    sql`update communications.message_intents set status = 'SUPPRESSED', reason = 'FIXTURE'
      where tenant_id = ${world.tenantId} and intent_id = ${intentId}`,
  );

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the permit honours every stop the retry begin honours (#1656 M1)',
  (suite) => {
    suite.effect(
      'a proven recovery stop recorded between the begin and the permit: zero calls, then already stopped',
      () =>
        Effect.gen(function* stoppedRetry() {
          const { firstAttemptId, handoff, intentId, world } = yield* refusedOnce();
          const processing = yield* stepOf(world, handoff, intentId, {
            scoped: around(world, PERMIT, (transaction) =>
              recoveryStop(world, intentId, firstAttemptId).pipe(Effect.orDie, Effect.andThen(transaction)),
            ),
          });
          expect(processing).toMatchObject({ evidence: { outcome: refusedBy('BLOCKED') }, followUp: 'CALL_DUE' });
          expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('SKIPPED:ALREADY_STOPPED');
          expect(handoff.calls).toHaveLength(1);
          expect(yield* statesOf(world, intentId)).toEqual(['REJECTED', 'NOT_ATTEMPTED']);
          expect(yield* permitsOf(world, intentId)).toHaveLength(1);
        }),
    );

    // no routine records these two while an attempt is PREPARED; the retry begin checks both, so the permit does too
    suite.effect.each([
      ['a proven handoff stop', handoffStopFixture],
      ['an intent that is no longer pending', notPendingFixture],
    ] as const)('%s between the begin and the permit: zero calls', ([, change]) =>
      Effect.gen(function* defensive() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const processing = yield* stepOf(world, handoff, intentId, {
          scoped: around(world, PERMIT, (transaction) =>
            change(world, intentId).pipe(Effect.orDie, Effect.andThen(transaction)),
          ),
        });
        expect(processing).toMatchObject({ evidence: { outcome: refusedBy('BLOCKED') }, followUp: 'CALL_DUE' });
        expect(handoff.calls).toEqual([]);
        expect(yield* permitsOf(world, intentId)).toEqual([]);
      }),
    );
  },
);

/** Runs the step and shuts it down, as a stopping process would, once `reached`. */
const shutDownWhen = <Value, Failure>(program: Effect.Effect<Value, Failure>, reached: Effect.Effect<unknown>) =>
  Effect.gen(function* shutdown() {
    const fiber = yield* Effect.forkChild(program);
    yield* reached;
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    return Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
  });

/**
 * TEST-ONLY: a deferred constraint trigger, for this Tenant alone, makes the COMMIT that inserts an attempt take a while,
 * so a shutdown can arrive exactly while the begin is committing.
 */
const slowBeginCommit = <Value, Failure, Requirements>(
  world: World,
  program: Effect.Effect<Value, Failure, Requirements>,
) => {
  const drop = asDatabaseOwner(
    sql`drop trigger if exists test_slow_begin_commit on communications.delivery_attempts`,
  ).pipe(Effect.andThen(asDatabaseOwner(sql`drop function if exists public.test_slow_begin_commit()`)), Effect.orDie);
  return asDatabaseOwner(
    sql`create function public.test_slow_begin_commit() returns trigger language plpgsql
      as $$ begin perform pg_sleep(1.5); return null; end $$`,
  ).pipe(
    Effect.andThen(
      asDatabaseOwner(
        sql.raw(`create constraint trigger test_slow_begin_commit after insert on communications.delivery_attempts
          deferrable initially deferred for each row when (new.tenant_id = '${world.tenantId}')
          execute function public.test_slow_begin_commit()`),
      ),
    ),
    Effect.andThen(program),
    Effect.ensuring(drop),
  );
};

/** Waits until a COMMIT of this database sleeps in that trigger. */
const beginCommitting = Effect.gen(function* watchCommit() {
  const { admin } = yield* loadDatabaseConnectionPair();
  const { executor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
  // every turn is one round trip to the database, which is the only wait; the test timeout bounds the loop
  let committing = false;
  while (!committing) {
    const rows = yield* executor.execute(
      sql`select pid from pg_stat_activity
        where datname = current_database() and wait_event = 'PgSleep' and query ilike 'commit%'`,
      'objects',
    );
    committing = rows.length > 0;
  }
}).pipe(Effect.scoped, Effect.orDie);

type Invoker = Parameters<Parameters<ScopedRunner>[0]>[0];

const stallingAfterBind = (invoker: Invoker, stall: Effect.Effect<unknown>): Invoker => ({
  invoke: (routine, args) =>
    invoker
      .invoke(routine, args)
      .pipe(Effect.tap(() => (Object.is(routine, workerBindAttemptRoutine) ? stall : Effect.void))),
});

/**
 * Stalls inside the begin's own statements, after its binding, so a shutdown cuts it exactly where a statement of the begin
 * would be cut.
 */
const stallingInTheBegin = (world: World, stall: Effect.Effect<unknown>): ScopedRunner => {
  const real = scopedIn(world);
  let transactions = 0;
  return (program) => {
    transactions += 1;
    return transactions === BEGIN ? real((invoker) => program(stallingAfterBind(invoker, stall))) : real(program);
  };
};

const shutDownScenario = (permits: number) =>
  Effect.gen(function* shutDown() {
    const world = yield* setup();
    const handoff = handoffDouble();
    const { intentId } = yield* decideOne(world);
    const stall = yield* makeStall();
    const program = stepOf(world, handoff, intentId, {
      scoped: around(world, PERMIT, (transaction) =>
        permits === 0 ? stall.here.pipe(Effect.andThen(transaction)) : transaction.pipe(Effect.tap(() => stall.here)),
      ),
    });
    expect(yield* shutDownWhen(program, stall.arrived)).toBe(true);
    expect(handoff.calls).toEqual([]);
    expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
    expect(yield* permitsOf(world, intentId)).toHaveLength(permits);
  });

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the holder that never called records so, and the intent continues (#1656 M2)',
  (suite) => {
    suite.effect.each([
      ['the permit transaction rolls back', failsAt, 0],
      ['the permit commits and its acknowledgement is lost', ackLost, 1],
    ] as const)('%s: NOT_ATTEMPTED, then one call by a new attempt', ([, fault, permits]) =>
      Effect.gen(function* failedPermit() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const failed = stepOf(world, handoff, intentId, { scoped: fault(world, PERMIT) });
        expect(Exit.isFailure(yield* Effect.exit(failed))).toBe(true);
        expect(handoff.calls).toEqual([]);
        expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
        expect((yield* attemptsOf(world, intentId))[0]?.evidence).toEqual(refusedBy('PERMIT_NOT_CONFIRMED'));
        expect(yield* permitsOf(world, intentId)).toHaveLength(permits);
        expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(handoff.calls).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED', 'ACCEPTED']);
      }),
    );

    suite.effect.each([
      ['between the begin and the permit', 0],
      ['between the committed permit and the call', 1],
    ] as const)('a shutdown %s: it stays a shutdown and records NOT_ATTEMPTED', ([, permits]) =>
      shutDownScenario(permits),
    );

    suite.effect(
      'a shutdown while the begin is committing: NOT_ATTEMPTED once it committed, never a lone PREPARED',
      () =>
        Effect.gen(function* shutDownInCommit() {
          const world = yield* setup();
          const handoff = handoffDouble();
          const { intentId } = yield* decideOne(world);
          const exit = yield* slowBeginCommit(
            world,
            Effect.suspend(() => shutDownWhen(stepOf(world, handoff, intentId), beginCommitting)),
          );
          expect(exit).toBe(true);
          expect(handoff.calls).toEqual([]);
          expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
          expect((yield* attemptsOf(world, intentId))[0]?.evidence).toEqual(refusedBy('PERMIT_NOT_CONFIRMED'));
          expect(yield* permitsOf(world, intentId)).toEqual([]);
          expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('HANDED_OFF');
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect('a shutdown while the begin still runs its statements rolls the whole begin back', () =>
      Effect.gen(function* shutDownInBegin() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const stall = yield* makeStall();
        const scoped = stallingInTheBegin(world, stall.here);
        expect(yield* shutDownWhen(stepOf(world, handoff, intentId, { scoped }), stall.arrived)).toBe(true);
        expect(handoff.calls).toEqual([]);
        expect(yield* statesOf(world, intentId)).toEqual([]);
      }),
    );

    suite.effect('a shutdown while the call is in flight records nothing: the effect stays unknown', () =>
      Effect.gen(function* inFlight() {
        const world = yield* setup();
        const { intentId } = yield* decideOne(world);
        const reached = yield* Deferred.make<null>();
        const handoff = handoffDouble(() => Deferred.succeed(reached, null).pipe(Effect.andThen(Effect.never)));
        expect(yield* shutDownWhen(stepOf(world, handoff, intentId), Deferred.await(reached))).toBe(true);
        expect(handoff.calls).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      }),
    );

    suite.effect('an answer that cannot be saved is never turned into "not attempted"', () =>
      Effect.gen(function* lostSave() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        yield* Effect.exit(stepOf(world, handoff, intentId, { scoped: failsAt(world, ANSWER) }));
        expect(handoff.calls).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      }),
    );
  },
);

const linesOf = (logs: readonly string[], code: string) => logs.filter((line) => line.includes(code));

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a refused call says why, in one closed line (#1656 L3)',
  (suite) => {
    suite.effect.each([
      ['NO_TIME_LEFT', 0],
      ['PERMIT_NOT_CONFIRMED', 30_000],
    ] as const)('%s', ([refusal, callLeaseMs]) =>
      Effect.gen(function* said() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const seen = diagnostics();
        yield* seen.capture(
          Effect.exit(
            stepOf(world, handoff, intentId, {
              callLeaseMs,
              scoped: refusal === 'PERMIT_NOT_CONFIRMED' ? failsAt(world, PERMIT) : undefined,
            }),
          ),
        );
        const [attempt] = yield* attemptsOf(world, intentId);
        const lines = linesOf(seen.logs, 'CALL_REFUSED');
        expect(lines).toHaveLength(1);
        expect(
          [attempt?.attemptId ?? 'none', intentId, world.tenantId, refusal].filter(
            (part) => !(lines[0] ?? '').includes(part),
          ),
        ).toEqual([]);
      }),
    );

    suite.effect('a refusal that cannot be recorded either is said, and the delivery keeps its own failure', () =>
      Effect.gen(function* notSaved() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId } = yield* decideOne(world);
        const seen = diagnostics();
        const failure = yield* seen.capture(
          Effect.flip(stepOf(world, handoff, intentId, { scoped: diesBefore(world, PERMIT) })),
        );
        expect(failure).toBeInstanceOf(HandoffStoreUnavailable);
        expect(linesOf(seen.logs, 'CALL_REFUSAL_NOT_SAVED')).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
        expect(yield* deliveryAfter(yield* stepOf(world, handoff, intentId))).toBe('OutboxWorkerDeferred');
        expect(handoff.calls).toEqual([]);
      }),
    );
  },
);
