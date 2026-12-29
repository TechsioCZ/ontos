import { Effect, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { it, expect } from 'effect-rstest';
import type { JsonValue, Exchange } from './http.mts';
import { contentUnavailableStep, runOwnerWindow } from './owner-drill.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const target = { marketId: 'market', productId, query: 'word' };
const json = (body: JsonValue, status = 200): Exchange => ({ body: JSON.stringify(body), elapsedMs: 1, status });
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' };
const item = { link, matches: [], name: 'Product', productId };
const article = { contentId: 'clanek-o-sroubovacich', language: 'cs', link, name: 'Šroubováky', useKey: 'article' };
const full = (content: JsonValue[]) =>
  json({
    categories: { items: [], state: 'ready' },
    content: { items: content, state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items: [item], total: 1 },
    state: 'results',
  });
const suggestions = (items: JsonValue[]) =>
  json({
    groups: [
      { group: 'CONTENT', items },
      { group: 'PRODUCTS', items: [item] },
    ],
    state: 'suggestions',
  });
const listing = (extra: Record<string, JsonValue>, fields: Record<string, JsonValue> = {}) =>
  json({ items: [{ ...item, ...extra }], sort: 'RELEVANCE', state: 'results', total: 1, ...fields });
const unavailable = (code: string) => json({ code, retryable: true, status: 503 }, 503);
const problem = unavailable('SEARCH_UNAVAILABLE');
const unitId = '0b9f5c1e-2f43-4c8e-9a7d-6e5b4a3c2d1f';
const variantId = '5b0f5c1e-2f43-4c55-9a52-1f0c8f6b9a10';
const prices = [
  {
    amount: '199.00',
    authority: 'DISPLAY_ONLY',
    currencyCode: 'CZK',
    evaluatedAt: '2026-12-18T10:00:00.000Z',
    outcome: 'PRICED',
    quantity: '1',
    taxBasis: 'PRE_TAX',
    unitId,
    variantId,
  },
];
const stock = { state: 'IN_STOCK', variants: [{ available: { amount: '2', unitId }, state: 'IN_STOCK', variantId }] };
const missing = { state: 'unavailable' };
const normal = [full([article]), suggestions([article])];
const empty = [full([]), suggestions([])];
const owners = Schema.Literals(['Content', 'Assortment', 'Availability', 'Pricing']);
const cases: readonly { before: Exchange[]; during: Exchange[]; owner: typeof owners.Type; wrong: Exchange[] }[] = [
  { before: normal, during: [problem, unavailable('CONTENT_UNAVAILABLE')], owner: 'Content', wrong: empty },
  {
    before: [listing({}), ...normal],
    during: [problem, problem, problem],
    owner: 'Assortment',
    wrong: [listing({}), ...empty],
  },
  {
    before: [listing({ stock })],
    during: [listing({}, { stock: missing })],
    owner: 'Availability',
    wrong: [listing({ stock })],
  },
  {
    before: [listing({ prices }), listing({ prices }, { sort: 'PRICE_ASC' })],
    during: [listing({}, { pricing: missing }), unavailable('CUSTOMER_DATA_UNAVAILABLE')],
    owner: 'Pricing',
    wrong: [listing({ prices: [] }), listing({})],
  },
];
/** Every check the window recorded, step and verdict, in order. */
const drill = (owner: typeof owners.Type, answers: Exchange[], signal = true) =>
  Effect.gen(function* fake() {
    yield* runOwnerWindow({
      article: 'word',
      owner,
      read: () => Effect.succeed(answers.shift() ?? problem),
      retail: { query: 'word', selector: {} },
      target,
      window: { confirmed: () => Effect.succeed(signal), wait: () => Effect.succeed(signal) },
    });
    return yield* (yield* ProofRecorder).checks;
  }).pipe(
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die('unexpected HTTP')),
    ),
  );
/** The verdicts of the window's H4 checks. */
const run = (owner: typeof owners.Type, answers: Exchange[], signal = true) =>
  drill(owner, answers, signal).pipe(
    Effect.map((checks) => checks.filter((c) => c.step.startsWith('H4 ')).map((c) => c.verdict)),
  );
const only = (verdicts: readonly string[], index: number, verdict: string) =>
  verdicts.map((other, i) => (i === index ? verdict : other));
for (const { before, during, owner, wrong } of cases) {
  it.effect(`${owner} checks every response and recovery against a healthy baseline`, () =>
    Effect.gen(function* test() {
      const pass = before.map(() => 'PASS');
      const blocked = before.map(() => 'BLOCKED');
      expect(yield* run(owner, [...before, ...during, ...before])).toEqual([...pass, ...pass]);
      // Each wrong answer fails its own check and no other.
      for (const [index, answer] of wrong.entries()) {
        const one = during.map((good, i) => (i === index ? answer : good));
        expect(yield* run(owner, [...before, ...one, ...before])).toEqual([...only(pass, index, 'FAIL'), ...pass]);
      }
      // Each probe that does not answer as before after restoration fails its own recovery check.
      for (const index of before.keys()) {
        const after = before.map((good, i) => (i === index ? problem : good));
        expect(yield* run(owner, [...before, ...during, ...after])).toEqual([...pass, ...only(pass, index, 'FAIL')]);
      }
      // Without the operator's signals, or without a healthy baseline (the positive control), nothing passes.
      expect(yield* run(owner, [...before, ...during, ...before], false)).toEqual([...blocked, ...blocked]);
      expect(yield* run(owner, [])).toEqual([...blocked, ...blocked]);
    }),
  );
}
it.effect('Content answered as before while it was said to be down is BLOCKED, never PASS', () =>
  Effect.gen(function* unobserved() {
    expect(yield* run('Content', [...normal, ...normal, ...normal])).toEqual(['BLOCKED', 'BLOCKED', 'PASS', 'PASS']);
  }),
);
const ROW_ROUTES = ['full', 'suggestions'] as const;
/** Row 1769#6's verdict on each route, sampled inside the drill's own Content window. */
const row = (answers: Exchange[], signal = true) =>
  drill('Content', answers, signal).pipe(
    Effect.map((checks) =>
      ROW_ROUTES.map((route) => checks.find((c) => c.step === contentUnavailableStep(route))?.verdict),
    ),
  );
const outage = (status: number, code: string, extra: Record<string, JsonValue> = {}) =>
  json({ code, retryable: true, status, ...extra }, status);
it.effect(
  'row 1769#6: inside the Content drill window an unavailable owner is answered unavailable, never ready-empty',
  () =>
    Effect.gen(function* contentRow() {
      for (const [during, verdict] of [
        [[unavailable('CONTENT_UNAVAILABLE'), problem], 'PASS'],
        [[outage(504, 'OWNER_SERVICE_TIMEOUT'), outage(504, 'OWNER_SERVICE_TIMEOUT')], 'PASS'],
        [empty, 'FAIL'],
        [normal, 'FAIL'],
        [[unavailable('AUTHORIZATION_UNAVAILABLE'), unavailable('AUTHORIZATION_UNAVAILABLE')], 'FAIL'],
        [
          [outage(503, 'CONTENT_UNAVAILABLE', { items: [] }), outage(503, 'CONTENT_UNAVAILABLE', { items: [] })],
          'FAIL',
        ],
      ] as const) {
        expect(yield* row([...normal, ...during, ...normal])).toEqual([verdict, verdict]);
      }
      // Without the operator's signals (no --drill-window) or without the article answered before, nothing is sampled.
      expect(yield* row([...normal, unavailable('CONTENT_UNAVAILABLE'), problem, ...normal], false)).toEqual([
        'BLOCKED',
        'BLOCKED',
      ]);
      expect(yield* row([...empty, unavailable('CONTENT_UNAVAILABLE'), problem, ...normal])).toEqual([
        'BLOCKED',
        'BLOCKED',
      ]);
    }),
);
