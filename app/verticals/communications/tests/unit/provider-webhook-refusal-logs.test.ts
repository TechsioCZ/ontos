import { Layer, Effect, Logger, References } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { REFUSAL_LOG_WINDOW_MILLIS, refusalLogThrottleLive } from '../../api/provider-webhook/refusal-log-throttle.ts';
import { rendered } from '../support/diagnostics.ts';

/** [#1651, T2-1] The refusal lines of the public webhook route: one per code and reason per window, with a count. */

const captured = Effect.fnUntraced(function* captured() {
  const lines: string[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    lines.push(`${rendered(message)} ${rendered(fiber.getRef(References.CurrentLogAnnotations))}`);
  });
  const context = yield* Layer.build(refusalLogThrottleLive).pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
  );
  return { context, lines };
});

const refused = (reason: string, routeKey = 'route-x') =>
  Effect.logWarning('PROVIDER_CALLBACK_REFUSED').pipe(Effect.annotateLogs({ reason, routeKey }));

describe('the refusal log throttle', () => {
  it.effect('says each refusal reason once per window, then how many it left out', () =>
    Effect.gen(function* window() {
      const sink = yield* captured();
      yield* Effect.gen(function* flood() {
        for (let index = 0; index < 1000; index += 1) {
          yield* refused('SIGNATURE_MISMATCH');
        }
        yield* refused('TIMESTAMP_OUTSIDE_WINDOW');
        expect(sink.lines).toHaveLength(2);

        yield* TestClock.adjust(REFUSAL_LOG_WINDOW_MILLIS);
        yield* refused('SIGNATURE_MISMATCH');
      }).pipe(Effect.provideContext(sink.context));
      expect(sink.lines).toHaveLength(3);
      expect(sink.lines[2]).toContain('leftOutSinceLastLine: 999');
      expect(sink.lines[2]).toContain('SIGNATURE_MISMATCH');
    }),
  );

  it.effect('a flood on one route never hides a refusal on another configured route', () =>
    Effect.gen(function* perRoute() {
      const sink = yield* captured();
      yield* Effect.gen(function* flood() {
        for (let index = 0; index < 1000; index += 1) {
          yield* refused('SIGNATURE_MISMATCH', 'route-flooded');
        }
        yield* refused('SIGNATURE_MISMATCH', 'route-rotating');
      }).pipe(Effect.provideContext(sink.context));
      expect(sink.lines).toHaveLength(2);
      expect(sink.lines[1]).toContain('route-rotating');
    }),
  );

  it.effect('passes every other line of the route unchanged', () =>
    Effect.gen(function* others() {
      const sink = yield* captured();
      yield* Effect.gen(function* repeated() {
        for (let index = 0; index < 3; index += 1) {
          yield* Effect.logWarning('PROVIDER_EVIDENCE_NOT_RECORDED').pipe(Effect.annotateLogs({ outcome: 'CONFLICT' }));
        }
      }).pipe(Effect.provideContext(sink.context));
      expect(sink.lines).toHaveLength(3);
    }),
  );
});
