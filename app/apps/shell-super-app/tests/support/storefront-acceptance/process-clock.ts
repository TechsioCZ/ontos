import { pathToFileURL } from 'node:url';

import { Duration, Effect, FileSystem, Path } from 'effect';

/*
 * Controlled process clocks of the composed world (E29 #1906, S5): the test gives the processes of owners a clock that
 * is the wall clock plus an offset the test sets while they run. The mechanism is a preload written into the run's directory,
 * loaded into an owner by the `NODE_OPTIONS` this file adds to the environment of a unit (the world's `unitEnvironment`
 * option) and obeyed through one control file per unit. It is test wiring only: nothing in a production entry reads it.
 *
 * What it can and cannot do is a property of the system, not of this file (found by running it, E29 w76):
 *
 * - It does move the `Date`-based clock of the processes it is given, which is where the Effect `Clock`/`DateTime.now` of
 *   Cart (inactivity, `recordedAt`), Customer Context (Guest session issue and expiry) and Core (an Action's
 *   `completedAt`, the 7-day saved-reply window) read time. A unit test proves that on a real child process.
 * - It cannot drive a boundary of days across the composed world. Every cross-process proof carries a window stamped by the
 *   ISSUER's clock and read on the receiver's: the external-identity admission (`observedAt <= now < expiresAt`,
 *   `verifier.ts` `isFresh`), the Application Composition lease (`observedAt <= now < validUntil`), the Cart's assertion
 *   redemption (`exp + skew <= now` is a replay). A receiver whose clock is behind by more than seconds refuses every
 *   governed request 401 `unauthenticated` (Cart `verify-purchase-candidate`); one that is ahead refuses as expired. And
 *   the SQL side does not move at all: `trust.register_gateway_scope_grant` and `trust.establish_gateway_scope` compare an
 *   assertion's expiry with `clock_timestamp()` (and require it within 330 s of it), the Cart's redemption statement does
 *   the same. Moving every process by the same offset fails at those routines instead. So a 30-day Cart, a 25-hour Guest
 *   session and the 7-day window stay SQL-aged (SUBSTITUTED) until Core can be given its clock as a service the world
 *   provides (a production change: the SQL trust windows would have to take the process's instant as an argument).
 */

/*
 * The preload is written into the run's own directory when the clock is made, from this text: it is plain JavaScript that
 * must read the ambient `Date` and environment, which the linted sources of the repository may not, and it never exists as
 * a source file of the repository for anything to import. It does nothing unless both test variables are set.
 */
const PRELOAD_SOURCE = `import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const controlFile = process.env.ONTOS_TEST_PROCESS_CLOCK_FILE;
if (process.env.ONTOS_TEST_PROCESS_CLOCK === 'enabled' && controlFile) {
  const RealDate = Date;
  let offsetMillis = 0;
  let readAt = Number.NEGATIVE_INFINITY;
  const shiftedNow = () => {
    const at = performance.now();
    if (at - readAt >= 25) {
      readAt = at;
      try {
        const parsed = Number(readFileSync(controlFile, 'utf8').trim());
        offsetMillis = Number.isFinite(parsed) ? parsed : 0;
      } catch {
        // The test writes the file whole; a failed read keeps the last offset.
      }
    }
    return RealDate.now() + offsetMillis;
  };
  globalThis.Date = new Proxy(RealDate, {
    apply: () => new RealDate(shiftedNow()).toString(),
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length === 0 ? [shiftedNow()] : args, newTarget),
    get: (target, property, receiver) => (property === 'now' ? shiftedNow : Reflect.get(target, property, receiver)),
  });
}
`;

/** The preload reads its file every 25 ms; a change is waited for twice as long before the test goes on. */
const SETTLE = Duration.millis(60);

export interface ProcessClock {
  /** The environment of one unit with the preload and its control file added; give it to the world's `unitEnvironment`. */
  readonly environmentOf: (
    unit: string,
    environment: Readonly<Record<string, string>>,
  ) => Readonly<Record<string, string>>;
  /** Sets the offset of each named unit and returns when the processes have read it. */
  readonly set: (
    units: readonly string[],
    offset: Duration.Duration,
    direction: 'AHEAD' | 'BEHIND',
  ) => Effect.Effect<void>;
  /** Runs `effect` with the units' clocks `offset` behind the wall clock, and puts them back right after, whatever it does. */
  readonly whileBehind: <A, E, R>(
    units: readonly string[],
    offset: Duration.Duration,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

/** Control files in a directory of the run, one per unit, all at offset zero until a test sets one. */
export const makeProcessClock = Effect.fn('ProcessClock.make')(function* processClock() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'ontos-process-clock-' });
  const fileOf = (unit: string) => path.join(directory, `${unit}.offset`);
  const preload = path.join(directory, 'process-clock-preload.mjs');
  yield* fileSystem.writeFileString(preload, PRELOAD_SOURCE).pipe(Effect.orDie);
  const preloadUrl = pathToFileURL(preload).href;
  const write = (unit: string, millis: number) => fileSystem.writeFileString(fileOf(unit), String(millis));
  const set: ProcessClock['set'] = (units, offset, direction) =>
    Effect.forEach(units, (unit) => write(unit, (direction === 'BEHIND' ? -1 : 1) * Duration.toMillis(offset)), {
      discard: true,
    }).pipe(Effect.andThen(Effect.sleep(SETTLE)), Effect.orDie);
  return {
    environmentOf: (unit, environment) => {
      const options = environment['NODE_OPTIONS'];
      const inherited = options === undefined ? '' : `${options} `;
      return {
        ...environment,
        NODE_OPTIONS: `${inherited}--import=${preloadUrl}`,
        ONTOS_TEST_PROCESS_CLOCK: 'enabled',
        ONTOS_TEST_PROCESS_CLOCK_FILE: fileOf(unit),
      };
    },
    set,
    whileBehind: (units, offset, effect) =>
      set(units, offset, 'BEHIND').pipe(Effect.andThen(effect), Effect.ensuring(set(units, Duration.zero, 'AHEAD'))),
  } satisfies ProcessClock;
});
