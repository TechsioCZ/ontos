import { DateTime, Duration, Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  trustedNow,
  trustedNowAtEarliest,
  trustedNowAtLatest,
  withTrustedClock,
} from '../../src/operations/transaction-time.ts';
import { testCoreDatabase } from '../../src/testing/owner-evidence.ts';
import { scriptedPgClientLayer, testSqlConnection } from '../../src/testing/scripted-pg-client.ts';

const databaseStart = DateTime.makeUnsafe('2026-12-31T10:00:00.000Z');

/** A database whose clock starts at `databaseStart` and whose answer takes `delay` each way; this process is `skew` off it. */
const skewedDatabase = Effect.fnUntraced(function* skewedDatabase(skew: number, delay: Duration.Input = 0) {
  yield* TestClock.setTime(DateTime.toEpochMillis(databaseStart) + skew);
  let statements = 0;
  const databaseNow = DateTime.now.pipe(Effect.map(DateTime.subtractDuration(Duration.millis(skew))));
  const connection = testSqlConnection(() =>
    Effect.gen(function* answer() {
      statements += 1;
      yield* TestClock.adjust(delay);
      const operationAt = DateTime.toDateUtc(yield* databaseNow);
      yield* TestClock.adjust(delay);
      return [{ operation_at: operationAt }];
    }),
  );
  const client = yield* Layer.build(
    Effect.succeed(connection).pipe(scriptedPgClientLayer, Layer.provide(Reactivity.layer)),
  );
  const executor = yield* testCoreDatabase.pipe(Effect.provideContext(client));
  return { databaseNow, onRequest: withTrustedClock(executor), statements: () => statements };
});

it.effect.each([-300_000, -20, 0, 20, 300_000])(
  'asks the database once for a whole request and never finds a proof of that request in the future, %i ms off it',
  (skew) =>
    Effect.gen(function* oneInstant() {
      const { databaseNow, onRequest, statements } = yield* skewedDatabase(skew, '15 millis');
      yield* onRequest(
        Effect.gen(function* request() {
          for (let step = 0; step < 20; step += 1) {
            const written = yield* trustedNowAtEarliest;
            // Another owner issues a proof now, on the clock of the database.
            const issuedElsewhere = yield* databaseNow;
            expect(DateTime.isLessThanOrEqualTo(written, issuedElsewhere)).toBe(true);
            expect(DateTime.isGreaterThanOrEqualTo(yield* trustedNowAtLatest, issuedElsewhere)).toBe(true);
            yield* TestClock.adjust('20 millis');
          }
        }),
      );
      expect(statements()).toBe(1);
    }),
);

it.effect('never lets the times of one request run backwards, and asks again once an instant is a second old', () =>
  Effect.gen(function* monotonicInstants() {
    const { onRequest, statements } = yield* skewedDatabase(0, '40 millis');
    yield* onRequest(
      Effect.gen(function* request() {
        let previous = yield* trustedNow;
        for (let step = 0; step < 12; step += 1) {
          const next = yield* step % 3 === 0 ? trustedNow : trustedNowAtEarliest;
          expect(DateTime.isGreaterThanOrEqualTo(next, previous)).toBe(true);
          previous = next;
          yield* TestClock.adjust('5 millis');
        }
        const asked = statements();
        yield* trustedNowAtLatest;
        expect(statements()).toBe(asked);
        yield* TestClock.adjust('1 second');
        yield* trustedNowAtLatest;
        expect(statements()).toBe(asked + 1);
      }),
    );
  }),
);

it.effect('shares no instant between two requests', () =>
  Effect.gen(function* separateRequests() {
    const { onRequest, statements } = yield* skewedDatabase(0);
    yield* onRequest(trustedNowAtLatest);
    yield* onRequest(trustedNowAtLatest);
    expect(statements()).toBe(2);
  }),
);
