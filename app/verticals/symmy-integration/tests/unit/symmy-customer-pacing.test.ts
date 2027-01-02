import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { ConfigProvider, Deferred, Effect, Exit, Fiber, Layer, Option } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { paceSymmyCustomers, SymmyCustomerPaces } from '../../src/persistence/symmy-customer-pacing.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const WAIT = Option.some(60);
const ADMIT = Option.none<number>();
const counted = (effects: number) => Effect.succeed([{ effects }]);
const broken = Effect.fail(new SqlError({ reason: new ConnectionError({ cause: 'Controlled count failure' }) }));

interface CountingDatabase {
  answer: Effect.Effect<readonly object[], SqlError>;
  queries: number;
}
/** Requests of one Tenant in one process, over a database that answers each count as `answer` says. */
const pacing = Effect.fn('SymmyCustomerPacingTest.pacing')(function* pacingFixture(limit?: string) {
  const database: CountingDatabase = {
    answer: counted(0),
    queries: 0,
  };
  const connection = testSqlConnection(() =>
    Effect.suspend(() => {
      database.queries += 1;
      return database.answer;
    }),
  );
  const layer = scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer));
  const executor = yield* testCoreDatabase.pipe(Effect.provideContext(yield* Layer.build(layer)));
  const paces: Effect.Success<typeof SymmyCustomerPaces> = new Map();
  const request = paceSymmyCustomers(executor, { tenantId }).pipe(
    Effect.provideService(SymmyCustomerPaces, paces),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(limit === undefined ? {} : { ONTOS_SYMMY_CUSTOMER_OPEN_EFFECTS_LIMIT: limit }),
    ),
  );
  return { database, request };
});
const limited = '8';
/** Lets every started request run until it waits. */
const settleFibers = Effect.replicateEffect(Effect.yieldNow, 50, { concurrency: 1, discard: true });

it.effect('runs no count and admits whatever is open unless a positive limit is stated', () =>
  Effect.gen(function* dormant() {
    for (const limit of [undefined, '0', '-1', '', 'many']) {
      const { database, request } = yield* pacing(limit);
      database.answer = counted(1_000_000);
      expect(yield* request).toEqual(ADMIT);
      expect(database.queries).toBe(0);
    }
  }),
);

it.effect('makes one count for simultaneous requests without a decision, and all of them use it', () =>
  Effect.gen(function* cold() {
    const { database, request } = yield* pacing(limited);
    const answer = yield* Deferred.make<readonly object[]>();
    database.answer = Deferred.await(answer);
    const requests = yield* Effect.forkChild(Effect.replicateEffect(request, 10, { concurrency: 'unbounded' }));
    yield* settleFibers;
    yield* Deferred.succeed(answer, [{ effects: 9 }]);
    expect(yield* Fiber.join(requests)).toEqual(Array.from({ length: 10 }, () => WAIT));
    expect(database.queries).toBe(1);
  }),
);

it.effect('makes one count for simultaneous requests with an expired decision, which the others use meanwhile', () =>
  Effect.gen(function* expired() {
    const { database, request } = yield* pacing(limited);
    database.answer = counted(9);
    expect(yield* request).toEqual(WAIT);
    yield* TestClock.adjust('30 seconds');
    const answer = yield* Deferred.make<readonly object[]>();
    database.answer = Deferred.await(answer);
    const counting = yield* Effect.forkChild(request);
    yield* settleFibers;
    expect(yield* Effect.replicateEffect(request, 9, { concurrency: 'unbounded' })).toEqual(
      Array.from({ length: 9 }, () => WAIT),
    );
    yield* Deferred.succeed(answer, [{ effects: 6 }]);
    expect(yield* Fiber.join(counting)).toEqual(ADMIT);
    expect(yield* request).toEqual(ADMIT);
    expect(database.queries).toBe(2);
  }),
);

it.effect('admits for 30 seconds after a count that fails or takes too long, then counts again', () =>
  Effect.gen(function* unavailableCount() {
    for (const answer of [broken, Effect.never]) {
      const { database, request } = yield* pacing(limited);
      database.answer = counted(9);
      expect(yield* request).toEqual(WAIT);
      yield* TestClock.adjust('30 seconds');
      database.answer = answer;
      const counting = yield* Effect.forkChild(Effect.exit(request));
      yield* settleFibers;
      yield* TestClock.adjust('2 seconds');
      // Only the request whose own transaction the count broke fails.
      expect(Exit.isFailure(yield* Fiber.join(counting))).toBe(true);
      expect(yield* request).toEqual(ADMIT);
      expect(database.queries).toBe(2);

      database.answer = counted(9);
      yield* TestClock.adjust('30 seconds');
      expect(yield* request).toEqual(WAIT);
      expect(database.queries).toBe(3);
    }
  }),
);

it.effect('admits the requests waiting for a first count that fails, and passes an abandoned count on', () =>
  Effect.gen(function* waitingRequests() {
    const failing = yield* pacing(limited);
    const fail = yield* Deferred.make<readonly object[], SqlError>();
    failing.database.answer = Deferred.await(fail);
    const first = yield* Effect.forkChild(Effect.exit(failing.request));
    yield* settleFibers;
    const second = yield* Effect.forkChild(failing.request);
    yield* settleFibers;
    yield* Deferred.failSync(fail, () => new SqlError({ reason: new ConnectionError({ cause: 'Controlled' }) }));
    expect(Exit.isFailure(yield* Fiber.join(first))).toBe(true);
    expect(yield* Fiber.join(second)).toEqual(ADMIT);
    expect(failing.database.queries).toBe(1);

    const abandoned = yield* pacing(limited);
    abandoned.database.answer = Effect.never;
    const gone = yield* Effect.forkChild(abandoned.request);
    yield* settleFibers;
    const next = yield* Effect.forkChild(abandoned.request);
    yield* settleFibers;
    abandoned.database.answer = counted(9);
    yield* Fiber.interrupt(gone);
    expect(yield* Fiber.join(next)).toEqual(WAIT);
    expect(abandoned.database.queries).toBe(2);
  }),
);
