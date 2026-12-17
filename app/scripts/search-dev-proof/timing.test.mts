import { Duration, Effect, Option, Ref } from 'effect';
import { TestClock } from 'effect/testing';
import { pollSearch, scopedBearer, timedBearer } from './storefront.mts';
import { expect, it } from 'effect-rstest';

import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { exchange } from './http.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, ProofRecorderLive, timingLine } from './report.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { typedPrefix } from './staff.mts';
import { staffSample, storefrontSample, summarizeTiming, timeKind } from './timing.mts';

const productId = '10000000-0000-4000-8000-000000000001';
const tenantId = '10000000-0000-4000-8000-000000000002';
const item = { matches: [], name: 'Product', productId };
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
  products: productPage(items, total, nextCursor),
  state: 'results',
});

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
    }).pipe(Effect.provide(ProofRecorderLive)),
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
    for (const kind of ['staff.full', 'staff.suggestions'] as const) {
      expect(summarizeTiming(kind, samples)).not.toHaveProperty('slowestCorrelationId');
    }
    const missing = { ...(yield* offlineExchange()), elapsedMs: 100, ok: true };
    expect(summarizeTiming(fullKind, [first, missing, tie])).not.toHaveProperty('slowestCorrelationId');
    yield* timeKind(fullKind, 1, Effect.succeed(storefrontSample('full', target)(maximum)));
    expect(yield* (yield* ProofRecorder).timings).toMatchObject([{ slowestCorrelationId: correlationId }]);
  }).pipe(Effect.provide(ProofRecorderLive)),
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
  }).pipe(Effect.provide(ProofRecorderLive)),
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
  }).pipe(Effect.provide(ProofRecorderLive)),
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
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('keeps the first request in the verdict even when p95 meets the limit', () =>
  Effect.sync(() => {
    const samples = Array.from({ length: 20 }, (_, index) => ({
      elapsedMs: index === 0 ? 300.125 : 300,
      ok: true,
      status: 200,
    }));
    expect(summarizeTiming('staff.suggestions', samples)).toMatchObject({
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
  }).pipe(Effect.provide(ProofRecorderLive)),
);

const unexpectedSearch = () => Effect.die('invalid token dispatched a search');

it.effect('admits only HTTP 200 storefront credentials bound to the entire timing pin on every issuance', () =>
  Effect.gen(function* binding() {
    const tenant = {
      legalEntityId: '00000000-0000-4000-8000-000000000002',
      tenantId: '00000000-0000-4000-8000-000000000001',
    };
    const client = {
      clientId: '00000000-0000-4000-8000-000000000003',
      sellingLegalEntityId: tenant.legalEntityId,
      storefrontAppId: 'offline',
    };
    const pin = { buildMarker: 'first', compositionRevision: 'a'.repeat(64) };
    yield* TestClock.adjust('600 seconds');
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
      },
      sub: client.clientId,
      targetBuildMarker: pin.buildMarker,
      tokenUse: 'storefront_client_access',
      ver: 2,
    };
    const issue = (status: number, overrides: Partial<typeof claims> = {}) =>
      Effect.succeed({
        answer: { body: 'private', elapsedMs: 1, status },
        token: Option.some({
          access_token: `e30.${Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString('base64url')}.offline`,
        }),
      });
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
