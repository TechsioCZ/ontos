import { Duration, Effect, Fiber } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { Exchange, JsonBody, JsonValue } from './http.mts';
import {
  UNKNOWN_CATEGORY_ID,
  judgeCategoryFilterLeak,
  judgeCategoryIndistinguishable,
  judgeFullLeak,
  judgeListingLeak,
  judgeSuggestionsLeak,
  runLeakSuite,
} from './leak.mts';
import { judgeAddress, judgePage, linkTargets, runGroupLinkChecks, runLinkChecks } from './links.mts';
import type { LinkTarget } from './links.mts';
import { Outcome, classifyAnswer, isCatchingUp, newTally, readAnswered, runOutcomeChecks } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The Guest question suites judged from the answers DEV could give: a fast, empty or wrong answer never passes, a
 * disabled group or unavailable facets are BLOCKED, and unavailability is never read as "no results".
 */

const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const otherId = '72bcd003-fcd5-4676-b1c8-8354cb322ad1';
const categoryId = '435c5d01-e47d-47da-9c2c-c1393923a45b';
const variantId = '9b1f2c84-5d1e-4b0a-9c55-0d3c0f6f7a21';
const marker = 'alfazkabcdefghijca';
const productName = `${marker} Bílá orchidej`;
const hidden = { categoryId, marker, productId };
const SCREWDRIVERS = 'Šroubováky';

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
const refusedInput = json(400, {
  code: 'REQUEST_INVALID',
  status: 400,
  title: 'Invalid request',
  type: 'about:blank',
});
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const hit = (id: string, name = productName) => ({ link: unavailableLink, matches: [], name, productId: id });
const listing = (items: JsonValue[], extra: Record<string, JsonValue> = {}) =>
  ok({ items, sort: 'RELEVANCE', state: 'results', ...extra });
const ready = (items: JsonValue[]) => ({ items, state: 'ready' });
const disabled = { state: 'disabled' };
const full = (
  products: JsonValue[],
  extra: { readonly categories?: JsonValue; readonly content?: JsonValue; readonly total?: number } = {},
) =>
  ok({
    categories: extra.categories ?? ready([]),
    content: extra.content ?? ready([]),
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: extra.total === undefined ? { items: products } : { items: products, total: extra.total },
    state: 'results',
  });
const suggestions = (groups: JsonValue[]) => ok({ groups, state: 'suggestions' });
const categoryCount = (count: number, id = categoryId) => ({
  items: [
    { key: { kind: 'category' }, kind: 'values', values: [{ count, value: { categoryId: id, kind: 'category' } }] },
  ],
  state: 'ready',
});

const outcomeOf = (route: GuestRoute, answer: Exchange) => classifyAnswer(route, answer).outcome;
const listedVerdicts = (answer: Exchange) => {
  const { facets, hits } = judgeListingLeak(answer, hidden);
  return [hits.verdict, facets.verdict];
};
const filteredVerdict = (answer: Exchange) => judgeCategoryFilterLeak(answer, hidden).verdict;
const fullVerdicts = (answer: Exchange) => {
  const { categories, content, products } = judgeFullLeak(answer, hidden);
  return [products.verdict, categories.verdict, content.verdict];
};
const suggestedVerdict = (answer: Exchange) => judgeSuggestionsLeak(answer, hidden).verdict;
/** The run Category and an unknown Category asked once, or twice when the first pair disagreed. */
const indistinguishable = (...pairs: (readonly [Exchange, Exchange])[]) => {
  const [first, again] = pairs.map(([hiddenAnswer, unknown]) => ({ hidden: hiddenAnswer, unknown }));
  return first === undefined ? undefined : judgeCategoryIndistinguishable(first, again);
};
const addressVerdict = (target: LinkTarget) => judgeAddress(target).verdict;
const pageVerdict = (target: LinkTarget, answer: Exchange) => judgePage(target, answer).verdict;

/** The scripted Guest reader sends nothing; any HTTP request is a test failure. */
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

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

it.effect('tells results, no results, blank, invalid and unavailable apart and never reads 503 as no results', () =>
  Effect.sync(() => {
    expect(outcomeOf('listing', ok({ state: 'empty_query' }))).toBe('empty-query');
    expect(outcomeOf('listing', listing([], { total: 0 }))).toBe(Outcome.NoResults);
    // An empty page without an explicit zero, or with a next page, proves nothing.
    expect(outcomeOf('listing', listing([]))).toBe(Outcome.Malformed);
    expect(outcomeOf('listing', listing([], { nextCursor: 'more', total: 0 }))).toBe(Outcome.Malformed);
    expect(outcomeOf('listing', listing([hit(productId)], { total: 1 }))).toBe(Outcome.Results);
    expect(outcomeOf('full', full([], { categories: disabled, content: disabled }))).toBe(Outcome.NoResults);
    expect(outcomeOf('full', full([], { total: 2 }))).toBe(Outcome.Malformed);
    expect(
      outcomeOf('full', full([], { categories: ready([{ categoryId, link: unavailableLink, name: SCREWDRIVERS }]) })),
    ).toBe(Outcome.Results);
    expect(outcomeOf('suggestions', suggestions([{ group: 'PRODUCTS', items: [] }]))).toBe(Outcome.NoResults);
    expect(outcomeOf('suggestions', ok(disabled))).toBe('disabled');
    expect(outcomeOf('suggestions', refusedInput)).toBe('invalid');
    expect(outcomeOf('listing', json(400, { error: 'bad' }))).toBe('refused');
    expect(outcomeOf('full', unavailable)).toBe('unavailable');
    // A 503 that carries an empty page, or no problem at all, is not a declared unavailability and never no-results.
    expect(outcomeOf('listing', json(503, { items: [], sort: 'RELEVANCE', state: 'results', total: 0 }))).toBe(
      'undeclared-failure',
    );
    expect(outcomeOf('listing', LOST)).toBe('no-answer');
    expect(outcomeOf('listing', ok({ extra: 1, items: [], sort: 'RELEVANCE', state: 'results', total: 0 }))).toBe(
      Outcome.Malformed,
    );
  }),
);

const wellBehaved = () => [
  ok({ state: 'empty_query' }),
  refusedInput,
  listing([], { total: 0 }),
  ok({ state: 'empty_query' }),
  refusedInput,
  full([], { total: 0 }),
  ok({ state: 'empty_query' }),
  refusedInput,
  suggestions([]),
];

it.effect('passes blank, invalid and no-results questions only with their own outcome on each route', () =>
  Effect.gen(function* outcomes() {
    const { asked, read } = scriptedReader(wellBehaved());
    yield* runOutcomeChecks(read, 'zkabcdefghij', Duration.seconds(30)).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual([...Array.from({ length: 9 }, () => 'PASS'), 'BLOCKED']);
    expect(asked.slice(0, 3)).toEqual([
      { body: { limit: 24, locale: 'cs', query: '   ' }, route: 'listing' },
      { body: { limit: 24, locale: 'cs_CZ', query: 'nulazkabcdefghij' }, route: 'listing' },
      { body: { limit: 24, locale: 'cs', query: 'nulazkabcdefghij' }, route: 'listing' },
    ]);
    expect(asked[8]).toEqual({ body: { locale: 'cs', query: 'nulazkabcdefghij' }, route: 'suggestions' });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a fast empty page for a blank or invalid question and waits out a declared 503 for no results', () =>
  Effect.gen(function* wrongOutcomes() {
    const answers = wellBehaved();
    answers[0] = listing([], { total: 0 });
    answers[1] = listing([], { total: 0 });
    answers.splice(2, 1, unavailable, listing([], { total: 0 }));
    answers[7] = json(502, '<html>Bad gateway</html>');
    const { read } = scriptedReader(answers);
    const fiber = yield* runOutcomeChecks(read, 'zkabcdefghij', Duration.seconds(30)).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.join(fiber);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ fields, verdict }) => [fields['outcome'] ?? null, verdict])).toEqual([
      [Outcome.NoResults, 'FAIL'],
      [Outcome.NoResults, 'FAIL'],
      [Outcome.NoResults, 'PASS'],
      ['empty-query', 'PASS'],
      ['invalid', 'PASS'],
      [Outcome.NoResults, 'PASS'],
      ['undeclared-failure', 'FAIL'],
      ['invalid', 'PASS'],
      [Outcome.NoResults, 'PASS'],
      [null, 'FAIL'],
    ]);
    expect(checks[9]?.fields).toEqual({ catchingUp: 0, lost: 0, unavailable: 1, undeclared: 1 });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('reports a no-results question that stays unavailable to its bound as unavailable, not as no results', () =>
  Effect.gen(function* staysUnavailable() {
    const answers = wellBehaved();
    answers.splice(2, 1, ...Array.from({ length: 5 }, () => unavailable));
    const { read } = scriptedReader(answers);
    const fiber = yield* runOutcomeChecks(read, 'zkabcdefghij', Duration.seconds(5)).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(10));
    yield* Fiber.join(fiber);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks[2]).toMatchObject({ fields: { outcome: 'unavailable' }, httpStatus: 503, verdict: 'FAIL' });
    expect(checks[9]).toMatchObject({ fields: { unavailable: 5 }, verdict: 'PASS' });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('finds a hidden Product in hits, totals, facet and filter counts, Category, Content and suggestions', () =>
  Effect.sync(() => {
    expect(listedVerdicts(listing([], { facets: categoryCount(0), total: 0 }))).toEqual(['PASS', 'PASS']);
    expect(listedVerdicts(listing([hit(productId)], { facets: categoryCount(1), total: 1 }))).toEqual(['FAIL', 'FAIL']);
    // A total or a facet count above the visible items reveals the hidden Product.
    expect(listedVerdicts(listing([], { facets: categoryCount(0), total: 1 }))).toEqual(['FAIL', 'FAIL']);
    expect(listedVerdicts(listing([], { facets: categoryCount(1), total: 0 }))).toEqual(['PASS', 'FAIL']);
    expect(listedVerdicts(listing([], { facets: categoryCount(1, otherId), total: 0 }))).toEqual(['PASS', 'FAIL']);
    expect(listedVerdicts(listing([], { facets: { state: 'unavailable' }, total: 0 }))).toEqual(['PASS', 'BLOCKED']);
    expect(listedVerdicts(listing([], { nextCursor: 'more', total: 0 }))).toEqual(['FAIL', 'BLOCKED']);
    expect(listedVerdicts(unavailable)).toEqual(['FAIL', 'FAIL']);

    expect(filteredVerdict(listing([], { facets: categoryCount(0), total: 0 }))).toBe('PASS');
    expect(filteredVerdict(listing([], { facets: categoryCount(1), total: 0 }))).toBe('FAIL');
    expect(filteredVerdict(listing([hit(productId)], { facets: categoryCount(1), total: 1 }))).toBe('FAIL');
    expect(filteredVerdict(listing([], { total: 0 }))).toBe('BLOCKED');
    // Its only Product is hidden: any listed Product, a missing zero total or unavailability is no honest empty page.
    expect(filteredVerdict(listing([hit(otherId)], { facets: categoryCount(1), total: 1 }))).toBe('FAIL');
    expect(filteredVerdict(listing([], { facets: categoryCount(0) }))).toBe('FAIL');
    expect(filteredVerdict(unavailable)).toBe('FAIL');

    expect(fullVerdicts(full([], { total: 0 }))).toEqual(['PASS', 'PASS', 'PASS']);
    expect(fullVerdicts(full([hit(productId)]))).toEqual(['FAIL', 'FAIL', 'FAIL']);
    expect(fullVerdicts(full([], { total: 1 }))).toEqual(['FAIL', 'PASS', 'PASS']);
    expect(
      fullVerdicts(
        full([], {
          categories: ready([{ categoryId, link: unavailableLink, name: SCREWDRIVERS }]),
          content: ready([{ contentId: 'c-1', language: 'cs', link: unavailableLink, name: 'Návod', useKey: 'navod' }]),
        }),
      ),
    ).toEqual(['PASS', 'FAIL', 'FAIL']);
    expect(fullVerdicts(full([], { categories: disabled, content: disabled }))).toEqual(['PASS', 'BLOCKED', 'BLOCKED']);

    expect(suggestedVerdict(suggestions([{ group: 'PRODUCTS', items: [hit(otherId, 'jiný')] }]))).toBe('PASS');
    expect(suggestedVerdict(suggestions([{ group: 'PRODUCTS', items: [hit(productId)] }]))).toBe('FAIL');
    expect(
      suggestedVerdict(
        suggestions([{ group: 'CATEGORIES', items: [{ categoryId, link: unavailableLink, name: SCREWDRIVERS }] }]),
      ),
    ).toBe('FAIL');
    expect(suggestedVerdict(ok(disabled))).toBe('BLOCKED');
    expect(suggestedVerdict(ok({ state: 'empty_query' }))).toBe('BLOCKED');

    // Internal metadata or the hidden Product's word in any part of an answer fails the leak check.
    expect(
      listedVerdicts(ok({ items: [], meta: { partial: true }, sort: 'RELEVANCE', state: 'results', total: 0 })),
    ).toEqual(['FAIL', 'FAIL']);
    expect(listedVerdicts(listing([hit(otherId, marker)], { facets: categoryCount(0), total: 1 }))).toEqual([
      'FAIL',
      'FAIL',
    ]);
    expect(filteredVerdict(listing([], { facets: categoryCount(0), leaked: hidden.productId, total: 0 }))).toBe('FAIL');
    expect(fullVerdicts(full([hit(otherId, marker)]))).toEqual(['FAIL', 'FAIL', 'FAIL']);
    expect(suggestedVerdict(suggestions([{ group: 'PRODUCTS', items: [hit(otherId, marker)] }]))).toBe('FAIL');
    expect(suggestedVerdict(ok({ groups: [], meta: { partial: true }, state: 'suggestions' }))).toBe('FAIL');
  }),
);

it.effect('tells the run Category from an unknown one only by a byte difference, asking again once', () =>
  Effect.sync(() => {
    const empty = listing([], { facets: categoryCount(0, otherId), total: 0 });
    const counted = listing([], { facets: categoryCount(1, otherId), total: 0 });
    expect(indistinguishable([empty, empty])).toEqual({
      fields: { disclosed: 'none', firstAgreed: true, hiddenStatus: 200, sameBody: true, unknownStatus: 200 },
      verdict: 'PASS',
    });
    const disclosed = ok({ items: [], meta: { partial: true }, sort: 'RELEVANCE', state: 'results', total: 0 });
    expect(indistinguishable([disclosed, disclosed])).toMatchObject({
      fields: { disclosed: 'partial' },
      verdict: 'FAIL',
    });
    // A lane moving between the two questions: the second pair decides, the first disagreement stays reported.
    expect(indistinguishable([empty, counted], [counted, counted])).toMatchObject({
      fields: { firstAgreed: false },
      verdict: 'PASS',
    });
    expect(indistinguishable([empty, counted], [empty, counted])?.verdict).toBe('FAIL');
    // The hidden member made the run Category unavailable while an unknown one is empty: that is the leak.
    expect(indistinguishable([unavailable, empty], [unavailable, empty])?.verdict).toBe('FAIL');
    // Two identical refusals are no answer to compare.
    expect(indistinguishable([unavailable, unavailable])?.verdict).toBe('FAIL');
  }),
);

it.effect('waits out a lane catching up like a declared 503 and judges the last answer at the bound', () =>
  Effect.gen(function* catchingUp() {
    const catchingUpListing = listing([hit(otherId)], { facets: { state: 'unavailable' } });
    expect(isCatchingUp('listing', catchingUpListing)).toBe(true);
    expect(isCatchingUp('listing', listing([hit(otherId)], { facets: { state: 'unavailable' }, total: 1 }))).toBe(true);
    expect(isCatchingUp('listing', listing([hit(otherId)], { facets: categoryCount(1, otherId), total: 1 }))).toBe(
      false,
    );
    expect(isCatchingUp('listing', listing([hit(otherId)], { total: 1 }))).toBe(false);
    expect(isCatchingUp('full', full([hit(otherId)]))).toBe(true);
    expect(isCatchingUp('full', full([hit(otherId)], { total: 1 }))).toBe(false);
    expect(isCatchingUp('suggestions', suggestions([]))).toBe(false);
    expect(isCatchingUp('listing', unavailable)).toBe(false);

    const settled = listing([hit(otherId)], { facets: categoryCount(1, otherId), total: 1 });
    const waited = scriptedReader([catchingUpListing, settled]);
    const tally = newTally();
    const fiber = yield* readAnswered(waited.read, 'listing', {}, Duration.seconds(30), tally).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(1));
    expect((yield* Fiber.join(fiber)).answer).toBe(settled);
    expect(tally).toEqual({ catchingUp: 1, lost: 0, unavailable: 0, undeclared: 0 });

    // A lane that never settles within the bound is judged as it is: the check can still fail.
    const stuck = scriptedReader(Array.from({ length: 5 }, () => catchingUpListing));
    const stuckFiber = yield* readAnswered(stuck.read, 'listing', {}, Duration.seconds(5), newTally()).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(10));
    const last = (yield* Fiber.join(stuckFiber)).answer;
    expect(last).toBe(catchingUpListing);
    expect(judgeListingLeak(last, hidden).hits.verdict).toBe('FAIL');
  }),
);

it.effect('asks every Guest surface while the Product is hidden and waits out a lane catching up', () =>
  Effect.gen(function* leakSuite() {
    const browse = listing([], { facets: categoryCount(1), total: 0 });
    const { asked, read } = scriptedReader([
      unavailable,
      listing([], { facets: { state: 'unavailable' } }),
      listing([], { facets: categoryCount(0), total: 0 }),
      browse,
      browse,
      full([], { total: 0 }),
      suggestions([{ group: 'PRODUCTS', items: [] }]),
    ]);
    const fiber = yield* runLeakSuite(read, hidden, Duration.seconds(30)).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(2));
    yield* Fiber.join(fiber);
    expect(asked.map(({ body, route }) => [route, body])).toEqual([
      ['listing', { facets: true, limit: 24, locale: 'cs', query: marker }],
      ['listing', { facets: true, limit: 24, locale: 'cs', query: marker }],
      ['listing', { facets: true, limit: 24, locale: 'cs', query: marker }],
      ['listing', { facets: true, filters: { categoryIds: [categoryId] }, limit: 24, locale: 'cs' }],
      ['listing', { facets: true, filters: { categoryIds: [UNKNOWN_CATEGORY_ID] }, limit: 24, locale: 'cs' }],
      ['full', { limit: 24, locale: 'cs', query: marker }],
      ['suggestions', { locale: 'cs', query: marker.slice(0, -1) }],
    ]);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ step, verdict }) => [step, verdict])).toEqual([
      ['hidden Product: listing hits and total', 'PASS'],
      ['hidden Product: listing facet counts', 'PASS'],
      ['hidden Product: run Category filter counts', 'FAIL'],
      ['hidden Product: its Category answers like one that does not exist', 'PASS'],
      ['hidden Product: full search products and total', 'PASS'],
      ['hidden Product: Category results', 'PASS'],
      ['hidden Product: Content results', 'PASS'],
      ['hidden Product: suggestions', 'PASS'],
      ['hidden Product questions: Search unavailable answers are declared', 'PASS'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const productTarget = (url: string | null): LinkTarget => ({
  id: productId,
  kind: 'product',
  link: url === null ? null : { state: 'available', url },
  name: productName,
  source: 'full search',
  variantId,
});
const page = (status: number, html: string): Exchange => ({ body: html, elapsedMs: 1, status });
const productUrl = 'https://shop.example.invalid/orchidej';
const productPage = (current: boolean, name = productName, variant = variantId) =>
  `<main><h1>${name.replaceAll('&', '&amp;')}</h1><nav><ul><li><a class="b" ${current ? 'aria-current="true" ' : ''}href="?variant=${variant}">S</a></li></ul></nav></main>`;

it.effect('accepts only an available https address that keeps the exact choice and a page of exactly that record', () =>
  Effect.sync(() => {
    const at = productUrl;
    expect(addressVerdict(productTarget(at))).toBe('PASS');
    expect(addressVerdict(productTarget(null))).toBe('BLOCKED');
    expect(addressVerdict({ ...productTarget(at), link: { reason: 'NO_ROUTE', state: 'unavailable' } })).toBe(
      'BLOCKED',
    );
    expect(addressVerdict(productTarget(at.replace('https:', 'http:')))).toBe('FAIL');
    expect(addressVerdict(productTarget('https://user:secret@shop.example.invalid/orchidej'))).toBe('FAIL');
    expect(addressVerdict(productTarget(`${at}?variant=${variantId}`))).toBe('FAIL');
    const exact = { ...productTarget(`${at}?variant=${variantId}`), kind: 'variant' as const };
    expect(addressVerdict(exact)).toBe('PASS');
    expect(addressVerdict({ ...exact, link: { state: 'available', url: at } })).toBe('FAIL');
    const packageHit = {
      ...hit(productId),
      exactTarget: { kind: 'package', packageId: otherId, variantId },
      link: { navigationHint: 'not_applied', state: 'available', url: at },
    };
    const targets = linkTargets(full([packageHit]), suggestions([]), { marker, productId, productName, variantId });
    expect(targets.map(addressVerdict)).toEqual(['PASS']);
    const packageVerdicts = (link: LinkTarget['link']) => targets.map((target) => addressVerdict({ ...target, link }));
    expect(
      packageVerdicts({ navigationHint: 'not_applied', state: 'available', url: `${at}?package=${otherId}` }),
    ).toEqual(['FAIL']);
    expect(packageVerdicts({ state: 'available', url: at })).toEqual(['FAIL']);
    expect(packageVerdicts({ navigationHint: 'applied', state: 'available', url: at })).toEqual(['FAIL']);
    expect(packageVerdicts({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' })).toEqual(['BLOCKED']);

    const product = productTarget(at);
    expect(pageVerdict(product, page(200, productPage(false)))).toBe('PASS');
    expect(pageVerdict(product, page(200, productPage(false, 'Jiný produkt')))).toBe('FAIL');
    expect(pageVerdict(product, page(200, productPage(false, productName, otherId)))).toBe('FAIL');
    expect(pageVerdict(product, page(200, productPage(true)))).toBe('FAIL');
    expect(pageVerdict(exact, page(200, productPage(true)))).toBe('PASS');
    expect(pageVerdict(exact, page(200, productPage(false)))).toBe('FAIL');
    expect(pageVerdict(product, page(301, ''))).toBe('FAIL');
    expect(pageVerdict(product, page(404, 'Not found'))).toBe('FAIL');
    expect(pageVerdict(product, page(503, ''))).toBe('BLOCKED');
    expect(pageVerdict(product, LOST)).toBe('BLOCKED');
    const category: LinkTarget = {
      id: categoryId,
      kind: 'category',
      link: null,
      name: 'A & B',
      source: 'full search',
    };
    expect(pageVerdict(category, page(200, '<main><h1>A &amp; B</h1></main>'))).toBe('PASS');
    expect(pageVerdict(category, page(200, '<main><h1>A & B</h1></main>'))).toBe('FAIL');
  }),
);

it.effect(
  'follows the run Product link of both routes anonymously and blocks an exact-Variant kind this run did not see',
  () =>
    Effect.gen(function* links() {
      const url = productUrl;
      const linked = { ...hit(productId), link: { state: 'available', url } };
      const { read } = scriptedReader([
        full([linked], { total: 1 }),
        suggestions([{ group: 'PRODUCTS', items: [linked] }]),
      ]);
      const opened: { readonly authorization: string | null; readonly url: string }[] = [];
      const pages = [productPage(false), productPage(false, 'Jiný produkt')];
      const http = HttpClient.make((request, address) => {
        opened.push({ authorization: request.headers['authorization'] ?? null, url: address.href });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(pages.shift() ?? '', { headers: { 'content-type': 'text/html' } }),
          ),
        );
      });
      yield* runLinkChecks(read, { marker, productId, productName, variantId }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      expect(opened).toEqual([
        { authorization: null, url },
        { authorization: null, url },
      ]);
      const recorder = yield* ProofRecorder;
      expect((yield* recorder.checks).map(({ step, verdict }) => [step, verdict])).toEqual([
        ['full search Product link opens that exact Product', 'PASS'],
        ['suggestions Product link opens that exact Product', 'FAIL'],
        ['variant link', 'BLOCKED'],
      ]);
      expect(yield* recorder.needsOnDev).toEqual([]);
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect("follows every Category and article link of the group word's Full Search", () =>
  Effect.gen(function* groupLinks() {
    const categoryUrl = 'https://shop.example.invalid/c';
    const articleUrl = 'https://shop.example.invalid/a';
    const answer = full([], {
      categories: ready([{ categoryId, link: { state: 'available', url: categoryUrl }, name: 'Misky' }]),
      content: ready([
        {
          contentId: 'c-1',
          language: 'cs',
          link: { state: 'available', url: articleUrl },
          name: 'Péče',
          useKey: 'navod',
        },
      ]),
    });
    const opened: { readonly authorization: string | null; readonly url: string }[] = [];
    const pages = ['<main><h1>Misky</h1></main>', '<main><h1>Péče</h1></main>'];
    const http = HttpClient.make((request, address) => {
      opened.push({ authorization: request.headers['authorization'] ?? null, url: address.href });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(pages.shift() ?? '', { headers: { 'content-type': 'text/html' } }),
        ),
      );
    });
    yield* runGroupLinkChecks(answer).pipe(Effect.provideService(HttpClient.HttpClient, http));
    expect(opened).toEqual([
      { authorization: null, url: categoryUrl },
      { authorization: null, url: articleUrl },
    ]);
    const recorder = yield* ProofRecorder;
    expect((yield* recorder.checks).map(({ step, verdict }) => [step, verdict])).toEqual([
      ['full search Category link opens that exact Category', 'PASS'],
      ['full search article link opens that exact article', 'PASS'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
it.effect('blocks the Category and article link when Full Search turned those groups off', () =>
  Effect.gen(function* disabledLinks() {
    yield* runGroupLinkChecks(full([], { categories: disabled, content: disabled })).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const recorder = yield* ProofRecorder;
    expect((yield* recorder.checks).map(({ step, verdict }) => [step, verdict])).toEqual([
      ['category link', 'BLOCKED'],
      ['content link', 'BLOCKED'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails an exact Variant with a different canonical despite the correct selection', () =>
  Effect.gen(function* canonical() {
    const url = productUrl;
    const { read } = scriptedReader([
      full([{ ...hit(productId), link: { state: 'available', url } }]),
      suggestions([]),
    ]);
    const exact = { ...productTarget(`${url}?variant=${variantId}`), kind: 'variant' as const };
    const canonicals = [url, url, `${url}?variant=${variantId}`];
    const http = HttpClient.make((request, address) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            `<link href="${canonicals.shift() ?? ''}" rel="canonical"/>${productPage(address.search !== '')}`,
          ),
        ),
      ),
    );
    yield* runLinkChecks(read, { marker, productId, productName, variantId }, [
      exact,
      { ...exact, source: 'suggestions' },
    ]).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const recorder = yield* ProofRecorder;
    expect((yield* recorder.checks).map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'FAIL']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
