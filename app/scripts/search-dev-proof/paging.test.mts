import { Duration, Effect, Fiber } from 'effect';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { StorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { Exchange, JsonBody, JsonValue } from './http.mts';
import { newTally } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import {
  judgeFirstPages,
  judgeRestart,
  judgeSecondPage,
  readPair,
  runInvalidation,
  runPagingChecks,
} from './paging.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The DEV paging check judged from answers DEV could give (#1685, #1629): a lane catching up is waited out, two routes
 * that disagree on the total are asked again once, and only two consistent pages over exactly the run's Products, a
 * declared restart for a foreign cursor and a filter counting the same Products pass.
 */

const filterStep = 'paging: changed Category filter restarts';
const languageStep = 'paging: changed language restarts';
const first = '2f6d0b64-4a4e-4e43-9a51-3c3f7a1d2b01';
const second = '8c1e5f2a-9b3d-4c7e-8f60-1a2b3c4d5e6f';
const stranger = '5d2c1b0a-7e6f-4a3b-9c8d-0e1f2a3b4c5d';
const categoryId = '435c5d01-e47d-47da-9c2c-c1393923a45b';
const expected = [first, second];
const query = 'alfazkabcdefghijeb';

const json = (status: number | null, body: JsonValue): Exchange => ({
  body: JSON.stringify(body),
  elapsedMs: 1,
  status,
});
/** The declared conflict as the edge answers it. */
const conflict = (problem: StorefrontProblem): Exchange => ({
  body: JSON.stringify(problem),
  elapsedMs: 1,
  status: 409,
});
const hit = (productId: string) => ({
  link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
  matches: [],
  name: `Šroubovák nerezový ${query}`,
  productId,
});
const facets = (count: number): JsonValue => ({
  items: [{ key: { kind: 'category' }, kind: 'values', values: [{ count, value: { categoryId, kind: 'category' } }] }],
  state: 'ready',
});
const listing = (ids: string[], extra: Record<string, JsonValue> = {}) =>
  json(200, { items: ids.map(hit), sort: 'RELEVANCE', state: 'results', ...extra });
const full = (ids: string[], products: Record<string, JsonValue> = {}) =>
  json(200, {
    categories: { items: [], state: 'ready' },
    content: { items: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items: ids.map(hit), ...products },
    state: 'results',
  });

const fullFirst = full([first], { nextCursor: 'full-1', total: 2 });
const listFirst = listing([first], { facets: facets(2), nextCursor: 'list-1', total: 2 });
const fullSecond = full([second], { total: 2 });
const listSecond = listing([second], { facets: facets(2), total: 2 });
const filtered = listing([first, second], { facets: facets(2), total: 2 });

const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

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

const runScripted = (answers: Exchange[]) =>
  Effect.gen(function* run() {
    const { asked, read } = scriptedReader(answers);
    const fiber = yield* runPagingChecks({
      categoryId,
      productIds: expected,
      query,
      read,
      tally: newTally(),
      timeout: Duration.seconds(30),
    }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(30));
    yield* Fiber.join(fiber);
    const checks = yield* (yield* ProofRecorder).checks;
    return { asked, verdicts: checks.map(({ step, verdict }) => [step, verdict]) };
  });

it.effect('passes two consistent pages, a declared restart and the same Products under the Category filter', () =>
  Effect.gen(function* consistent() {
    const restart = conflict(yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'));
    const { asked, verdicts } = yield* runScripted([
      fullFirst,
      listFirst,
      fullSecond,
      listSecond,
      restart,
      listSecond,
      restart,
      listFirst,
      restart,
      filtered,
    ]);
    expect(verdicts).toEqual([
      ['paging: first pages agree on both routes', 'PASS'],
      ['paging: second pages complete the run Products', 'PASS'],
      ['paging: a Full Search cursor on the listing restarts', 'PASS'],
      [filterStep, 'PASS'],
      [languageStep, 'PASS'],
      ['paging: the run Category filter counts and lists the same Products', 'PASS'],
    ]);
    // The refused question changes only the cursor: the Full Search cursor on the listing route.
    expect(asked[4]).toEqual({
      body: { cursor: 'full-1', facets: true, limit: 1, locale: 'cs', query },
      route: 'listing',
    });
    expect(asked[5]?.body).toEqual({ cursor: 'list-1', facets: true, limit: 1, locale: 'cs', query });
    expect(asked[6]?.body).toMatchObject({ cursor: 'list-1', filters: { categoryIds: [categoryId] }, query });
    expect(asked[7]?.body).toEqual({ facets: true, limit: 1, locale: 'en', query });
    expect(asked[8]?.body).toEqual({ cursor: 'list-1', facets: true, limit: 1, locale: 'en', query });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('waits out a lane catching up and asks a pair again once when the routes disagree on the total', () =>
  Effect.gen(function* catchingUp() {
    const restart = conflict(yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'));
    const { verdicts } = yield* runScripted([
      // The full route catches up (no total), then the listing has unavailable facets: both are waited out.
      full([first], { nextCursor: 'full-1' }),
      fullFirst,
      listing([first], { facets: { state: 'unavailable' }, nextCursor: 'list-1', total: 2 }),
      // The listing settled on another total than Full Search: one disagreement, asked again.
      listing([first], { facets: facets(3), nextCursor: 'list-1', total: 3 }),
      fullFirst,
      listFirst,
      fullSecond,
      listSecond,
      restart,
      listSecond,
      restart,
      listFirst,
      restart,
      filtered,
    ]);
    expect(verdicts.map(([, verdict]) => verdict)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails routes that still disagree after asking again and blocks the pages that would follow', () =>
  Effect.gen(function* disagree() {
    const other = listing([first], { facets: facets(3), nextCursor: 'list-1', total: 3 });
    const { verdicts } = yield* runScripted([fullFirst, other, fullFirst, other]);
    expect(verdicts).toEqual([
      ['paging: first pages agree on both routes', 'FAIL'],
      ['paging: second pages', 'BLOCKED'],
      [filterStep, 'BLOCKED'],
      [languageStep, 'BLOCKED'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('judges each page, the second page and the restart without trusting a fast or partial answer', () =>
  Effect.gen(function* judges() {
    const page = readPair({ full: fullFirst, listing: listFirst }, 1, 0);
    expect(page.kind).toBe('page');
    expect(judgeFirstPages(page, false, expected).verdict).toBe('PASS');
    // A first page over Products other than the run's, or one route without a cursor, fails.
    expect(judgeFirstPages(page, false, [first, second, stranger]).verdict).toBe('FAIL');
    expect(readPair({ full: full([first], { total: 2 }), listing: listFirst }, 1, 0).kind).toBe('fail');
    // Ordered hits must agree, not just totals.
    expect(readPair({ full: full([second], { nextCursor: 'full-1', total: 2 }), listing: listFirst }, 1, 0).kind).toBe(
      'differ',
    );
    // Unavailable facets after the wait are no page.
    expect(
      readPair(
        { full: fullFirst, listing: listing([first], { facets: { state: 'unavailable' }, nextCursor: 'l', total: 2 }) },
        1,
        0,
      ).kind,
    ).toBe('fail');
    if (page.kind !== 'page') {
      return;
    }
    expect(judgeSecondPage(page, readPair({ full: fullSecond, listing: listSecond }, 1, 1), expected).verdict).toBe(
      'PASS',
    );
    // The same Product again, a changed facet count or another page after the last one fails.
    const repeated = readPair(
      { full: full([first], { total: 2 }), listing: listing([first], { facets: facets(2), total: 2 }) },
      1,
      1,
    );
    expect(judgeSecondPage(page, repeated, expected).verdict).toBe('FAIL');
    const moved = readPair({ full: fullSecond, listing: listing([second], { facets: facets(1), total: 2 }) }, 1, 1);
    expect(judgeSecondPage(page, moved, expected).verdict).toBe('FAIL');
    expect(judgeRestart(json(409, { code: 'SEARCH_RESTART_REQUIRED' })).verdict).toBe('FAIL');
    expect(judgeRestart(listing([], { total: 0 })).verdict).toBe('FAIL');
    const declared = yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof');
    expect(judgeRestart(json(409, declared)).verdict).toBe('PASS');
  }),
);

for (const served of [true, false]) {
  it.effect(`rejects accepted changed cursors; en served: ${String(served)}`, () =>
    Effect.gen(function* replay() {
      const restart = conflict(yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'));
      const { verdicts } = yield* runScripted([
        fullFirst,
        listFirst,
        fullSecond,
        listSecond,
        restart,
        listSecond,
        listSecond,
        ...(served ? [listFirst, listSecond] : [json(400, {})]),
        filtered,
      ]);
      expect(verdicts.slice(3, 5)).toEqual([
        [filterStep, 'FAIL'],
        [languageStep, served ? 'FAIL' : 'BLOCKED'],
      ]);
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}
const brokenControl = 'broken control';
const denyRefused = 'deny refused';
const verdictAfterDeny = (mode: string) => {
  if (mode === 'restart' || mode === 'exhausted') {
    return 'PASS';
  }
  return mode === brokenControl || mode === denyRefused ? 'BLOCKED' : 'FAIL';
};
for (const mode of ['restart', 'exhausted', 'leak', 'stale total', brokenControl, denyRefused] as const) {
  it.effect(`old cursor after DENY: ${mode}`, () =>
    Effect.gen(function* invalidated() {
      const restart = conflict(yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'));
      const answers = [
        listFirst,
        listSecond,
        mode === brokenControl ? restart : listSecond,
        listing([first], { total: 1 }),
      ];
      const replay = new Map([
        ['restart', restart],
        ['exhausted', listing([], { total: 1 })],
        ['leak', listSecond],
        ['stale total', listing([], { total: 2 })],
      ]);
      const { asked, read } = scriptedReader([...answers, replay.get(mode) ?? restart]);
      const denied: string[] = [];
      yield* runInvalidation({
        hide: (id) =>
          Effect.sync(() => {
            denied.push(id);
            return mode !== denyRefused;
          }),
        productIds: expected,
        query,
        read,
        tally: newTally(),
        timeout: Duration.seconds(1),
      }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));
      expect(denied).toEqual(mode === brokenControl ? [] : [second]);
      const checks = yield* (yield* ProofRecorder).checks;
      expect(checks.at(-1)).toMatchObject({
        step: 'paging: withdrawn Product cannot continue on the old cursor',
        verdict: verdictAfterDeny(mode),
      });
      if (replay.has(mode)) {
        expect(asked[4]).toEqual(asked[1]);
        expect(asked[2]).toEqual(asked[1]);
      }
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}

it.effect('does not credit a changed cursor refusal if the unchanged cursor already failed', () =>
  Effect.gen(function* failed() {
    const restart = conflict(yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'));
    const { asked, verdicts } = yield* runScripted([fullFirst, listFirst, fullSecond, restart, restart, filtered]);
    expect(asked).toHaveLength(6);
    expect(verdicts.slice(3, 5)).toEqual([
      [filterStep, 'BLOCKED'],
      [languageStep, 'BLOCKED'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks the changed-cursor judges when the unchanged cursor no longer pages', () =>
  Effect.gen(function* singleUse() {
    const restart = conflict(yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'));
    const { asked, verdicts } = yield* runScripted([
      fullFirst,
      listFirst,
      fullSecond,
      listSecond,
      restart,
      restart,
      filtered,
    ]);
    expect(asked).toHaveLength(7);
    expect(verdicts.slice(3, 5)).toEqual([
      [filterStep, 'BLOCKED'],
      [languageStep, 'BLOCKED'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
