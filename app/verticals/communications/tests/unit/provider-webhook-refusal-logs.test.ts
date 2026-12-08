import { Effect, Logger, References } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { REFUSAL_LOG_WINDOW_MILLIS, refusalLogThrottleLive } from '../../api/provider-webhook/refusal-log-throttle.ts';
import { rendered } from '../support/diagnostics.ts';

/** [#1651, T2-1] The refusal lines of the public webhook route: one per code and reason per window, with a count. */

const captured = () => {
  const lines: string[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    lines.push(`${rendered(message)} ${rendered(fiber.getRef(References.CurrentLogAnnotations))}`);
  });
  return { layer: Logger.layer([logger]), lines };
};

const refused = (reason: string, routeKey = 'route-x') =>
  Effect.logWarning('PROVIDER_CALLBACK_REFUSED').pipe(Effect.annotateLogs({ reason, routeKey }));

describe('the refusal log throttle', () => {
  it.effect('says each refusal reason once per window, then how many it left out', () =>
    Effect.gen(function* window() {
      const sink = captured();
      yield* Effect.gen(function* flood() {
        for (let index = 0; index < 1000; index += 1) {
          yield* refused('SIGNATURE_MISMATCH');
        }
        yield* refused('TIMESTAMP_OUTSIDE_WINDOW');
        expect(sink.lines).toHaveLength(2);

        yield* TestClock.adjust(REFUSAL_LOG_WINDOW_MILLIS);
        yield* refused('SIGNATURE_MISMATCH');
      }).pipe(Effect.provide(refusalLogThrottleLive), Effect.provide(sink.layer));
      expect(sink.lines).toHaveLength(3);
      expect(sink.lines[2]).toContain('leftOutSinceLastLine: 999');
      expect(sink.lines[2]).toContain('SIGNATURE_MISMATCH');
    }),
  );

  it.effect('a flood on one route never hides a refusal on another configured route', () =>
    Effect.gen(function* perRoute() {
      const sink = captured();
      yield* Effect.gen(function* flood() {
        for (let index = 0; index < 1000; index += 1) {
          yield* refused('SIGNATURE_MISMATCH', 'route-flooded');
        }
        yield* refused('SIGNATURE_MISMATCH', 'route-rotating');
      }).pipe(Effect.provide(refusalLogThrottleLive), Effect.provide(sink.layer));
      expect(sink.lines).toHaveLength(2);
      expect(sink.lines[1]).toContain('route-rotating');
    }),
  );

  it.effect('passes every other line of the route unchanged', () =>
    Effect.gen(function* others() {
      const sink = captured();
      yield* Effect.gen(function* repeated() {
        for (let index = 0; index < 3; index += 1) {
          yield* Effect.logWarning('PROVIDER_EVIDENCE_NOT_RECORDED').pipe(Effect.annotateLogs({ outcome: 'CONFLICT' }));
        }
      }).pipe(Effect.provide(refusalLogThrottleLive), Effect.provide(sink.layer));
      expect(sink.lines).toHaveLength(3);
    }),
  );
});
