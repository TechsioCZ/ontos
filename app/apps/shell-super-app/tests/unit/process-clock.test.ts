import { NodeServices } from '@effect/platform-node';
import { Duration, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { runToEnd } from '../support/storefront-acceptance/deployments.ts';
import { makeProcessClock } from '../support/storefront-acceptance/process-clock.ts';

/*
 * The preload of a controlled process clock, run in a real child process (E29 w76, S5): the child's `Date.now()` and
 * `new Date()` follow the offset the test writes while it runs, and a child without the test variables is not touched.
 */
const MINUTE = Duration.toMillis(Duration.minutes(1));
const READ = 'process.stdout.write(JSON.stringify([Date.now(), new Date().getTime()]))';

const childClock = (environment: Readonly<Record<string, string>>) =>
  runToEnd({
    args: ['-e', READ],
    directory: process.cwd(),
    environment,
    executable: process.execPath,
    what: 'The clock probe',
  }).pipe(
    Effect.flatMap((output) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Number)))(output.all()),
    ),
    Effect.orDie,
  );

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('a controlled process clock follows the offset the test sets and leaves other processes alone', () =>
    Effect.gen(function* controlledClock() {
      const clock = yield* makeProcessClock();
      const environment = clock.environmentOf('probe', {});
      const [unshifted] = yield* childClock({});
      expect(Math.abs((unshifted ?? 0) - (yield* Effect.clockWith((now) => now.currentTimeMillis)))).toBeLessThan(
        MINUTE,
      );
      const [behindNow, behindDate] = yield* clock.whileBehind(['probe'], Duration.hours(1), childClock(environment));
      const real = yield* Effect.clockWith((now) => now.currentTimeMillis);
      expect(Math.abs((behindNow ?? 0) - (real - 60 * MINUTE))).toBeLessThan(MINUTE);
      expect(Math.abs((behindDate ?? 0) - (real - 60 * MINUTE))).toBeLessThan(MINUTE);
      const [back] = yield* childClock(environment);
      expect(Math.abs((back ?? 0) - real)).toBeLessThan(MINUTE);
    }).pipe(Effect.scoped),
  );
});
