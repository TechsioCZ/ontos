import { Duration, Effect, Fiber, Option, Redacted, Ref } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { ChildProcessSpawner } from 'effect/process';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { judgeCapacity } from '../bench/search-foundation/acceptance.mts';
import type { CapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { runWindows } from '../bench/search-foundation/run.mts';
import { buildCapacitySchedule } from '../bench/search-foundation/schedule.mts';
import { capacityDispatcher, runAttempt } from '../bench/search-foundation/targets.mts';

const question: CapacityQuestion = {
  account: 'staff',
  class: 'staff.suggestions',
  cohort: 'ordinary',
  expect: { returned: { exact: 0 } },
  id: 'staff-suggestions',
  request: { query: 'nov' },
};
const responseDelay = '100 millis';
const halfSecond = '500 millis';
const target = { origin: new URL('https://offline.invalid'), timeout: Duration.seconds(1) };
const schedule = buildCapacitySchedule({
  attemptsPerClass: {
    operator: 0,
    'staff.full': 0,
    'staff.suggestions': 120,
    'storefront.full': 0,
    'storefront.listing': 0,
    'storefront.suggestions': 0,
  },
  interleaveSeed: 1599,
  questions: [question],
  sustainedAttemptsPerClass: 50,
});
const clientsFor = (http: HttpClient.HttpClient) =>
  Effect.gen(function* clients() {
    const account = { email: 'staff@example.test', key: 'staff', purpose: 'offline' };
    const session = { account, client: http, compositionRevision: 'offline' };
    return {
      http,
      staff: new Map([[account.key, session]]),
      storefrontToken: yield* Ref.make(Redacted.make('unused')),
    };
  });

it.effect('does not count a partial 206 as a complete answer even with a matching body', () =>
  Effect.gen(function* partial() {
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ suggestions: [] }, { status: 206 }))),
    );
    const attempt = yield* runAttempt(target, yield* clientsFor(http), {
      cohort: question.cohort,
      phase: 'mixed',
      question,
      sequence: 0,
      window: 0,
    });
    expect(attempt.outcome.kind).toBe('wrong-answer');
  }),
);

it.effect('observes timed sends, refills freed slots and drains the segment before resetting the peak', () =>
  Effect.gen(function* overlap() {
    let sent = 0;
    const http = HttpClient.make((request) => {
      sent += 1;
      return Effect.sleep(responseDelay).pipe(
        Effect.as(HttpClientResponse.fromWeb(request, Response.json({ suggestions: [] }))),
      );
    });
    const dispatch = capacityDispatcher(target, yield* clientsFor(http));
    const fiber = yield* Effect.forEach(schedule.windows[0] ?? [], dispatch, { concurrency: 1 }).pipe(Effect.forkChild);
    yield* TestClock.adjust('50 millis');
    expect(sent).toBe(50);
    yield* TestClock.adjust(responseDelay);
    expect(sent).toBe(100);
    yield* TestClock.adjust(halfSecond);
    const segments = yield* Fiber.join(fiber);
    expect(segments.map(({ records }) => records.length)).toEqual([120, 50]);
    for (const { records, stop } of segments) {
      expect(stop).toBeNull();
      expect(records.every(({ outcome }) => outcome.kind === 'answered')).toBe(true);
      expect(records[0]?.inFlightAtStart).toBe(1);
      expect(Math.max(...records.map(({ inFlightAtStart }) => inFlightAtStart))).toBe(50);
      expect(new Set(records.map(({ sequence }) => sequence)).size).toBe(records.length);
    }
  }),
);

it.effect('does not count queued workers as simultaneous sends on synchronous transport failure', () =>
  Effect.gen(function* immediateFailure() {
    let sent = 0;
    const http = HttpClient.make((request) => {
      sent += 1;
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ cause: new Error('offline'), request }),
        }),
      );
    });
    const dispatch = capacityDispatcher(target, yield* clientsFor(http));
    const segments = yield* Effect.forEach(schedule.windows[0] ?? [], dispatch, { concurrency: 1 });
    expect(sent).toBe(3);
    expect(segments[0]?.records.map(({ inFlightAtStart }) => inFlightAtStart)).toEqual([1, 1, 1]);
    expect(segments[0]?.stop).toMatchObject({ failureCount: 3, outcome: 'transport' });
    expect(segments[1]?.records).toHaveLength(0);
  }),
);

it.effect('stops on timeouts alone even when no request ever returns a response', () =>
  Effect.gen(function* stalled() {
    let sent = 0;
    const http = HttpClient.make(() => {
      sent += 1;
      return Effect.never;
    });
    const dispatch = capacityDispatcher(target, yield* clientsFor(http));
    const fiber = yield* Effect.forEach(schedule.windows[0] ?? [], dispatch, { concurrency: 1 }).pipe(Effect.forkChild);
    yield* TestClock.adjust(halfSecond);
    expect(sent).toBe(50);
    yield* TestClock.adjust('2 seconds');
    const segments = yield* Fiber.join(fiber);
    expect(sent).toBeLessThanOrEqual(52);
    expect(segments[0]?.stop).toMatchObject({ failureCount: 3, outcome: 'timeout' });
    expect(segments[0]?.records).toHaveLength(sent);
    expect(segments[0]?.records.every(({ outcome }) => outcome.kind === 'timeout')).toBe(true);
    expect(segments[1]?.records).toHaveLength(0);
  }),
);

it.effect(
  'stops pulling on the third refusal while stalled peers drain to deadline, retaining only real attempts',
  () =>
    Effect.gen(function* drain() {
      let sent = 0;
      const http = HttpClient.make((request) => {
        sent += 1;
        return sent <= 3
          ? Effect.sleep(responseDelay).pipe(
              Effect.as(HttpClientResponse.fromWeb(request, new Response('', { status: 503 }))),
            )
          : Effect.never;
      });
      const clients = yield* clientsFor(http);
      const fiber = yield* runWindows(target, clients, schedule, {
        cpuSnapshot: Option.none(),
        expectedSha: 'offline',
        windowGapSeconds: 0,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected readiness request')),
        ),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die('unexpected CPU snapshot')),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust(halfSecond);
      const sentAtStop = sent;
      expect(sentAtStop).toBeGreaterThanOrEqual(50);
      expect(sentAtStop).toBeLessThanOrEqual(52);
      yield* TestClock.adjust('2 seconds');
      const { records, stop, throughput } = yield* Fiber.join(fiber);
      expect(sent).toBe(sentAtStop);
      expect(throughput).toHaveLength(1);
      expect(throughput[0]?.answeredPerSecond).toBe(0);
      expect(throughput[0]?.attemptsPerSecond).toBeGreaterThan(0);
      expect(stop).toMatchObject({ failureCount: 3, label: 'mixed', outcome: 'refused', window: 0 });
      expect(records).toHaveLength(sent);
      expect(records.filter(({ outcome }) => outcome.kind === 'refused')).toHaveLength(3);
      expect(records.filter(({ outcome }) => outcome.kind === 'timeout')).toHaveLength(sent - 3);
      const result = judgeCapacity(
        {
          population: {
            categoryDepth: 0,
            locales: ['cs-CZ'],
            longestTextCharacters: 0,
            maxCodesPerProduct: 0,
            maxVariantsPerProduct: 0,
            products: 0,
            staffUnits: 1,
            variants: 0,
          },
          questions: [question],
          unmeasured: [],
        },
        schedule,
        records,
        stop,
        { catalog: null, failedTokenRenewals: 0 },
      );
      expect(result.outcome).toBe('FAIL');
      expect(result.windows[0]).toMatchObject({ complete: false, completed: sent, omitted: 170 - sent, planned: 170 });
      expect(result.windows[0]?.segments[0]).toMatchObject({ omitted: 120 - sent, peakInFlight: 50 });
      expect(result.windows.slice(1).map(({ omitted }) => omitted)).toEqual([170, 170]);
      expect(result.verdicts.every(({ pass }) => !pass)).toBe(true);
    }),
);
