import { Duration, Effect, Fiber } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { disclosedMembers, leakedIn } from './disclosure.mts';
import { exchange } from './http.mts';
import type { Exchange, JsonBody, JsonValue } from './http.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { OTHER_WHITESPACE, QUERY_MAXIMUM, boundCases, runQuestionBoundChecks, wordsOfLength } from './questions.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The bound questions of every Guest route judged from answers DEV could give (#1642, #1630): a question cut down to
 * something searchable, a refusal of the longest legal question, an outage or a problem that carries results never
 * passes.
 */

const token = 'zkabcdefghij';
const word = 'nulazkabcdefghij';

const BLANK_TYPE = 'about:blank';
const EMPTY_QUERY = 'empty-query';
const INVALID = 'invalid';
const NO_RESULTS = 'no-results';
const json = (status: number | null, body: JsonValue): Exchange => ({
  body: JSON.stringify(body),
  elapsedMs: 1,
  status,
});
const ok = (body: JsonValue) => json(200, body);
const emptyQuery = ok({ state: 'empty_query' });
const refused = json(400, { code: 'REQUEST_INVALID', status: 400, title: 'Invalid request', type: BLANK_TYPE });
const unavailable = json(503, {
  code: 'SEARCH_UNAVAILABLE',
  retryable: true,
  status: 503,
  title: 'Search unavailable',
  type: BLANK_TYPE,
});
const listingZero = ok({ items: [], sort: 'RELEVANCE', state: 'results', total: 0 });
const fullZero = ok({
  categories: { items: [], state: 'ready' },
  content: { items: [], state: 'ready' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [], total: 0 },
  state: 'results',
});
const suggestionsZero = ok({ groups: [], state: 'suggestions' });

/** The scripted Guest reader sends nothing; any HTTP request is a test failure. */
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));
const offline = Effect.provideService(HttpClient.HttpClient, noHttp);

/** A Guest reader that answers each question with the next scripted answer and records the questions. */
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

/** Whitespace, overlong, NUL, surrogate and longest legal, answered as the contract requires, route by route. */
const wellBehaved = () =>
  [
    [emptyQuery, refused, refused, refused, listingZero],
    [emptyQuery, refused, refused, refused, fullZero],
    [emptyQuery, refused, refused, refused, suggestionsZero],
  ].flat();

it('asks each route the whitespace, overlong, NUL, surrogate and longest legal questions', () => {
  const cases = boundCases(token);
  expect(cases).toHaveLength(15);
  expect(cases.slice(0, 5).map(({ expected, query }) => [expected, query.length])).toEqual([
    [EMPTY_QUERY, 4],
    [INVALID, QUERY_MAXIMUM + 1],
    [INVALID, word.length + 1],
    [INVALID, word.length + 1],
    [NO_RESULTS, QUERY_MAXIMUM],
  ]);
  expect(cases[0]?.query).toBe(OTHER_WHITESPACE);
  expect(OTHER_WHITESPACE.trim()).toBe('');
  expect(cases[2]?.query.endsWith('\u0000')).toBe(true);
  expect(cases[3]?.query.isWellFormed()).toBe(false);
  expect(new Set(cases.map(({ route }) => route))).toEqual(new Set(['listing', 'full', 'suggestions']));
});

it('builds legal and overlong questions only of whole no-results words, none a short prefix', () => {
  for (const length of [QUERY_MAXIMUM, QUERY_MAXIMUM + 1]) {
    const question = wordsOfLength(token, length);
    expect(question).toHaveLength(length);
    const words = question.split(' ');
    expect(words.every((each) => each.startsWith(word) && each.length <= 2 * word.length)).toBe(true);
    // Far below Core's 32 lexical slots: the legal question is searched, not refused as too complex.
    expect(words.length).toBeLessThanOrEqual(12);
  }
});

it('names the internal metadata of any answer and the results inside a problem, never their values', () => {
  expect(disclosedMembers(listingZero)).toEqual([]);
  expect(disclosedMembers(refused)).toEqual([]);
  expect(disclosedMembers(json(200, 'not an object'))).toEqual([]);
  // A value that only reads like a member (its quotes escaped) discloses nothing.
  expect(disclosedMembers(ok({ items: [], name: '{"partial": true, "total": 1}', total: 0 }))).toEqual([]);
  expect(disclosedMembers(json(503, { title: 'x, "items": []' }))).toEqual([]);
  expect(disclosedMembers({ body: '<html>', status: 502 })).toEqual([]);
  expect(disclosedMembers(ok({ items: [], meta: { omittedCount: 4, partial: true }, total: 0 }))).toEqual([
    'omittedCount',
    'partial',
  ]);
  expect(disclosedMembers(json(503, { code: 'SEARCH_UNAVAILABLE', items: [], retryable: true, total: 0 }))).toEqual([
    'items',
    'total',
  ]);
  expect(disclosedMembers(json(400, { code: 'REQUEST_INVALID', degraded: true, products: { items: [] } }))).toEqual([
    'degraded',
    'items',
    'products',
  ]);
});

it('reports internal metadata and any hidden value in the body, its decoded form or a header', () => {
  const marker = 'titan-exkluziv';
  const leaked = 'hidden-value';
  expect(leakedIn(listingZero, [marker])).toEqual([]);
  // A blank hidden value never matches, and member names in string values are no metadata.
  expect(leakedIn(listingZero, [''])).toEqual([]);
  expect(leakedIn(ok({ items: [], name: '{"partial": true}', total: 0 }), [marker])).toEqual([]);
  // A hidden value in a value, whatever its case or Unicode form, leaks.
  expect(leakedIn(ok({ items: [], name: 'TITAN-EXKLUZIV' }), [marker])).toEqual([leaked]);
  expect(
    leakedIn({ body: String.raw`{"items":[],"name":"titan\u002dexkluziv","total":0}`, status: 200 }, [marker]),
  ).toEqual([leaked]);
  expect(leakedIn(ok({ items: [], name: 'titan-exkluzi\u0301v' }), ['titan-exkluzív'])).toEqual([leaked]);
  // The same value hidden in a response header leaks.
  expect(leakedIn({ ...listingZero, headers: [['x-ontos-debug', marker]] }, [marker])).toEqual([leaked]);
  // Internal metadata and a hidden value are both reported, never the value itself.
  const both = ok({ items: [], meta: { partial: true }, name: marker, total: 0 });
  expect(leakedIn(both, [marker])).toEqual(['partial', leaked]);
});

it.effect('captures response headers so the shared leak check scans them', () =>
  Effect.gen(function* capturedHeaders() {
    const marker = 'titan-exkluziv';
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response('{"items":[]}', { headers: { 'x-ontos-debug': marker }, status: 200 }),
        ),
      ),
    );
    const answer = yield* exchange(client, HttpClientRequest.get('https://storefront.invalid/search'));
    expect(answer.headers).toContainEqual(['x-ontos-debug', marker]);
    expect(leakedIn(answer, [marker])).toEqual(['hidden-value']);
  }),
);

it.effect('passes each bound question only with its own outcome and an answer that discloses nothing', () =>
  Effect.gen(function* bounds() {
    const { asked, read } = scriptedReader(wellBehaved());
    yield* runQuestionBoundChecks(read, token, Duration.seconds(30)).pipe(offline);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual([...Array.from({ length: 15 }, () => 'PASS'), 'BLOCKED']);
    expect(asked[0]).toEqual({ body: { limit: 24, locale: 'cs', query: OTHER_WHITESPACE }, route: 'listing' });
    expect(asked[14]?.body).toEqual({ locale: 'cs', query: wordsOfLength(token, QUERY_MAXIMUM) });
    expect(checks[4]?.fields).toMatchObject({ characters: 200, disclosed: 'none', outcome: NO_RESULTS, total: 0 });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a cut question, a refused legal one and a problem with results, and waits out a declared 503', () =>
  Effect.gen(function* wrongBounds() {
    const answers = wellBehaved();
    // The overlong listing question was cut to 200 characters and searched: an empty page, never a refusal.
    answers[1] = listingZero;
    // The NUL question was refused, but the problem carries an empty page as well.
    answers[2] = json(400, {
      code: 'REQUEST_INVALID',
      items: [],
      status: 400,
      title: 'Invalid request',
      total: 0,
      type: BLANK_TYPE,
    });
    // The longest legal full search was refused as if it were too long.
    answers[9] = refused;
    // The longest legal suggestions question met a declared outage first, then answered.
    answers.splice(14, 1, unavailable, suggestionsZero);
    const { read } = scriptedReader(answers);
    const fiber = yield* runQuestionBoundChecks(read, token, Duration.seconds(30)).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.join(fiber);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(
      checks.map(({ fields, verdict }) => [fields['outcome'] ?? null, fields['disclosed'] ?? null, verdict]),
    ).toEqual([
      [EMPTY_QUERY, 'none', 'PASS'],
      [NO_RESULTS, 'none', 'FAIL'],
      [INVALID, 'items,total', 'FAIL'],
      [INVALID, 'none', 'PASS'],
      [NO_RESULTS, 'none', 'PASS'],
      [EMPTY_QUERY, 'none', 'PASS'],
      [INVALID, 'none', 'PASS'],
      [INVALID, 'none', 'PASS'],
      [INVALID, 'none', 'PASS'],
      [INVALID, 'none', 'FAIL'],
      [EMPTY_QUERY, 'none', 'PASS'],
      [INVALID, 'none', 'PASS'],
      [INVALID, 'none', 'PASS'],
      [INVALID, 'none', 'PASS'],
      [NO_RESULTS, 'none', 'PASS'],
      [null, null, 'PASS'],
    ]);
    expect(checks[15]?.fields).toEqual({ catchingUp: 0, lost: 0, unavailable: 1, undeclared: 0 });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('reports a longest legal question still unavailable at the bound as unavailable, never no results', () =>
  Effect.gen(function* staysUnavailable() {
    const answers = wellBehaved();
    answers.splice(4, 1, ...Array.from({ length: 5 }, () => unavailable));
    const { read } = scriptedReader(answers);
    const fiber = yield* runQuestionBoundChecks(read, token, Duration.seconds(5)).pipe(offline, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(10));
    yield* Fiber.join(fiber);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks[4]).toMatchObject({ fields: { outcome: 'unavailable' }, httpStatus: 503, verdict: 'FAIL' });
    expect(checks[15]).toMatchObject({ fields: { unavailable: 5 }, verdict: 'PASS' });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
