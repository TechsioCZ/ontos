import { loadDatabaseConnectionPair, DATABASE_POOLS } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import type { CallRefusal } from '@app/communications-contracts/message-handoff';
import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Deferred, Effect, Layer, Schema } from 'effect';

import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { deliveryAttemptBindings, deliveryAttemptCalls } from '../../src/database/schema.ts';
import { attemptIdOf } from '../../src/domain/intake/identity.ts';
import {
  HandoffStoreUnavailable,
  processIntentHandoff,
  requireRedeliveryWhenRetryDue,
} from '../../src/handoff/process-intent-handoff.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import {
  workerAuthorizeCallRoutine,
  workerBeginAttemptRoutine,
  workerBindAttemptRoutine,
  workerCloseUnansweredAttemptRoutine,
  workerFinishAttemptRoutine,
} from '../../src/persistence/communications-routines.ts';
import { decideOne, scopedIn } from './history-world.ts';
import type { World } from './history-world.ts';
import type { handoffDouble } from './intake-fixtures.ts';
import { intakeWorld } from './intake-world.ts';
import { makeRuntimeDatabase, nextId } from './persistence.fixture.ts';
import { attemptsOf, recoverableType } from './recovery-world.ts';

/**
 * TEST-ONLY wiring of the call boundary (#1656) on native PostgreSQL: the real step and routines with faults injected between
 * the step's scoped transactions. The Messaging Adapter (`handoffDouble`, which counts every call that reaches it) and the
 * owners are LABELLED doubles.
 */

export type Intent = typeof MessageIntentIdSchema.Type;
type Handoff = ReturnType<typeof handoffDouble>;
export type Processing = Effect.Success<ReturnType<typeof processIntentHandoff>>;

/** A call window short enough to let pass in a test, and long enough for the transactions inside it. */
export const SHORT_LEASE_MS = 2000;
export const PAST_SHORT_LEASE = '2200 millis';
/** The scoped transactions of a step that calls: read, begin, call permit, answer. */
export const BEGIN = 2;
export const PERMIT = 3;
export const ANSWER = 4;

export const refusedEvidence = { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' };
/** The refused evidence with the check of the call boundary that refused it (T3-8). */
export const refusedBy = (refusal: CallRefusal) => ({ ...refusedEvidence, refusal });

/** A world of the recoverable fixture type, unless other types are given. */
export const setup = (types: readonly ReturnType<typeof recoverableType>[] = [recoverableType()]) =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, { types })));

export const stepOf = (
  world: World,
  handoff: Handoff,
  intentId: Intent,
  options?: { readonly callLeaseMs?: number | undefined; readonly scoped?: ScopedRunner | undefined },
) =>
  processIntentHandoff(
    { callLeaseMs: options?.callLeaseMs, intentId, tenantId: world.tenantId },
    options?.scoped ?? scopedIn(world),
  ).pipe(Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff.layer, NodeCrypto.layer)));

/** What Core is told after a step: the tag of the failure that keeps the delivery, or `done`. */
export const deliveryAfter = (processing: Processing) =>
  requireRedeliveryWhenRetryDue(processing).pipe(
    Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'done' as const }),
  );

type Around = <Value, Requirements>(
  transaction: Effect.Effect<Value, HandoffStoreUnavailable, Requirements>,
) => Effect.Effect<Value, HandoffStoreUnavailable, Requirements>;

/** A runner that does something around the transactions `applies` picks, counted from 1. */
const aroundWhen = (world: World, applies: (count: number) => boolean, run: Around): ScopedRunner => {
  let count = 0;
  const real = scopedIn(world);
  return (program) =>
    Effect.suspend(() => {
      count += 1;
      return applies(count) ? run(real(program)) : real(program);
    });
};

/** A runner that does something around its `at`-th transaction. */
export const around = (world: World, at: number, run: Around): ScopedRunner =>
  aroundWhen(world, (count) => count === at, run);

const crashed = () => Effect.fail(new HandoffStoreUnavailable({ reason: 'injected crash' }));

/** The `at`-th transaction never happens, and the worker goes on to the next one. */
export const failsAt = (world: World, at: number) => around(world, at, crashed);

/** The worker is dead from its `at`-th transaction on: nothing of it, not even a clean-up, reaches the store. */
export const diesBefore = (world: World, at: number) => aroundWhen(world, (count) => count >= at, crashed);

/** The transaction commits and its acknowledgement is lost. */
export const ackLost = (world: World, at: number) =>
  around(world, at, (transaction) =>
    transaction.pipe(Effect.andThen(Effect.fail(new HandoffStoreUnavailable({ reason: 'injected lost ack' })))),
  );

/** The transaction commits, its acknowledgement is lost and the worker is dead from then on: no clean-up reaches the store. */
export const ackLostThenDies = (world: World, at: number) => {
  let count = 0;
  const real = scopedIn(world);
  const runner: ScopedRunner = (program) =>
    Effect.suspend(() => {
      count += 1;
      if (count < at) {
        return real(program);
      }
      return count === at
        ? real(program).pipe(Effect.andThen(Effect.fail(new HandoffStoreUnavailable({ reason: 'injected lost ack' }))))
        : crashed();
    });
  return runner;
};

/** A gate a test opens: the stalled program says it arrived and waits to be released. */
export const makeStall = Effect.fnUntraced(function* stall() {
  const arrived = yield* Deferred.make<null>();
  const released = yield* Deferred.make<null>();
  const here = Deferred.succeed(arrived, null).pipe(Effect.andThen(Deferred.await(released)));
  return { arrived: Deferred.await(arrived), here, release: Deferred.succeed(released, null) };
});

export const permitsOf = (world: World, intentId: string) =>
  world.read((tx) => tx.select().from(deliveryAttemptCalls).where(eq(deliveryAttemptCalls.intentId, intentId)));
export const bindingsOf = (world: World, intentId: string) =>
  world.read((tx) => tx.select().from(deliveryAttemptBindings).where(eq(deliveryAttemptBindings.intentId, intentId)));
export const statesOf = (world: World, intentId: string) =>
  attemptsOf(world, intentId).pipe(Effect.map((attempts) => attempts.map(({ state }) => state)));

/** An attempt begun through the routines alone, with no binding yet. */
export const begunAttempt = Effect.fnUntraced(function* begun(world: World, occurrence = 'fixture-occurrence-1') {
  const { intentId, requestId } = yield* decideOne(world, 'customer-1', occurrence);
  const attemptId = yield* attemptIdOf(intentId, 1).pipe(Effect.provide(NodeCrypto.layer));
  yield* world.database.inTenant(world.tenantId, (invoker) =>
    invoker.invoke(workerBeginAttemptRoutine, [intentId, attemptId, 1]),
  );
  return { attemptId, intentId, requestId };
});

export const fixtureBinding = {
  accountRef: 'fixture-account',
  configurationRef: 'fixture-configuration',
  contentDigest: 'fixture-content-digest',
  digestKeyRef: 'fixture-digest-key',
  environment: 'fixture',
  idempotencyKey: 'fixture-idempotency-key',
  providerKey: 'fixture-provider',
};

const AnswerSchema = Schema.Struct({ outcome: Schema.String, remainingMs: Schema.optionalKey(Schema.Number) });

const answered = <Failure>(rows: Effect.Effect<readonly { readonly result: unknown }[], Failure>) =>
  rows.pipe(Effect.flatMap(([row]) => Schema.decodeUnknownEffect(AnswerSchema)(row?.result)));

export const routinesOf = (world: World, { attemptId, intentId }: { attemptId: string; intentId: string }) => ({
  authorize: (leaseMs: number) =>
    answered(
      world.database.inTenant(world.tenantId, (invoker) =>
        invoker.invoke(workerAuthorizeCallRoutine, [intentId, attemptId, leaseMs]),
      ),
    ),
  bind: (value: Record<string, string>) =>
    answered(
      world.database.inTenant(world.tenantId, (invoker) =>
        invoker.invoke(workerBindAttemptRoutine, [intentId, attemptId, value]),
      ),
    ),
  close: answered(
    world.database.inTenant(world.tenantId, (invoker) =>
      invoker.invoke(workerCloseUnansweredAttemptRoutine, [attemptId, 0]),
    ),
  ),
  finish: answered(
    world.database.inTenant(world.tenantId, (invoker) =>
      invoker.invoke(workerFinishAttemptRoutine, [
        attemptId,
        'INDETERMINATE',
        { kind: 'INDETERMINATE', reason: 'timeout' },
      ]),
    ),
  ),
});

/**
 * An attempt id no routine ever saw: a routine for it takes the intent lock and touches no row. `bindIn` binds it in a
 * transaction the test holds open.
 */
export const unknownAttemptOf = Effect.fnUntraced(function* unknown(world: World, intentId: string) {
  const attemptId = yield* nextId;
  return {
    ...routinesOf(world, { attemptId, intentId }),
    bindIn: (invoker: Parameters<Parameters<ScopedRunner>[0]>[0]) =>
      invoker.invoke(workerBindAttemptRoutine, [intentId, attemptId, fixtureBinding]),
  };
});

/**
 * DEFENSIVE FIXTURE, written past every guard as the database owner: a row no routine would write in this order. It exists
 * only to show that a guard of a routine holds on its own, never that production can reach the state.
 */
export const asDatabaseOwner = (statement: ReturnType<typeof sql>) =>
  Effect.gen(function* pastTheGuards() {
    const { admin } = yield* loadDatabaseConnectionPair();
    const { executor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
    yield* executor.transaction((transaction) =>
      transaction
        .execute(sql`set local session_replication_role = replica`)
        .pipe(Effect.andThen(transaction.execute(statement))),
    );
  }).pipe(Effect.scoped);
