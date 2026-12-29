import { runWorker } from './outage-drills.mts';
import { Duration, Effect, Fiber, Option } from 'effect';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { Exchange, JsonBody, JsonValue } from './http.mts';
import { marketWindow, judgeRebuildAnswer, observeRebuild, recordRebuild, runOutageProof } from './outage.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The rebuild window judged from answers DEV could give (#1625, #1630): a declared 503 passes the unavailable side,
 * a complete answer without the published Product, an undeclared 5xx, a lost answer or a problem carrying results
 * fails, and a rebuild DEV served without any 503 leaves the unavailable side BLOCKED.
 */

const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const otherId = '72bcd003-fcd5-4676-b1c8-8354cb322ad1';
const query = 'omegazkabcdefghijca';
const product = { productId, query };

const json = (status: number | null, body: JsonValue): Exchange => ({
  body: JSON.stringify(body),
  elapsedMs: 1,
  status,
});
const ok = (body: JsonValue) => json(200, body);
const LOST: Exchange = { body: '', elapsedMs: 1, status: null };
const unavailable = json(503, {
  code: 'SEARCH_UNAVAILABLE',
  retryable: true,
  status: 503,
  title: 'Search unavailable',
  type: 'about:blank',
});
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const hit = (id: string) => ({ link: unavailableLink, matches: [], name: `${query} Šroubovák`, productId: id });
const listing = (items: JsonValue[], extra: Record<string, JsonValue> = {}) =>
  ok({ items, sort: 'RELEVANCE', state: 'results', ...extra });
const full = (products: JsonValue[], total?: number) =>
  ok({
    categories: { items: [], state: 'ready' },
    content: { items: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: total === undefined ? { items: products } : { items: products, total },
    state: 'results',
  });
const suggestions = (items: JsonValue[]) => ok({ groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' });

const servedListing = listing([hit(productId)], { total: 1 });
const servedFull = full([hit(productId)], 1);
const suggested = suggestions([hit(productId)]);
/** The last generation without the changed Product: no total, so it claims nothing. */
const catchingUpListing = listing([]);
const catchingUpFull = full([]);

/** The scripted Guest reader sends nothing; any HTTP request is a test failure. */
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));
const offline = Effect.provideService(HttpClient.HttpClient, noHttp);

const scriptedReader = (answers: Exchange[]) => {
  const asked: { readonly body: JsonBody; readonly route: GuestRoute }[] = [];
  const read: GuestRead = (route, body) =>
    Effect.suspend(() => {
      asked.push({ body, route });
      const next = answers.shift();
      return next === undefined ? Effect.die(`Unexpected ${route} question`) : Effect.succeed(next);
    });
  return { asked, read };
};

const CATCHING_UP = 'catching-up';
/** One scripted answer per route and round, in the order the probe asks: listing, full, suggestions. */
const rounds = (...each: Exchange[][]) => each.flat();

const reading = (route: GuestRoute, answer: Exchange) => judgeRebuildAnswer(route, answer, productId);

it('tells a served, catching-up, unavailable or dropped answer apart and finds disguised and lost ones', () => {
  expect(reading('listing', servedListing)).toBe('served');
  expect(reading('full', servedFull)).toBe('served');
  expect(reading('suggestions', suggested)).toBe('answered');
  expect(reading('suggestions', suggestions([]))).toBe('answered');
  expect(reading('listing', catchingUpListing)).toBe(CATCHING_UP);
  expect(reading('full', catchingUpFull)).toBe(CATCHING_UP);
  expect(reading('listing', listing([hit(otherId)], { facets: { state: 'unavailable' }, total: 1 }))).toBe(CATCHING_UP);
  expect(reading('listing', unavailable)).toBe('declared-unavailable');
  // A complete answer that claims every result and leaves the published Product out: an outage shown as no results.
  expect(reading('listing', listing([], { total: 0 }))).toBe('dropped');
  expect(reading('listing', listing([hit(otherId)], { total: 1 }))).toBe('dropped');
  expect(reading('full', full([], 0))).toBe('dropped');
  // A next page may still hold the Product: not complete, so not dropped.
  expect(reading('listing', listing([hit(otherId)], { nextCursor: 'more', total: 30 }))).toBe(CATCHING_UP);
  expect(reading('listing', json(503, { code: 'SEARCH_UNAVAILABLE', items: [], retryable: true, status: 503 }))).toBe(
    'disclosed',
  );
  expect(reading('listing', listing([], { partial: true, total: 0 }))).toBe('disclosed');
  expect(reading('full', json(502, '<html>Bad gateway</html>'))).toBe('undeclared');
  expect(reading('suggestions', LOST)).toBe('lost');
  expect(reading('listing', json(400, { code: 'REQUEST_INVALID', status: 400, title: 'x', type: 'about:blank' }))).toBe(
    'refused',
  );
  expect(reading('listing', ok({ state: 'empty_query' }))).toBe('malformed');
  expect(reading('full', ok({ items: [] }))).toBe('malformed');
});

it.effect('passes a rebuild that answered a declared 503 and served the Product again, then stops', () =>
  Effect.gen(function* rebuilt() {
    const { asked, read } = scriptedReader(
      rounds(
        [servedListing, servedFull, suggested],
        [unavailable, catchingUpFull, suggestions([])],
        [catchingUpListing, unavailable, suggested],
        [servedListing, servedFull, suggested],
      ),
    );
    const fiber = yield* observeRebuild(read, product, Duration.seconds(30)).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(5));
    const tally = yield* Fiber.join(fiber);
    expect(tally.rounds).toBe(4);
    expect(asked.slice(0, 3)).toEqual([
      { body: { limit: 24, locale: 'cs', query }, route: 'listing' },
      { body: { limit: 24, locale: 'cs', query }, route: 'full' },
      { body: { locale: 'cs', query: query.slice(0, -1) }, route: 'suggestions' },
    ]);
    yield* recordRebuild(tally);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS', 'PASS']);
    expect(checks[0]?.fields).toMatchObject({
      catchingUp: 2,
      declaredUnavailable: 2,
      dropped: 0,
      rounds: 4,
      served: 4,
      statuses: '200,503',
    });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('leaves the unavailable side BLOCKED when DEV served the rebuild without a 503, to the bound', () =>
  Effect.gen(function* alwaysAvailable() {
    const round = [servedListing, servedFull, suggested];
    const { read } = scriptedReader(rounds(round, round, round));
    const fiber = yield* observeRebuild(read, product, Duration.seconds(3)).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(10));
    yield* recordRebuild(yield* Fiber.join(fiber));
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'PASS', 'PASS']);
    expect(checks[0]?.fields).toMatchObject({ declaredUnavailable: 0, rounds: 3 });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails an empty complete answer, an undeclared 5xx, a lost answer and results inside a 503', () =>
  Effect.gen(function* disguised() {
    const { read } = scriptedReader(
      rounds(
        [catchingUpListing, full([], 0), LOST],
        [
          json(503, { code: 'SEARCH_UNAVAILABLE', items: [], retryable: true, status: 503, total: 0 }),
          servedFull,
          json(502, '<html>Bad gateway</html>'),
        ],
        [servedListing, servedFull, suggested],
      ),
    );
    const fiber = yield* observeRebuild(read, product, Duration.seconds(30)).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(5));
    yield* recordRebuild(yield* Fiber.join(fiber));
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['FAIL', 'FAIL', 'FAIL']);
    expect(checks[2]?.fields).toMatchObject({ disclosed: 'items,total', dropped: 1, lost: 1, undeclared: 1 });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('renames the run Category once with its own word before observing, and is BLOCKED without it', () =>
  Effect.gen(function* proof() {
    const renamed: string[] = [];
    const { read } = scriptedReader(
      rounds([catchingUpListing, catchingUpFull, suggested], [servedListing, servedFull, suggested]),
    );
    yield* runOutageProof({
      product: Option.none(),
      read: Option.some(read),
      renameCategory: Option.none(),
      timeout: Duration.seconds(30),
      token: 'zkabcdefghij',
    }).pipe(offline);
    const fiber = yield* runOutageProof({
      product: Option.some(product),
      read: Option.some(read),
      renameCategory: Option.some((marker: string) => Effect.sync(() => renamed.push(marker))),
      timeout: Duration.seconds(30),
      token: 'zkabcdefghij',
    }).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(5));
    yield* Fiber.join(fiber);
    expect(renamed).toEqual(['omegazkabcdefghijeb']);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ step, verdict }) => [step, verdict])).toEqual([
      ['rebuild: Search unavailable is never an empty answer', 'BLOCKED'],
      ['catalog renames the run category again (shared change, lane rebuild) → "omegazkabcdefghijeb"', 'PASS'],
      ['rebuild: Search unavailable is a declared 503/504 problem, never an empty 200', 'BLOCKED'],
      ['rebuild: no complete answer drops the published Product', 'PASS'],
      ['rebuild: no answer carries internal metadata, no problem carries results', 'PASS'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const active = [servedListing, servedFull, suggested];
/** The suspension drill against scripted answers; the clock is moved on so every bounded poll can run its course. */
const suspension = (answers: Exchange[], restore = true) =>
  Effect.gen(function* market() {
    const { read } = scriptedReader(answers);
    const fiber = yield* marketWindow({
      product,
      read,
      restore: Effect.succeed(restore),
      suspend: Effect.succeed(true),
      timeout: Duration.seconds(3),
    }).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust('10 seconds');
    yield* Fiber.join(fiber);
    return (yield* (yield* ProofRecorder).checks).map((c) => c.verdict);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
const suspendedChecks = (middle: Exchange[], restore = true) => suspension([...active, ...middle, ...active], restore);
it.effect('checks each suspended route and restores even after a complete empty answer', () =>
  Effect.gen(function* test() {
    expect(yield* suspendedChecks([catchingUpListing, catchingUpFull, unavailable])).toEqual([
      'PASS',
      'PASS',
      'PASS',
      'PASS',
    ]);
    expect(yield* suspendedChecks([listing([], { total: 0 }), full([], 0), suggestions([])])).toEqual([
      'FAIL',
      'FAIL',
      'FAIL',
      'PASS',
    ]);
    // Each route is judged on its own answer.
    expect(yield* suspendedChecks([unavailable, full([], 0), unavailable])).toEqual(['PASS', 'FAIL', 'PASS', 'PASS']);
    expect(yield* suspendedChecks([unavailable, unavailable, unavailable], false)).toEqual([
      'PASS',
      'PASS',
      'PASS',
      'FAIL',
    ]);
  }),
);
it.effect(
  'waits for Search to observe the suspension and to serve again, and fails a route serving past the bound',
  () =>
    Effect.gen(function* test() {
      // Search still serves for one round, then declares the outage; after reactivation it serves on the second ask.
      expect(
        yield* suspension([...active, ...active, unavailable, catchingUpFull, unavailable, unavailable, ...active]),
      ).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
      // The full search keeps serving the suspended Market's Product through every round of the bound.
      expect(
        yield* suspension([...active, unavailable, servedFull, unavailable, servedFull, servedFull, ...active]),
      ).toEqual(['PASS', 'FAIL', 'PASS', 'PASS']);
      // Search never serves again after reactivation: the restore check fails at the bound.
      expect(
        yield* suspension([...active, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable]),
      ).toEqual(['PASS', 'PASS', 'PASS', 'FAIL']);
    }),
);
it.effect('blocks every suspension check without a dedicated client', () =>
  Effect.gen(function* missing() {
    yield* marketWindow<never>().pipe(offline);
    expect((yield* (yield* ProofRecorder).checks).map((c) => c.verdict)).toEqual([
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const worker = (during: Exchange, after: Exchange[], restore = true, ready = true) =>
  Effect.gen(function* simulate() {
    const absent = full([], 0);
    const { read } = scriptedReader([servedFull, absent, during, ...after, servedFull, absent]);
    let signals = 0;
    const renamed: string[] = [];
    const fiber = yield* runWorker(
      {
        fresh: 'fresh',
        product,
        read,
        rename: (word) =>
          Effect.sync(() => {
            renamed.push(word);
            return word !== query || restore;
          }),
        timeout: Duration.millis(100),
      },
      {
        confirmed: () =>
          Effect.sync(() => {
            signals += 1;
            return signals <= 2;
          }),
        wait: () => Effect.succeed(ready),
      },
    ).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust('3 seconds');
    yield* Fiber.join(fiber);
    return { renamed, verdicts: (yield* (yield* ProofRecorder).checks).map((c) => c.verdict) };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
it.effect('worker downtime must be honest and both names converge before cleanup', () =>
  Effect.gen(function* test() {
    const absent = full([], 0);
    const correct = [servedFull, absent];
    expect((yield* worker(unavailable, correct)).verdicts).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
    expect((yield* worker(LOST, correct, false)).verdicts).toEqual(['PASS', 'PASS', 'PASS', 'FAIL']);
    // A lane catching up after the rename is the honest answer while the worker is down.
    expect((yield* worker(catchingUpFull, correct)).verdicts).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
    expect((yield* worker(absent, correct)).verdicts).toEqual(['FAIL', 'PASS', 'PASS', 'PASS']);
    expect((yield* worker(unavailable, [absent, servedFull, absent, servedFull])).verdicts).toEqual([
      'PASS',
      'FAIL',
      'FAIL',
      'PASS',
    ]);
    expect(yield* worker(servedFull, [])).toEqual({
      renamed: ['fresh', query],
      verdicts: ['BLOCKED', 'BLOCKED', 'BLOCKED', 'PASS'],
    });
    expect(yield* worker(LOST, [], true, false)).toEqual({
      renamed: [],
      verdicts: ['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED'],
    });
  }),
);
