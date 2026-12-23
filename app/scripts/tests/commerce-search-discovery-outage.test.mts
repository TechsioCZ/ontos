import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { duringDiscoveryOutage } from '../integration/support/commerce-search-discovery-outage.mts';

describe('Discovery native owner outage', () => {
  it.effect('waits for signal exit and checks the replacement even when the request fails', () =>
    Effect.gen(function* test() {
      const events: string[] = [];
      let running = true;
      const child = {
        exitCode: Effect.sync(() => {
          events.push('exit');
          running = false;
        }).pipe(Effect.andThen(Effect.fail(new Error('SIGTERM')))),
        isRunning: Effect.sync(() => running),
        kill: () =>
          Effect.sync(() => {
            events.push('kill');
          }),
      };
      const restart = Effect.sync(() => {
        events.push('restart');
        return {
          ...child,
          isRunning: Effect.sync(() => {
            events.push('ready');
            return true;
          }),
        };
      });
      const failure = new Error('request failed');
      const request = Effect.sync(() => {
        events.push('request');
        expect(running).toBe(false);
      }).pipe(Effect.andThen(Effect.fail(failure)));
      expect(yield* Effect.flip(duringDiscoveryOutage(child, restart, request))).toBe(failure);
      expect(events).toEqual(['kill', 'exit', 'request', 'restart', 'ready']);
    }),
  );
  it.effect('never runs the witness while the original receiver is still running', () =>
    Effect.gen(function* test() {
      const child = { exitCode: Effect.succeed(0), isRunning: Effect.succeed(true), kill: () => Effect.void };
      expect(
        yield* Effect.flip(
          duringDiscoveryOutage(child, Effect.die('unexpected restart'), Effect.die('unexpected request')),
        ),
      ).toMatchObject({ message: 'Discovery: owner still running during outage' });
    }),
  );
});
