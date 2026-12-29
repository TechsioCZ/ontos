import { Duration, Effect, Fiber, Option, Predicate, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import {
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import {
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  filteredQuestionOf,
  judgeFilteredAnswer,
  judgeStorefrontAnswer,
  pollFilteredListing,
  pollSearch,
  scopedBearer,
  timedBearer,
} from './storefront.mts';
import { expect, it } from 'effect-rstest';

import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { exchange } from './http.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, proofRecorder, timingLine } from './report.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { typedPrefix } from './staff.mts';
import { StorefrontClientFileSchema } from './config.mts';
import type { DevProofConfig } from './config.mts';
import type { ProofRecord } from './seed.mts';
import { runTimings, staffSample, storefrontSample, summarizeTiming, timeKind } from './timing.mts';

const STAFF_SUGGESTIONS = 'staff.suggestions';
const productId = '10000000-0000-4000-8000-000000000001';
const tenantId = '10000000-0000-4000-8000-000000000002';
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const item = { link: unavailableLink, matches: [], name: 'Product', productId };
const target = { productId, productName: item.name };
const stale = { ...item, name: 'Starý název' };
const other = { ...item, productId: tenantId };
const productPage = (items: readonly JsonBody[], total?: number, nextCursor?: string) => {
  const page = total === undefined ? { items } : { items, total };
  return nextCursor === undefined ? page : { ...page, nextCursor };
};
const encoded = (page: JsonBody, elapsedMs = 4) => ({ body: JSON.stringify(page), elapsedMs, status: 200 });
const fullPage = (items: readonly JsonBody[], total?: number, nextCursor?: string) => ({
  categories: { state: 'disabled' },
  content: { state: 'disabled' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: productPage(items, total, nextCursor),
  state: 'results',
});

const filterKind = 'storefront.filter';
const categoryId = '435c5d01-e47d-47da-9c2c-c1393923a45b';

it.effect('requests facets for exactly the assigned Category on the Czech listing', () =>
  Effect.gen(function* verifyQuestion() {
    const question = filteredQuestionOf('orchid', categoryId);
    expect(question).toStrictEqual({
      facets: true,
      filters: { categoryIds: [categoryId] },
      limit: 24,
      locale: 'cs',
      query: 'orchid',
    });
    yield* Schema.decodeUnknownEffect(StorefrontProductSearchRequestSchema)(question);
  }),
);

it.effect('requires one current Product and a unique selected Category count equal to the explicit total', () =>
  Effect.gen(function* verifyAnswers() {
    const product = { ...item, name: 'orchid Bílá orchidej' };
    const localized = { productId, productName: product.name };
    const bucket = (count: number, id = categoryId) => ({ count, value: { categoryId: id, kind: 'category' } });
    const ready = (...values: ReturnType<typeof bucket>[]) => ({
      items: [{ key: { kind: 'category' }, kind: 'values', values }],
      state: 'ready',
    });
    const page = { facets: ready(bucket(1)), items: [product], sort: 'RELEVANCE', state: 'results' };
    const complete = { ...page, total: 1 };
    const decode = Schema.decodeUnknownEffect(StorefrontProductSearchResponseSchema);
    const admit = (body: JsonBody, status = 200) =>
      decode(body).pipe(
        Effect.map((answer) => judgeFilteredAnswer({ ...encoded(answer), status }, localized, categoryId)),
      );
    expect(yield* admit(complete)).toBe(true);
    expect(yield* admit(page)).toBe(false);
    expect(yield* admit({ ...complete, nextCursor: 'another-page' })).toBe(false);
    expect(yield* admit({ ...complete, items: [stale] })).toBe(false);
    expect(yield* admit({ ...complete, items: [{ ...product, productId: tenantId }] })).toBe(false);
    expect(yield* admit({ ...complete, facets: ready(bucket(2)), items: [other, product], total: 2 })).toBe(false);
    expect(yield* admit({ ...complete, facets: ready(bucket(2)), total: 2 })).toBe(false);
    expect(yield* admit({ ...complete, facets: ready(bucket(1, tenantId)) })).toBe(false);
    expect(yield* admit({ ...complete, facets: ready(bucket(1), bucket(1)) })).toBe(false);
    expect(yield* admit({ ...complete, facets: ready(bucket(1), bucket(2, tenantId)) })).toBe(true);
    expect(yield* admit({ ...complete, facets: ready(bucket(2)), items: [product, product], total: 2 })).toBe(false);
    expect(yield* admit({ ...complete, facets: ready(bucket(2)) })).toBe(false);
    expect(yield* admit({ ...complete, facets: { state: 'unavailable' } })).toBe(false);
    expect(yield* admit(complete, 202)).toBe(false);
    expect(yield* admit(complete, 503)).toBe(false);
    expect(
      judgeFilteredAnswer(encoded({ ...complete, items: [{ name: product.name, productId }] }), localized, categoryId),
    ).toBe(false);
  }),
);

it.effect('uses the listing budget for filtered searches and fails on a single overrun', () =>
  Effect.sync(() => {
    const { budgetMs } = summarizeTiming('storefront.listing', []);
    const sample = { elapsedMs: budgetMs, ok: true, status: 200 };
    expect(summarizeTiming(filterKind, [sample])).toMatchObject({ budgetMs, verdict: 'PASS' });
    expect(summarizeTiming(filterKind, [sample, { ...sample, elapsedMs: budgetMs + 1 }])).toMatchObject({
      overBudget: 1,
      verdict: 'FAIL',
    });
  }),
);

for (const route of ['listing', 'full', 'suggestions'] as const) {
  it.effect(`${route} retains malformed, empty and unrelated 200s as errors and accepts a later target`, () =>
    Effect.gen(function* positiveSamples() {
      const page = (items: readonly JsonBody[], total?: number, nextCursor?: string): JsonBody => {
        if (route === 'listing') {
          return { ...productPage(items, total, nextCursor), sort: 'RELEVANCE', state: 'results' };
        }
        if (route === 'full') {
          return fullPage(items, total, nextCursor);
        }
        return { groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' };
      };
      const admit = storefrontSample(route, target);
      expect(admit(encoded(page([stale]))).ok).toBe(false);
      expect(admit(encoded(page([other, stale]))).ok).toBe(false);
      expect(admit(encoded(page([item, item]))).ok).toBe(false);
      expect(admit(encoded(page([item, stale]))).ok).toBe(false);
      expect(admit({ ...encoded(page([item])), status: 503 }).ok).toBe(false);
      expect(admit(encoded({ state: 'empty_query' })).ok).toBe(false);
      expect(admit(encoded({ ...page([item]), unexpected: [item] })).ok).toBe(false);
      if (route === 'suggestions') {
        const category = { categoryId: productId, link: unavailableLink, name: item.name };
        expect(admit(encoded({ groups: [{ group: 'CATEGORIES', items: [category] }], state: 'suggestions' })).ok).toBe(
          false,
        );
        expect(admit(encoded({ state: 'disabled' })).ok).toBe(false);
      }
      if (route !== 'suggestions') {
        expect(admit(encoded(page([other, item], 1))).ok).toBe(false);
        expect(admit(encoded(page([other, item], 2))).ok).toBe(true);
        expect(admit(encoded(page([item], 2))).ok).toBe(false);
        expect(admit(encoded(page([item], 1, 'more'))).ok).toBe(false);
        expect(admit(encoded(page([item], 2, 'more'))).ok).toBe(true);
        expect(admit(encoded(page([item], undefined, 'more'))).ok).toBe(true);
      }
      const pages = [page([]), page([other]), page([{ productId }]), page([other, item])];
      let calls = 0;
      yield* timeKind(
        `storefront.${route}`,
        pages.length,
        Effect.sync(() => {
          const pageBody = pages[calls] ?? {};
          calls += 1;
          return admit(encoded(pageBody, calls));
        }),
      );
      expect(yield* (yield* ProofRecorder).timings).toMatchObject([
        { errors: 3, firstMs: 1, maxMs: 4, samples: 4, statuses: { '200': 4 }, verdict: 'FAIL' },
      ]);
      expect(admit(encoded(page([other, item]))).ok).toBe(true);
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}

it.effect('staff timings require the Category reference in its own module on both routes', () =>
  Effect.sync(() => {
    const ref = {
      moduleId: 'commerce.catalog',
      resourceId: productId,
      resourceType: 'commerce.catalog.product-category',
    };
    const hit = { kind: 'resource', ref: { ...ref, tenantId } };
    for (const mode of ['full', 'suggestions'] as const) {
      const admit = staffSample(mode, { ...ref, kind: 'category', marker: 'category' }, tenantId);
      const page = (row: typeof hit | typeof ref) =>
        encoded(mode === 'full' ? { partial: false, reports: [], results: [row] } : { suggestions: [row] });
      expect(admit(page(hit)).ok).toBe(true);
      expect(admit(page({ ...hit, ref: { ...hit.ref, moduleId: 'party.registry' } })).ok).toBe(false);
      expect(admit(page(ref)).ok).toBe(false);
    }
  }),
);

it.effect('keeps the distinguishing ordinal in DEV suggestions before and after localized renames', () =>
  Effect.sync(() => {
    const prefixes = [0, 1, 2, 3].map((ordinal) => typedPrefix(recordMarker('run', ordinal)));
    const renamed = [0, 2, 12].map((ordinal) => typedPrefix(recordMarker('run', ordinal, true)));
    expect(new Set([...prefixes, ...renamed]).size).toBe(7);
  }),
);

const listingKind = 'storefront.listing';
const fullKind = 'storefront.full';

const correlationId = 'abcdef01-2345-4678-babc-0123456789ab';
const offlineExchange = (id?: string) => {
  const client = HttpClient.make((request) => {
    const headers = new Headers();
    if (id !== undefined) {
      headers.set('X-Correlation-Id', id);
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(fullPage([item]), { headers })));
  });
  return exchange(client, HttpClientRequest.get('https://offline.invalid/search'));
};

it.effect('exchange admits only a single lowercase UUIDv4 correlation header', () =>
  Effect.gen(function* correlationHeader() {
    expect((yield* offlineExchange(correlationId)).correlationId).toBe(correlationId);
    for (const id of [
      undefined,
      correlationId.toUpperCase(),
      correlationId.replace('-4', '-7'),
      correlationId.replace('-b', '-c'),
      `${correlationId}, ${productId}`,
      `private-${correlationId}`,
    ]) {
      const answer = yield* offlineExchange(id);
      expect(answer.status).toBe(200);
      expect(answer).not.toHaveProperty('correlationId');
    }
  }),
);

it.effect('only storefront reports correlate the earliest maximum, never console output or a later tie', () =>
  Effect.gen(function* correlatedTiming() {
    const first = { ...(yield* offlineExchange(productId)), elapsedMs: 99.999, ok: true };
    const maximum = { ...(yield* offlineExchange(correlationId)), elapsedMs: 100, ok: true };
    const tie = { ...(yield* offlineExchange(tenantId)), elapsedMs: 100, ok: true };
    const samples = [first, maximum, tie];
    for (const kind of [listingKind, fullKind, 'storefront.suggestions'] as const) {
      const timing = summarizeTiming(kind, samples);
      expect(timing).toMatchObject({ slowestCorrelationId: correlationId, slowestIndex: 1 });
      expect(timingLine(timing)).not.toContain(correlationId);
    }
    for (const kind of ['staff.full', STAFF_SUGGESTIONS] as const) {
      expect(summarizeTiming(kind, samples)).not.toHaveProperty('slowestCorrelationId');
    }
    const missing = { ...(yield* offlineExchange()), elapsedMs: 100, ok: true };
    expect(summarizeTiming(fullKind, [first, missing, tie])).not.toHaveProperty('slowestCorrelationId');
    yield* timeKind(fullKind, 1, Effect.succeed(storefrontSample('full', target)(maximum)));
    expect(yield* (yield* ProofRecorder).timings).toMatchObject([{ slowestCorrelationId: correlationId }]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('counts each sample once, retaining transport times and rejecting schema-valid non-200s', () =>
  Effect.gen(function* samples() {
    const statuses = [200, null, 201, 200];
    let calls = 0;
    yield* timeKind(
      fullKind,
      statuses.length,
      Effect.sync(() => {
        const status = statuses[calls] ?? null;
        calls += 1;
        return storefrontSample('full', target)({ ...encoded(fullPage([item]), status === null ? 50 : calls), status });
      }),
    );
    expect(calls).toBe(4);
    expect((yield* (yield* ProofRecorder).timings)[0]?.slowestPhases).toBeUndefined();
    expect(yield* (yield* ProofRecorder).timings).toMatchObject([
      {
        errors: 2,
        firstMs: 1,
        maxMs: 50,
        overBudget: 0,
        p50Ms: 3,
        p95Ms: 50,
        samples: 4,
        slowestIndex: 1,
        statuses: { '200': 2, '201': 1, transport: 1 },
        subsequentMaxMs: 50,
        verdict: 'FAIL',
      },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('attributes both phases to the first slowest exchange, not the longest wait or read', () =>
  Effect.gen(function* slowestExchange() {
    const phases = [
      { elapsedMs: 99, headerWaitMs: 98 },
      { elapsedMs: 100, headerWaitMs: 60 },
      { elapsedMs: 100, headerWaitMs: 1 },
    ];
    let calls = 0;
    yield* timeKind(
      fullKind,
      20,
      Effect.sync(() => {
        const phase = phases[calls] ?? { elapsedMs: 10, headerWaitMs: 5 };
        calls += 1;
        return storefrontSample('full', target)({ ...encoded(fullPage([item])), ...phase });
      }),
    );
    expect(calls).toBe(20);
    expect(yield* (yield* ProofRecorder).timings).toMatchObject([
      {
        slowestIndex: 1,
        slowestPhases: { bodyReadMs: 40, headerWaitMs: 60 },
      },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('retains actual timings without inventing search samples when credential renewal fails', () =>
  Effect.gen(function* partialTiming() {
    const attempts = yield* Ref.make(0);
    yield* timeKind(
      fullKind,
      5,
      Ref.updateAndGet(attempts, (n) => n + 1).pipe(
        Effect.flatMap((attempt) =>
          attempt === 2
            ? Effect.fail({ body: '', elapsedMs: 99, status: 503 })
            : Effect.succeed(storefrontSample('full', target)(encoded(fullPage([item]), 7))),
        ),
      ),
    );
    const recorder = yield* ProofRecorder;
    expect(yield* Ref.get(attempts)).toBe(2);
    expect(yield* recorder.timings).toMatchObject([
      {
        firstMs: 7,
        maxMs: 7,
        samples: 1,
        slowestIndex: 0,
        statuses: { '200': 1 },
        verdict: 'BLOCKED',
      },
    ]);
    expect((yield* recorder.timings)[0]).not.toHaveProperty('subsequentMaxMs');
    expect(yield* recorder.checks).toMatchObject([{ httpStatus: 503, verdict: 'FAIL' }]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('keeps the first request in the verdict even when p95 meets the limit', () =>
  Effect.sync(() => {
    const samples = Array.from({ length: 20 }, (_, index) => ({
      elapsedMs: index === 0 ? 300.125 : 300,
      ok: true,
      status: 200,
    }));
    expect(summarizeTiming(STAFF_SUGGESTIONS, samples)).toMatchObject({
      firstMs: 300.125,
      maxMs: 300.125,
      overBudget: 1,
      p95Ms: 300,
      slowestIndex: 0,
      subsequentMaxMs: 300,
      verdict: 'FAIL',
    });
  }),
);

it.effect('reports no durations if the first credential fails', () =>
  Effect.gen(function* blocked() {
    yield* timeKind(listingKind, 5, Effect.fail({ body: '', elapsedMs: 99, status: 503 }));
    expect(yield* (yield* ProofRecorder).timings).toEqual([
      {
        budgetMs: summarizeTiming(listingKind, []).budgetMs,
        errors: 0,
        kind: listingKind,
        overBudget: 0,
        samples: 0,
        statuses: {},
        verdict: 'BLOCKED',
      },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const tenant = {
  legalEntityId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const client = {
  clientId: '00000000-0000-4000-8000-000000000003',
  sellingLegalEntityId: tenant.legalEntityId,
  storefrontAppId: 'offline',
  storefrontApplicationId: correlationId,
};
const pin = { buildMarker: 'first', compositionRevision: 'a'.repeat(64) };
const claims = {
  aud: 'commerce-storefront-api',
  compositionRevision: pin.compositionRevision,
  exp: 900,
  iat: 600,
  iss: 'offline',
  jti: client.clientId,
  principal: {
    ...tenant,
    authBindingId: client.clientId,
    authContextRef: 'offline',
    authenticationNamespaceId: 'offline',
    authMethod: 'api_key',
    principalId: client.clientId,
    trustedStorefrontId: client.storefrontAppId,
    trustedStorefrontResourceId: client.storefrontApplicationId,
  },
  sub: client.clientId,
  targetBuildMarker: pin.buildMarker,
  tokenUse: 'storefront_client_access',
  ver: 2,
};
const accessToken = (overrides: Partial<typeof claims> = {}) =>
  `e30.${Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString('base64url')}.offline`;

const issue = (status: number, overrides: Partial<typeof claims> = {}) =>
  Effect.succeed({
    answer: { body: 'private', elapsedMs: 1, status },
    token: Option.some({
      access_token: accessToken(overrides),
    }),
  });

const unexpectedSearch = () => Effect.die('invalid token dispatched a search');

it.effect('admits only HTTP 200 storefront credentials bound to the entire timing pin on every issuance', () =>
  Effect.gen(function* binding() {
    yield* TestClock.adjust(Duration.seconds(claims.iat));
    for (const overrides of [
      { exp: 901, iat: 601 },
      { exp: 600, iat: 300 },
      { exp: 840, iat: 540 },
      { principal: { ...claims.principal, authenticationNamespaceId: '' } },
      { aud: 'other' },
      { tokenUse: 'other' },
    ]) {
      const outcome = yield* pollSearch(
        'listing',
        () => true,
        Duration.seconds(1),
        timedBearer(issue(200, overrides), client, tenant, pin),
        unexpectedSearch,
      );
      expect(outcome.attempts).toBe(0);
    }
    for (const refused of [
      timedBearer(issue(200), client, tenant),
      timedBearer(issue(201), client, tenant, pin),
      timedBearer(issue(200), client, tenant, { ...pin, buildMarker: '' }),
      timedBearer(issue(200), client, tenant, { ...pin, buildMarker: 'second' }),
      timedBearer(issue(200), client, tenant, { ...pin, compositionRevision: 'b'.repeat(64) }),
      timedBearer(issue(200), client, { ...tenant, tenantId: client.clientId }, pin),
      timedBearer(issue(200), { ...client, clientId: tenant.tenantId }, tenant, pin),
      timedBearer(issue(200), { ...client, storefrontAppId: 'other' }, tenant, pin),
      timedBearer(issue(200), { ...client, sellingLegalEntityId: client.clientId }, tenant, pin),
    ]) {
      expect((yield* Effect.flip(refused)).body).toBe('');
    }
    let issued = 0;
    const next = yield* scopedBearer(
      timedBearer(
        Effect.suspend(() => {
          issued += 1;
          return issue(200, issued === 1 ? claims : { exp: 1140, iat: 840, targetBuildMarker: 'changed' });
        }),
        client,
        tenant,
        pin,
      ),
    );
    yield* next;
    yield* next;
    expect(issued).toBe(1);
    yield* TestClock.adjust('240 seconds');
    expect(yield* Effect.flip(next)).toEqual({ body: '', elapsedMs: 1, status: 200 });
    expect(issued).toBe(2);
  }).pipe(Effect.scoped),
);

const registered = Schema.decodeUnknownSync(StorefrontClientFileSchema)({
  ...client,
  marketId: tenantId,
  secret: 'offline',
  storefrontApplicationId: correlationId,
});
const account: DevProofConfig['accounts']['owner'] = {
  email: 'owner@offline.invalid',
  expectedState: 'authenticated',
  password: registered.secret,
  principalId: registered.clientId,
  tenantId: tenant.tenantId,
};
const config = {
  accounts: {
    finance: account,
    norole: account,
    otherTenant: account,
    owner: account,
    sales: account,
    warehouse: account,
  },
  demoTenant: tenant,
  isolationClients: [],
  otherTenant: tenant,
  pin,
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://edge.invalid',
  storefrontClient: Option.some(registered),
};
const served = { ...target, client: registered, query: 'orchid' };
const assigned = { ...served, assignedCategoryId: categoryId };
const listing = { items: [item], sort: 'RELEVANCE', state: 'results' };
const filteredPage = (count: number) => ({
  ...listing,
  facets: {
    items: [
      { key: { kind: 'category' }, kind: 'values', values: [{ count, value: { categoryId, kind: 'category' } }] },
    ],
    state: 'ready',
  },
});
const completePage = { ...filteredPage(1), total: 1 };

const offlineStorefront = (responses: readonly Response[]) => {
  const calls: string[] = [];
  let filtered = 0;
  const http = HttpClient.make((request) => {
    expect(request.method).toBe('POST');
    const reply = (response: Response) => Effect.succeed(HttpClientResponse.fromWeb(request, response));
    if (request.url === `${config.shellOrigin}/shell-super-app-api/auth/oauth2/token`) {
      calls.push('token');
      return reply(Response.json({ access_token: accessToken(), expires_in: 300, token_type: 'Bearer' }));
    }
    expect(request.headers['authorization']).toBe(`Bearer ${accessToken()}`);
    expect(request.headers['ontos-channel']).toBe('B2C');
    const base = `${config.storefrontApi}/storefront/v1`;
    if (request.url === `${base}/searches`) {
      calls.push('full');
      return reply(Response.json(fullPage([item])));
    }
    if (request.url === `${base}/search-suggestions`) {
      calls.push('suggestions');
      return reply(Response.json({ groups: [{ group: 'PRODUCTS', items: [item] }], state: 'suggestions' }));
    }
    expect(request.url).toBe(`${base}/product-searches`);
    if (!Predicate.isTagged(request.body, 'Uint8Array')) {
      return Effect.die('expected JSON listing');
    }
    const question = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontProductSearchRequestSchema))(
      new TextDecoder().decode(request.body.body),
    );
    if (question.filters === undefined) {
      calls.push('listing');
      return reply(Response.json(listing));
    }
    expect(question).toStrictEqual(filteredQuestionOf(served.query, categoryId));
    calls.push('filter');
    const response = responses[filtered];
    filtered += 1;
    return response === undefined ? Effect.die('unexpected filtered request') : reply(response);
  });
  return { calls, http };
};

for (const scenario of ['wrong count', 'ready', 'unassigned'] as const) {
  it.effect(`runTimings measures only confirmed Category filters without retries: ${scenario}`, () =>
    Effect.gen(function* measureFilter() {
      yield* TestClock.adjust(Duration.seconds(claims.iat));
      const missing = scenario === 'unassigned';
      const wrong = scenario === 'wrong count';
      const { calls, http } = offlineStorefront(
        missing
          ? []
          : [Response.json(wrong ? { ...filteredPage(2), total: 1 } : completePage), Response.json(completePage)],
      );
      yield* runTimings({
        config,
        owner: Option.none(),
        pin,
        samples: 2,
        storefront: Option.some(missing ? served : assigned),
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
      const recorder = yield* ProofRecorder;
      const timings = yield* recorder.timings;
      const ordinary = ['token', 'listing', 'listing', 'full', 'full', 'suggestions', 'suggestions'];
      expect(calls).toEqual(missing ? ordinary : [...ordinary, 'filter', 'filter']);
      const filters = timings.filter(({ kind }) => kind === filterKind);
      if (missing) {
        expect(filters).toEqual([]);
        expect(yield* recorder.checks).toMatchObject([{ phase: 'timing', step: filterKind, verdict: 'BLOCKED' }]);
      } else {
        expect(filters).toMatchObject([
          { errors: wrong ? 1 : 0, samples: 2, statuses: { '200': 2 }, verdict: wrong ? 'FAIL' : 'PASS' },
        ]);
      }
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}

it.effect('filtered readiness reuses the pinned token through a 503, withheld total and unavailable facets', () =>
  Effect.gen(function* readiness() {
    yield* TestClock.adjust(Duration.seconds(claims.iat));
    const { calls, http } = offlineStorefront([
      Response.json(completePage, { status: 503 }),
      Response.json(filteredPage(1)),
      Response.json({ ...completePage, facets: { state: 'unavailable' } }),
      Response.json(completePage),
    ]);
    const fiber = yield* pollFilteredListing(config, assigned, categoryId, Duration.seconds(4)).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.forkChild,
    );
    yield* TestClock.adjust('3 seconds');
    expect(yield* Fiber.join(fiber)).toMatchObject({
      answer: { status: 200 },
      attempts: 4,
      elapsedMs: 3000,
      fields: { statuses: '200,503' },
      non200: 1,
      passes: true,
    });
    expect(calls).toEqual(['token', 'filter', 'filter', 'filter', 'filter']);
  }),
);

it.effect('filtered readiness refuses a bearer for another composition before contacting the edge', () =>
  Effect.gen(function* wrongPin() {
    yield* TestClock.adjust(Duration.seconds(claims.iat));
    const { calls, http } = offlineStorefront([]);
    const changed = { ...config, pin: { ...pin, compositionRevision: 'b'.repeat(64) } };
    const outcome = yield* pollFilteredListing(changed, assigned, categoryId, Duration.seconds(3)).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    expect(outcome).toMatchObject({ attempts: 0, fields: { credentialStatus: 200 }, passes: false });
    expect(calls).toEqual(['token']);
  }),
);

it.effect('keeps all 200s and counts missing or wrong products separately for each Staff read', () =>
  Effect.gen(function* staffTimings() {
    const staffTarget: ProofRecord = {
      kind: 'product',
      marker: 'orchid',
      moduleId: 'commerce.catalog',
      resourceId: 'product-1',
      resourceType: 'commerce.catalog.product',
    };
    const { moduleId, resourceId, resourceType } = staffTarget;
    const ref = { moduleId, resourceId, resourceType, tenantId: config.accounts.owner.tenantId };
    const hit = { kind: 'resource', ref };
    const decodeFull = Schema.decodeUnknownEffect(OntosSearchResponseSchema);
    const typeahead = Schema.decodeUnknownEffect(OntosSearchSuggestionsResponseSchema);
    const found = yield* decodeFull({ partial: false, reports: [], results: [hit] });
    const suggested = yield* typeahead({ suggestions: [hit] });
    const replies = [
      found,
      yield* decodeFull({ ...found, results: [] }),
      found,
      suggested,
      yield* typeahead({ suggestions: [{ ...hit, ref: { ...ref, resourceId: 'product-2' } }] }),
      yield* typeahead({ suggestions: [] }),
    ];
    const calls: unknown[] = [];
    const shell = HttpClient.make((request, url) => {
      const body = Predicate.isTagged(request.body, 'Uint8Array')
        ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
            new TextDecoder().decode(request.body.body),
          )
        : null;
      calls.push({ body, path: url.pathname });
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(replies.shift())));
    });
    const revision = 'a'.repeat(64);
    const browser = {
      account: config.accounts.owner,
      browser: { client: shell, origin: config.shellOrigin },
      compositionRevision: Option.some(revision),
      legalEntityId: Option.none<string>(),
    };
    yield* runTimings({
      config,
      owner: Option.some({ browser, revision, target: staffTarget }),
      pin,
      samples: 3,
      storefront: Option.none(),
    }).pipe(Effect.provideService(HttpClient.HttpClient, shell));
    const full = {
      body: { compositionRevision: revision, query: 'orchid' },
      path: '/shell-super-app-api/shell/search',
    };
    const suggestions = {
      body: { compositionRevision: revision, purpose: 'suggestions', query: 'orchi' },
      path: '/shell-super-app-api/shell/search-suggestions',
    };
    expect(calls).toEqual([full, full, full, suggestions, suggestions, suggestions]);
    const recorder = yield* ProofRecorder;
    const failed = { samples: 3, statuses: { '200': 3 }, verdict: 'FAIL' };
    expect(yield* recorder.timings).toMatchObject([
      { errors: 1, kind: 'staff.full', ...failed },
      { errors: 2, kind: STAFF_SUGGESTIONS, ...failed },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('proves old-name absence only from a complete, answered listing and by ID regardless of title', () =>
  Effect.sync(() => {
    const current = { productId: 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9', productName: 'Current title' };
    const miss = { items: [], sort: 'RELEVANCE', state: 'results' };
    const previous = { link: unavailableLink, matches: [], name: 'Previous title', productId: current.productId };
    const gone = (body: JsonBody, status = 200) =>
      Option.exists(
        judgeStorefrontAnswer('listing', { body: JSON.stringify(body), elapsedMs: 1, status }, current, 'absent'),
        ({ passes }) => passes,
      );
    expect(gone(miss)).toBe(false);
    expect(gone({ ...miss, total: 0 })).toBe(true);
    expect(gone({ ...miss, items: [previous], total: 1 })).toBe(false);
    expect(gone({ ...miss, nextCursor: 'another-page', total: 0 })).toBe(false);
    expect(gone({ ...miss, total: 1 })).toBe(false);
    expect(gone({ state: 'empty_query' })).toBe(false);
    expect(gone({ ...miss, total: 0 }, 202)).toBe(false);
  }),
);
