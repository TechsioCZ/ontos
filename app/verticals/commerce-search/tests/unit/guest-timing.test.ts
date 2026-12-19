import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Duration, Effect, Fiber, Logger, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { noteGuestRefusal, timeGuestPhase, withGuestTiming } from '../../src/query/guest-timing.ts';

const id = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;
const correlationId = id('f');
const scope = (correlation = correlationId, appId = 'commerce-storefront-api') =>
  trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: id('e'),
      authContextRef: 'unit:shop',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      correlationId: correlation,
      legalEntityId: id('b'),
      principalId: id('c'),
      tenantId: id('a'),
      trustedStorefrontId: Schema.decodeUnknownSync(StorefrontApplicationIdSchema)('shop-test'),
    },
    'a'.repeat(64),
    undefined,
    { appId, buildMarker: 'timing-test', principalId: id('c') },
  );

const capture = () => {
  const entries: unknown[] = [];
  const logger = Logger.make((options) => {
    const { annotations, cause, level, message, spans } = Logger.formatStructured.log(options);
    entries.push({ annotations, cause, level, message, spans });
  });
  return { entries, record: Effect.provideService(Logger.CurrentLoggers, new Set([logger])) };
};
const timing = (annotations: Record<string, number | string>) => ({
  annotations,

  level: 'INFO',
  message: 'Commerce Search guest timing',
  spans: {},
});

describe('guest timing', () => {
  it.effect('sums repeated phases once without logging ambient data or the result', () =>
    Effect.gen(function* repeated() {
      const { entries, record } = capture();
      const result = yield* Effect.gen(function* result() {
        for (const phase of ['admission', 'lane', 'memoWait', 'publication'] as const) {
          yield* TestClock.adjust(Duration.micros(1500n)).pipe(timeGuestPhase(phase));
          yield* TestClock.adjust(Duration.micros(2500n)).pipe(timeGuestPhase(phase));
        }
        yield* TestClock.adjust(Duration.micros(3500n)).pipe(timeGuestPhase('page'));
        yield* TestClock.adjust(5).pipe(timeGuestPhase('release'));
        yield* TestClock.adjust(Duration.micros(6500n)).pipe(timeGuestPhase('page'));
        yield* TestClock.adjust(11).pipe(timeGuestPhase('release'));
        yield* TestClock.adjust(13).pipe(timeGuestPhase('links'));
        yield* TestClock.adjust(17).pipe(timeGuestPhase('recheck'));
        return 'private result';
      }).pipe(
        withGuestTiming(scope(), 'full'),
        Effect.annotateLogs({ query: 'private search' }),
        Effect.withLogSpan('private span'),
        record,
      );
      expect(result).toBe('private result');
      expect(entries).toEqual([
        timing({
          admissionCalls: 2,
          admissionMillis: 4,
          correlationId,
          laneMillis: 4,
          linksMillis: 13,
          memoWaitMillis: 4,
          operation: 'full',
          pageCalls: 2,
          pageMillis: 10,
          publicationMillis: 4,
          recheckMillis: 17,
          releaseCalls: 2,
          releaseMillis: 16,
          totalMillis: 72,
        }),
      ]);
    }),
  );

  it.effect('counts failed admissions and sums nested work across retries without inflating total time', () =>
    Effect.gen(function* retryAdmission() {
      const { entries, record } = capture();
      let attempts = 0;
      const admission = Effect.gen(function* admit() {
        yield* TestClock.adjust(3).pipe(timeGuestPhase('generations'));
        attempts += 1;
        if (attempts === 1) {
          return yield* Effect.fail('private generation failure');
        }
        return yield* TestClock.adjust(7).pipe(timeGuestPhase('guestContext'));
      }).pipe(timeGuestPhase('admission'));
      yield* admission.pipe(withGuestTiming(scope(), 'listing'), Effect.flip, record);
      attempts = 0;
      yield* admission.pipe(Effect.retry({ times: 1 }), withGuestTiming(scope(), 'listing'), record);
      const shared = { correlationId, operation: 'listing' };
      expect(entries).toEqual([
        timing({ ...shared, admissionCalls: 1, admissionMillis: 3, generationsMillis: 3, totalMillis: 3 }),
        timing({
          ...shared,
          admissionCalls: 2,
          admissionMillis: 13,
          generationsMillis: 6,
          guestContextMillis: 7,
          totalMillis: 13,
        }),
      ]);
    }),
  );

  it.effect('keeps the original failure and records only reached phases', () =>
    Effect.gen(function* preserveFailure() {
      const { entries, record } = capture();
      const failure = new Error('private failure');
      const error = yield* TestClock.adjust(9).pipe(
        Effect.andThen(Effect.fail(failure)),
        timeGuestPhase('release'),
        Effect.andThen(Effect.void.pipe(timeGuestPhase('links'))),
        withGuestTiming(scope(), 'listing'),
        Effect.flip,
        record,
      );
      expect(error).toBe(failure);
      expect(entries).toEqual([
        timing({ correlationId, operation: 'listing', releaseCalls: 1, releaseMillis: 9, totalMillis: 9 }),
      ]);
    }),
  );

  it.effect('isolates overlapping requests and measures the interrupted page on timeout', () =>
    Effect.gen(function* overlap() {
      const { entries, record } = capture();
      const pending = yield* Effect.never.pipe(
        timeGuestPhase('page'),
        withGuestTiming(scope(), 'listing'),
        Effect.timeoutOption(20),
        record,
        Effect.forkChild,
      );
      yield* TestClock.adjust(5);
      yield* TestClock.adjust(4).pipe(timeGuestPhase('links'), withGuestTiming(scope(id('d')), 'suggestions'), record);
      yield* TestClock.adjust(11);
      expect(yield* Fiber.join(pending)).toEqual(Option.none());
      expect(entries).toEqual([
        timing({ correlationId: id('d'), linksMillis: 4, operation: 'suggestions', totalMillis: 4 }),
        timing({ correlationId, operation: 'listing', pageCalls: 1, pageMillis: 20, totalMillis: 20 }),
      ]);
    }),
  );

  it.effect('counts interrupted and failed releases across restarts', () =>
    Effect.gen(function* restart() {
      const { entries, record } = capture();
      const pending = yield* Effect.never.pipe(
        timeGuestPhase('release'),
        Effect.timeoutOption(10),
        Effect.andThen(Effect.fail('restart').pipe(timeGuestPhase('release'), Effect.flip)),
        Effect.andThen(Effect.void.pipe(timeGuestPhase('release'))),
        withGuestTiming(scope(), 'full'),
        record,
        Effect.forkChild,
      );
      yield* TestClock.adjust(10);
      yield* Fiber.join(pending);
      expect(entries).toEqual([
        timing({ correlationId, operation: 'full', releaseCalls: 3, releaseMillis: 10, totalMillis: 10 }),
      ]);
    }),
  );

  it.effect('keeps 255 calls and omits overflow independently of phase durations', () =>
    Effect.gen(function* counts() {
      const { entries, record } = capture();
      for (const count of [255, 256]) {
        yield* Effect.gen(function* attempts() {
          yield* Effect.void.pipe(timeGuestPhase('page'));
          for (let i = 0; i < count; i += 1) {
            yield* Effect.void.pipe(timeGuestPhase('admission'));
            yield* Effect.void.pipe(timeGuestPhase('release'));
          }
        }).pipe(withGuestTiming(scope(), 'full'), record);
      }
      const fields = {
        admissionMillis: 0,
        correlationId,
        operation: 'full',
        pageCalls: 1,
        pageMillis: 0,
        releaseMillis: 0,
        totalMillis: 0,
      };
      expect(entries).toEqual([timing({ ...fields, admissionCalls: 255, releaseCalls: 255 }), timing(fields)]);
    }),
  );

  it.effect('omits out-of-range durations but keeps the inclusive limit', () =>
    Effect.gen(function* bounds() {
      const { entries, record } = capture();
      yield* TestClock.adjust(60_000).pipe(
        timeGuestPhase('links'),
        Effect.andThen(TestClock.adjust(60_001).pipe(timeGuestPhase('release'))),
        withGuestTiming(scope(), 'full'),
        record,
      );
      expect(entries).toEqual([timing({ correlationId, linksMillis: 60_000, operation: 'full', releaseCalls: 1 })]);
    }),
  );

  it.effect('cannot replace the Guest outcome when writing the diagnostic fails', () =>
    Effect.gen(function* failedLogger() {
      let attempts = 0;
      const logger = Logger.make(() => {
        attempts += 1;
        throw new Error('unavailable logger');
      });
      const record = Effect.provideService(Logger.CurrentLoggers, new Set([logger]));
      const observe = withGuestTiming(scope(), 'full');
      expect(yield* Effect.succeed(42).pipe(observe, record)).toBe(42);
      expect(yield* Effect.fail('refused').pipe(observe, Effect.flip, record)).toBe('refused');
      expect(attempts).toBe(2);
    }),
  );

  it.effect('records the first refusal by its closed tag and never anything else', () =>
    Effect.gen(function* refusalTag() {
      const { entries, record } = capture();
      yield* Effect.gen(function* refuse() {
        yield* noteGuestRefusal('RangeUnitNotIndexed');
        yield* noteGuestRefusal('FacetDictionaryUnusable');
        return 'private result';
      }).pipe(
        withGuestTiming(scope(), 'listing'),
        Effect.annotateLogs({ attributeId: 'private attribute', query: 'private search', unitId: 'private unit' }),
        record,
      );
      expect(entries).toEqual([
        timing({ correlationId, operation: 'listing', refusal: 'RangeUnitNotIndexed', totalMillis: 0 }),
      ]);
      expect(JSON.stringify(entries)).not.toContain('private');
    }),
  );

  it.effect('ignores a refusal outside a timed read and a tag outside the closed list', () =>
    Effect.gen(function* ignoredRefusal() {
      const { entries, record } = capture();
      yield* noteGuestRefusal('RangeUnitNotIndexed').pipe(record);
      yield* Effect.gen(function* outside() {
        // SAFETY: the closed-list check is what this test exercises, so a tag outside the type is passed at runtime.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Deliberate out-of-list tag proves noteGuestRefusal ignores it.
        yield* noteGuestRefusal(`Injected-${id('a')}` as never);
      }).pipe(withGuestTiming(scope(), 'listing'), record);
      expect(entries).toEqual([timing({ correlationId, operation: 'listing', totalMillis: 0 })]);
    }),
  );

  it.effect('skips non-relays and noncanonical correlations', () =>
    Effect.gen(function* untrusted() {
      const { entries, record } = capture();
      for (const request of [
        scope(correlationId, 'other-app'),
        scope('private search'),
        scope(correlationId.toUpperCase()),
        scope(correlationId.replace('-4', '-1')),
        scope(correlationId.replace('-8', '-7')),
      ]) {
        expect(
          yield* Effect.succeed(42).pipe(timeGuestPhase('page'), withGuestTiming(request, 'listing'), record),
        ).toBe(42);
      }
      expect(entries).toEqual([]);
    }),
  );
});
