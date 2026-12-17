import { Duration, Effect, Fiber, Redacted, Ref } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { JsonBody } from './http.mts';
import { oldNameGone, pollSearch, renameResult, scopedBearer } from './storefront.mts';

const timeoutProblem = 'freshness timeout';
const readLatency = '500 millis';
const issue = Effect.sync(() => Redacted.make('offline'));
const answer = (status: number | null) => ({ body: '{"state":"suggestions","groups":[]}', elapsedMs: 0, status });
const listing = (value: JsonBody) => ({ ...answer(200), body: JSON.stringify(value) });

it.effect('proves old-name removal only from a complete listing without a rename outage', () =>
  Effect.gen(function* removal() {
    const productId = '10000000-0000-4000-8000-000000000001';
    const empty = { items: [], sort: 'RELEVANCE', state: 'results' };
    const complete = listing({ ...empty, total: 0 });
    for (const first of [
      answer(503),
      listing(empty),
      listing({ ...empty, items: [{ matches: [], name: 'Previous', productId }], total: 1 }),
    ]) {
      let calls = 0;
      const fiber = yield* pollSearch('listing', oldNameGone(productId), Duration.seconds(2), issue, () => {
        calls += 1;
        return Effect.succeed(calls === 1 ? first : complete);
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust('1 second');
      const outcome = yield* Fiber.join(fiber);
      expect(outcome).toMatchObject({ answer: complete, attempts: 2, passes: true });
      expect(renameResult(outcome).passes).toBe(first.status === 200);
    }
  }),
);

it.effect('reads immediately and stops on transport, redirects, client errors or a non-retryable 2xx', () =>
  Effect.gen(function* terminal() {
    for (const status of [null, 302, 400, 499, 200, 201, 202]) {
      let calls = 0;
      const fiber = yield* pollSearch(
        'suggestions',
        () => true,
        Duration.seconds(3),
        issue,
        () => {
          calls += 1;
          return Effect.succeed(answer(calls === 1 ? status : 200));
        },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust('3 seconds');
      expect(calls).toBe(1);
      expect(yield* Fiber.join(fiber)).toMatchObject({
        attempts: 1,
        elapsedMs: 0,
        fields: { statuses: status === null ? 'none' : String(status) },
        non200: status === 200 ? 0 : 1,
        passes: status === 200,
      });
    }
  }),
);

it.effect('one-shot reads retain latency without a freshness deadline or a retry', () =>
  Effect.gen(function* once() {
    for (const route of ['full', 'suggestions'] as const) {
      const body =
        route === 'full'
          ? JSON.stringify({
              categories: { state: 'disabled' },
              content: { state: 'disabled' },
              products: { items: [] },
              state: 'results',
            })
          : answer(200).body;
      for (const matches of [true, false]) {
        const fiber = yield* pollSearch(
          route,
          () => matches,
          'once',
          issue,
          () => Effect.sleep(readLatency).pipe(Effect.as({ body, elapsedMs: 500, status: 200 })),
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust(readLatency);
        expect(yield* Fiber.join(fiber)).toMatchObject({
          answer: { elapsedMs: 500 },
          attempts: 1,
          elapsedMs: 500,
          passes: matches,
        });
      }
    }
  }),
);

it.effect('once returns a retryable failure as an answer rather than a freshness timeout', () =>
  Effect.gen(function* onceUnavailable() {
    const unavailable = answer(503);
    const result = yield* pollSearch(
      'suggestions',
      () => true,
      'once',
      issue,
      () => Effect.succeed(unavailable),
    );
    expect(result).toMatchObject({
      answer: unavailable,
      attempts: 1,
      fields: { statuses: '503' },
      non200: 1,
      passes: false,
    });
  }),
);

it.effect('interrupts token issuance without counting or dispatching a Search', () =>
  Effect.gen(function* issuance() {
    let interrupted = false;
    const slowIssue = Effect.sleep(readLatency).pipe(
      Effect.andThen(issue),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          interrupted = true;
        }),
      ),
    );
    const fiber = yield* pollSearch(
      'suggestions',
      () => true,
      Duration.millis(100),
      slowIssue,
      () => Effect.die('unexpected Search'),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust('100 millis');
    const result = yield* Fiber.join(fiber);
    expect(interrupted).toBe(true);
    expect(result.answer).toBeUndefined();
    expect(result).toMatchObject({
      attempts: 0,
      elapsedMs: 100,
      fields: { problem: timeoutProblem, statuses: '' },
      non200: 0,
      passes: false,
    });
  }),
);

it.effect('spaces reads after each answer and never dispatches when the retry falls at or after the deadline', () =>
  Effect.gen(function* cadence() {
    for (const budget of [2500, 3000]) {
      const token = yield* issue;
      let calls = 0;
      const fiber = yield* pollSearch(
        'suggestions',
        () => false,
        Duration.millis(budget),
        Effect.succeed(token),
        () => {
          calls += 1;
          return Effect.sleep(readLatency).pipe(Effect.as(answer(calls === 2 ? 200 : 503)));
        },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(budget));
      const result = yield* Fiber.join(fiber);
      expect(result.answer).toBeUndefined();
      expect(result).toMatchObject({
        attempts: 2,
        elapsedMs: budget,
        fields: { problem: timeoutProblem, statuses: '200,503' },
        non200: 1,
        passes: false,
      });
      expect(calls).toBe(2);
      expect(Redacted.wipeUnsafe(token)).toBe(false);
    }
  }),
);

it.effect('counts an interrupted Search start but not its late match, and wipes the scoped token', () =>
  Effect.gen(function* lateAnswer() {
    for (const priorFailures of [0, 2]) {
      const token = yield* issue;
      let calls = 0;
      let interrupted = false;
      const budget = priorFailures * 1000 + 100;
      const fiber = yield* pollSearch(
        'suggestions',
        () => true,
        Duration.millis(budget),
        Effect.succeed(token),
        () => {
          calls += 1;
          if (calls <= priorFailures) {
            return Effect.succeed(answer(503));
          }
          return Effect.sleep(readLatency).pipe(
            Effect.as(answer(200)),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          );
        },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(budget));
      const result = yield* Fiber.join(fiber);
      expect(interrupted).toBe(true);
      expect(calls).toBe(priorFailures + 1);
      expect(Redacted.wipeUnsafe(token)).toBe(false);
      expect(result.answer).toBeUndefined();
      expect(result).toMatchObject({
        attempts: priorFailures + 1,
        elapsedMs: budget,
        fields: { problem: timeoutProblem, statuses: priorFailures === 0 ? '' : '503' },
        non200: priorFailures,
        passes: false,
      });
    }
  }),
);

it.effect('counts issuance toward renewal and stops on a refused renewal without another search', () =>
  Effect.gen(function* renewal() {
    let issued = 0;
    let reads = 0;
    const renew = Effect.gen(function* renew() {
      issued += 1;
      if (issued > 1) {
        return yield* Effect.fail(answer(401));
      }
      yield* Effect.sleep('2 seconds');
      return yield* issue;
    });
    const fiber = yield* pollSearch(
      'suggestions',
      () => false,
      Duration.minutes(5),
      renew,
      () =>
        Effect.gen(function* delayedFailure() {
          reads += 1;
          yield* Effect.sleep('237 seconds');
          return answer(503);
        }),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust('240 seconds');
    expect(yield* Fiber.join(fiber)).toMatchObject({
      answer: { status: 503 },
      attempts: 1,
      elapsedMs: 240_000,
      fields: { credentialStatus: 401, statuses: '503' },
      non200: 1,
      passes: false,
    });
    expect(reads).toBe(1);
    expect(issued).toBe(2);
  }),
);

it.effect('wipes a superseded credential immediately, then closes the last generation on scope exit', () =>
  Effect.gen(function* credentials() {
    const count = yield* Ref.make(0);
    const last = yield* Effect.scoped(
      Effect.gen(function* withinScope() {
        const read = yield* scopedBearer(
          Ref.updateAndGet(count, (n) => n + 1).pipe(Effect.map((n) => Redacted.make(String(n)))),
        );
        const first = yield* read;
        yield* TestClock.adjust('239 seconds');
        expect(yield* read).toBe(first);
        yield* TestClock.adjust('1 second');
        const second = yield* read;
        expect(Redacted.wipeUnsafe(first)).toBe(false);
        expect(Redacted.value(second)).toBe('2');
        return second;
      }),
    );
    expect(Redacted.wipeUnsafe(last)).toBe(false);
  }),
);

it.effect('a refused initial credential has no Search status or attempt', () =>
  Effect.gen(function* refused() {
    const result = yield* pollSearch(
      'listing',
      () => true,
      Duration.seconds(3),
      Effect.fail(answer(403)),
      () => Effect.die('unexpected Search'),
    );
    expect(result.answer).toBeUndefined();
    expect(result).toMatchObject({
      attempts: 0,
      fields: { credentialStatus: 403, statuses: '' },
      non200: 0,
      passes: false,
    });
  }),
);

it.effect('malformed success bodies cannot supply proof diagnostics', () =>
  Effect.gen(function* malformed() {
    const outcome = yield* pollSearch(
      'listing',
      () => true,
      'once',
      issue,
      () => Effect.succeed({ ...answer(200), body: JSON.stringify({ title: 'private' }) }),
    );
    expect(outcome).toMatchObject({ fields: { problem: 'invalid response body' }, passes: false });
  }),
);

it.effect('never accepts empty-query replies as evidence that a nonblank search missed a Product', () =>
  Effect.gen(function* nonblank() {
    for (const route of ['listing', 'full', 'suggestions'] as const) {
      const outcome = yield* pollSearch(
        route,
        (ids) => ids.length === 0,
        Duration.seconds(3),
        issue,
        () => Effect.succeed({ ...answer(200), body: JSON.stringify({ state: 'empty_query' }) }),
      );
      expect(outcome).toMatchObject({ attempts: 1, passes: false });
    }
  }),
);

it.effect('retries a valid miss but never lets a later match hide a malformed 200', () =>
  Effect.gen(function* freshness() {
    for (const malformed of [true, false]) {
      let calls = 0;
      const fiber = yield* pollSearch(
        'listing',
        (ids) => ids.length > 0,
        Duration.seconds(3),
        issue,
        () => {
          calls += 1;
          const page = { items: [], sort: 'RELEVANCE', state: 'results' };
          const first = malformed ? { ...page, nextCursor: 'more' } : page;
          const body =
            calls > 1
              ? {
                  ...page,
                  items: [{ matches: [], name: 'Product', productId: '10000000-0000-4000-8000-000000000001' }],
                }
              : first;
          return Effect.succeed({ ...answer(200), body: JSON.stringify(body) });
        },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust('3 seconds');
      expect(yield* Fiber.join(fiber)).toMatchObject({ attempts: malformed ? 1 : 2, passes: !malformed });
    }
  }),
);
