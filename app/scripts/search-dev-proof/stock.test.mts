import { Effect, Option } from 'effect';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { Exchange, JsonBody, JsonValue } from './http.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { runStockChecks } from './stock.mts';

/*
 * The stock checks judged from answers DEV could give (P6): a stated stock passes, a stocked answer without it or one
 * the in-stock filter contradicts fails, and a stock outage, a route limit too small for stock, a Product whose roster
 * names no Variant or a stock Availability could not prove is BLOCKED with what DEV lacks. The reader sends nothing.
 */

const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const variantId = '5b0f5c1e-2f43-4c55-9a52-1f0c8f6b9a10';
const unitId = '0b5a8c1d-7e2f-4a3b-9c4d-5e6f7a8b9c0d';
const marketId = '6062b373-37a2-4c50-a1fa-db60087590e6';
const query = 'orchid';
const locale = 'cs';
const target = Option.some({ marketId, productId, query });
const IN_STOCK = 'IN_STOCK';
const OUT_OF_STOCK = 'OUT_OF_STOCK';
const UNKNOWN = 'UNKNOWN';
const CONFIGURATION_UNAVAILABLE = 'STOREFRONT_CONFIGURATION_UNAVAILABLE';

const json = (status: number, body: JsonValue): Exchange => ({ body: JSON.stringify(body), elapsedMs: 1, status });
const ok = (body: JsonValue) => json(200, body);
const product = {
  link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
  matches: [],
  name: 'orchid Bílá orchidej',
  productId,
};
/** A Variant whose stock Availability proved, with its amount in its own Unit. */
const provenVariant = (state: string, amount: string) => ({ available: { amount, unitId }, state, variantId });
/** A Variant whose stock Availability could not prove: no amount. */
const unknownVariant = { state: UNKNOWN, variantId };
const stocked = (state: string, variants: readonly JsonValue[]) => ({ ...product, stock: { state, variants } });
const listing = (items: readonly JsonValue[]) =>
  ok({ items, sort: 'RELEVANCE', state: 'results', total: items.length });
const outage = ok({ items: [product], sort: 'RELEVANCE', state: 'results', stock: { state: 'unavailable' }, total: 1 });
const full = (items: readonly JsonValue[]) =>
  ok({
    categories: { items: [], state: 'ready' },
    content: { items: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items, total: items.length },
    state: 'results',
  });
const configurationUnavailable = json(503, {
  code: CONFIGURATION_UNAVAILABLE,
  retryable: true,
  status: 503,
  title: 'Storefront configuration unavailable',
  type: 'about:blank',
});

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

it.effect('passes a stated stock on both routes, the in-stock filter and a listing without stock', () =>
  Effect.gen(function* statedStock() {
    const { asked, read } = scriptedReader([
      listing([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]),
      full([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]),
      listing([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]),
      listing([product]),
    ]);
    yield* runStockChecks(Option.some(read), target).pipe(offline);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
    expect(checks[1]?.fields).toMatchObject({
      route: 'full',
      state: IN_STOCK,
      variants: `${variantId} IN_STOCK 12 ${unitId}`,
    });
    expect(asked.map(({ route }) => route)).toEqual(['listing', 'full', 'listing', 'listing']);
    expect(asked.map(({ body }) => body)).toEqual([
      { limit: 24, locale, query, stock: { marketId } },
      { limit: 24, locale, query, stock: { marketId } },
      { filters: { stock: { inStock: true } }, limit: 24, locale, query, stock: { marketId } },
      { limit: 24, locale, query },
    ]);
    expect(yield* recorder.needsOnDev).toEqual([]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a stocked answer without the stock, a filter keeping an out-of-stock Product and unasked stock', () =>
  Effect.gen(function* contradicted() {
    const { read } = scriptedReader([
      listing([stocked(OUT_OF_STOCK, [provenVariant(OUT_OF_STOCK, '0')])]),
      full([product]),
      listing([stocked(OUT_OF_STOCK, [provenVariant(OUT_OF_STOCK, '0')])]),
      listing([stocked(IN_STOCK, [provenVariant(IN_STOCK, '1')])]),
    ]);
    yield* runStockChecks(Option.some(read), target).pipe(offline);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'FAIL', 'FAIL', 'FAIL']);
    expect(checks[0]?.fields).toMatchObject({ state: OUT_OF_STOCK, variants: `${variantId} OUT_OF_STOCK 0 ${unitId}` });
    expect(checks[1]?.fields).toMatchObject({ found: true, route: 'full' });
    expect(checks[2]?.fields).toMatchObject({ complete: true, found: true, state: OUT_OF_STOCK });
    expect(checks[3]?.fields).toMatchObject({ carried: true, found: true });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks on a stock outage and a route limit too small for stock, and still checks the plain listing', () =>
  Effect.gen(function* blocked() {
    const { asked, read } = scriptedReader([outage, configurationUnavailable, listing([product])]);
    yield* runStockChecks(Option.some(read), target).pipe(offline);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'PASS']);
    expect(checks[0]?.fields).toMatchObject({ route: 'listing', stock: 'unavailable' });
    expect(checks[1]).toMatchObject({ fields: { code: CONFIGURATION_UNAVAILABLE, route: 'full' }, httpStatus: 503 });
    expect(asked).toHaveLength(3);
    expect(yield* recorder.needsOnDev).toHaveLength(2);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks the in-stock filter on a stock outage after the listing proved the stock', () =>
  Effect.gen(function* filterOutage() {
    const { asked, read } = scriptedReader([
      listing([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]),
      full([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]),
      outage,
      listing([product]),
    ]);
    yield* runStockChecks(Option.some(read), target).pipe(offline);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS', 'BLOCKED', 'PASS']);
    expect(checks[2]).toMatchObject({ fields: { state: IN_STOCK }, httpStatus: 200 });
    expect(yield* recorder.needsOnDev).toEqual([checks[2]?.expected]);
    expect(asked).toHaveLength(4);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks a stocked 503 on each route with that route and its stocked owner attempts', () =>
  Effect.gen(function* routeLimits() {
    const { read } = scriptedReader([configurationUnavailable, configurationUnavailable, listing([product])]);
    yield* runStockChecks(Option.some(read), target).pipe(offline);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'PASS']);
    expect(checks[0]).toMatchObject({ fields: { code: CONFIGURATION_UNAVAILABLE, route: 'listing' }, httpStatus: 503 });
    expect(checks[0]?.expected).toContain('search.list with 8 owner attempts');
    expect(checks[1]?.expected).toContain('search.full with 5 owner attempts');
    expect(yield* recorder.needsOnDev).toEqual([checks[0]?.expected, checks[1]?.expected]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks a stock Availability could not prove and a Product whose roster names no Variant', () =>
  Effect.gen(function* unproven() {
    const { read } = scriptedReader([
      listing([stocked(UNKNOWN, [unknownVariant])]),
      full([stocked(UNKNOWN, [])]),
      listing([product]),
    ]);
    yield* runStockChecks(Option.some(read), target).pipe(offline);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'PASS']);
    expect(checks[0]?.fields).toMatchObject({ state: UNKNOWN, variants: `${variantId} UNKNOWN` });
    expect(checks[1]?.fields).toMatchObject({ route: 'full', state: UNKNOWN, variants: 'none' });
    expect(checks[0]?.expected).not.toBe(checks[1]?.expected);
    expect(yield* recorder.needsOnDev).toHaveLength(2);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks the stock checks without a served run Product and asks nothing', () =>
  Effect.gen(function* unserved() {
    const { asked, read } = scriptedReader([]);
    yield* runStockChecks(Option.some(read), Option.none()).pipe(offline);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED']);
    expect(asked).toEqual([]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

/** A target whose Variant the operator put a known amount on hand for. */
const expecting = (amount: string) => Option.some({ expected: { amount, variantId }, marketId, productId, query });

it.effect('passes the amount set on hand on both routes, the in-stock filter and the minimum filter at it', () =>
  Effect.gen(function* setAmount() {
    const seven = listing([stocked(IN_STOCK, [provenVariant(IN_STOCK, '7')])]);
    const { asked, read } = scriptedReader([
      seven,
      full([stocked(IN_STOCK, [provenVariant(IN_STOCK, '7')])]),
      seven,
      seven,
      listing([]),
      listing([product]),
    ]);
    yield* runStockChecks(Option.some(read), expecting('7')).pipe(offline);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
    expect(checks.map(({ step }) => step).slice(3, 5)).toEqual([
      'stock minimum 7 keeps the run Product',
      'stock minimum 8 drops the run Product',
    ]);
    expect(asked.map(({ body }) => body).slice(3, 5)).toEqual([
      { filters: { stock: { minimum: '7' } }, limit: 24, locale, query, stock: { marketId } },
      { filters: { stock: { minimum: '8' } }, limit: 24, locale, query, stock: { marketId } },
    ]);
    expect(yield* recorder.needsOnDev).toEqual([]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a stated amount other than the one set on hand, and a minimum above it that keeps the Product', () =>
  Effect.gen(function* otherAmount() {
    const twelve = listing([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]);
    const { read } = scriptedReader([
      twelve,
      full([stocked(IN_STOCK, [provenVariant(IN_STOCK, '12')])]),
      twelve,
      twelve,
      twelve,
      listing([product]),
    ]);
    yield* runStockChecks(Option.some(read), expecting('7')).pipe(offline);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['FAIL', 'FAIL', 'PASS', 'PASS', 'FAIL', 'PASS']);
    expect(checks[0]?.expected).toBe(`IN_STOCK with 7 on hand for Variant ${variantId}`);
    expect(checks[0]?.fields).toMatchObject({ variants: `${variantId} IN_STOCK 12 ${unitId}` });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('passes nothing on hand as out of stock 0, dropped by the in-stock filter and by minimum 1', () =>
  Effect.gen(function* takenBack() {
    const { asked, read } = scriptedReader([
      listing([stocked(OUT_OF_STOCK, [provenVariant(OUT_OF_STOCK, '0')])]),
      full([stocked(OUT_OF_STOCK, [provenVariant(OUT_OF_STOCK, '0')])]),
      listing([]),
      listing([]),
      listing([product]),
    ]);
    yield* runStockChecks(Option.some(read), expecting('0')).pipe(offline);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
    expect(checks[3]?.step).toBe('stock minimum 1 drops the run Product');
    expect(asked[3]?.body).toEqual({
      filters: { stock: { minimum: '1' } },
      limit: 24,
      locale,
      query,
      stock: { marketId },
    });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
