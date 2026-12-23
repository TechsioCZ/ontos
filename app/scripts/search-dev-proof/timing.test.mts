import { Duration, Effect, Fiber, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontClientTokenResponseSchema } from '../../packages/shared-contracts/src/storefront-client-token.ts';
import { StorefrontClientFileSchema } from './config.mts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import type { ProofRecord } from './seed.mts';
import { judgeStorefrontAnswer, pollFilteredListing } from './storefront.mts';
import { runTimings } from './timing.mts';

const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const otherTenant = { legalEntityId: 'other', tenantId: '2324e814-2274-41bc-92bf-10803cb30c8a' };
const account = (key: ProofAccountKey): ProofAccount => ({
  email: `${key}@example.invalid`,
  expectedState: 'authenticated',
  key,
  password: Redacted.make('unused'),
  principalId: key,
  tenantId: key === 'otherTenant' ? otherTenant.tenantId : tenantId,
});
const config: DevProofConfig = {
  accounts: {
    finance: account('finance'),
    norole: account('norole'),
    otherTenant: account('otherTenant'),
    owner: account('owner'),
    sales: account('sales'),
    warehouse: account('warehouse'),
  },
  demoTenant: { legalEntityId: 'unused', tenantId },
  isolationClients: [],
  otherTenant,
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://storefront.invalid',
  storefrontClient: Option.none(),
};

it.effect('keeps all 200s and counts missing or wrong products separately for each Staff read', () =>
  Effect.gen(function* timings() {
    const target: ProofRecord = {
      kind: 'product',
      marker: 'orchid',
      moduleId: 'commerce.catalog',
      resourceId: 'product-1',
      resourceType: 'commerce.catalog.product',
    };
    const { moduleId, resourceId, resourceType } = target;
    const ref = { moduleId, resourceId, resourceType, tenantId };
    const hit = { kind: 'resource', ref };
    const fullPage = Schema.decodeUnknownSync(OntosSearchResponseSchema);
    const typeahead = Schema.decodeUnknownSync(OntosSearchSuggestionsResponseSchema);
    const found = fullPage({ partial: false, reports: [], results: [hit] });
    const suggested = typeahead({ suggestions: [hit] });
    const replies = [
      found,
      fullPage({ ...found, results: [] }),
      found,
      suggested,
      typeahead({ suggestions: [{ ...hit, ref: { ...ref, resourceId: 'product-2' } }] }),
      typeahead({ suggestions: [] }),
    ];
    const calls: unknown[] = [];
    const client = HttpClient.make((request, url) => {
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
      browser: { client, origin: config.shellOrigin },
      compositionRevision: Option.some(revision),
      legalEntityId: Option.none<string>(),
    };
    yield* runTimings({
      config,
      owner: Option.some({ browser, revision, target }),
      samples: 3,
      storefront: Option.none(),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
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
      { errors: 2, kind: 'staff.suggestions', ...failed },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

const ok = (body: JsonBody) => ({ body, status: 200 });
const refused = (body: JsonBody) => ({ body, status: 503 });

it.effect('proves old-name absence only from a complete, answered listing and by ID regardless of title', () =>
  Effect.sync(() => {
    const target = { productId: 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9', productName: 'Current title' };
    const miss = { items: [], sort: 'RELEVANCE', state: 'results' };
    const stale = { link: unavailableLink, matches: [], name: 'Previous title', productId: target.productId };
    const gone = (body: JsonBody, status = 200) =>
      Option.exists(
        judgeStorefrontAnswer('listing', { body: JSON.stringify(body), elapsedMs: 1, status }, target, 'absent'),
        ({ passes }) => passes,
      );
    expect(gone(miss)).toBe(false);
    expect(gone({ ...miss, total: 0 })).toBe(true);
    expect(gone({ ...miss, items: [stale], total: 1 })).toBe(false);
    expect(gone({ ...miss, nextCursor: 'another-page', total: 0 })).toBe(false);
    expect(gone({ ...miss, total: 1 })).toBe(false);
    expect(gone({ state: 'empty_query' })).toBe(false);
    expect(gone({ ...miss, total: 0 }, 202)).toBe(false);
  }),
);

const token = (accessToken: string) =>
  ok(
    Schema.decodeUnknownSync(StorefrontClientTokenResponseSchema)({
      access_token: accessToken,
      expires_in: GATEWAY_ASSERTION_TTL_SECONDS,
      token_type: 'Bearer',
    }),
  );

const storefrontFixture = () => {
  const client = Schema.decodeUnknownSync(StorefrontClientFileSchema)({
    clientId: '4ace6e93-22c5-48ef-bae2-d57096f883df',
    marketId: '6062b373-37a2-4c50-a1fa-db60087590e6',
    secret: 'unused',
    sellingLegalEntityId: '8ecba3b9-7ea2-4840-a58c-05a36dfac693',
    storefrontAppId: 'shop',
    storefrontApplicationId: '14d14c1b-cd49-43c0-9c4a-c7f2558bd688',
  });
  const query = 'orchid';
  const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
  const productName = 'orchid Bílá orchidej';
  const product = { link: unavailableLink, matches: [], name: productName, productId };
  const assignedCategoryId = '435c5d01-e47d-47da-9c2c-c1393923a45b';
  const category = (count: number, categoryId = assignedCategoryId) => ({
    count,
    value: { categoryId, kind: 'category' },
  });
  const ready = (...values: ReturnType<typeof category>[]) => ({
    items: [{ key: { kind: 'category' }, kind: 'values', values }],
    state: 'ready',
  });
  const filtered = Schema.decodeUnknownSync(StorefrontProductSearchResponseSchema);
  const credentials = btoa(`${client.clientId}:unused`);
  const issue = {
    authorization: `Basic ${credentials}`,
    body: { grant_type: 'client_credentials', legal_entity_id: client.sellingLegalEntityId },
    method: 'POST',
    url: `${config.shellOrigin}/shell-super-app-api/auth/oauth2/token`,
  };
  const seeded = { client, productId, productName, query };
  return { assignedCategoryId, category, filtered, issue, product, ready, seeded };
};

const scriptedHttp = (replies: { readonly body: JsonBody; readonly status: number }[], latency = Duration.zero) => {
  const calls: unknown[] = [];
  const http = HttpClient.make((request, url) => {
    const body = Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : '';
    calls.push({
      authorization: request.headers['authorization'],
      body:
        url.origin === config.shellOrigin
          ? Object.fromEntries(new URLSearchParams(body))
          : Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(body),
      method: request.method,
      url: url.href,
    });
    const reply = replies.shift();
    if (!reply) {
      return Effect.die('Unexpected storefront request');
    }
    const response = HttpClientResponse.fromWeb(request, Response.json(reply.body, { status: reply.status }));
    return url.origin === config.storefrontApi && Duration.isPositive(latency)
      ? Effect.sleep(latency).pipe(Effect.as(response))
      : Effect.succeed(response);
  });
  return { calls, http };
};

const storefrontTimingsFor = (scenario: 'facets' | 'products' | 'unassigned' | 'token failure') =>
  Effect.gen(function* storefrontTimings() {
    const { assignedCategoryId, category, filtered, issue, product, ready, seeded } = storefrontFixture();
    const { productId, productName, query } = seeded;
    const other = { ...product, productId: '72bcd003-fcd5-4676-b1c8-8354cb322ad1' };
    const stale = { ...product, name: `${productName} původní` };
    const listing = (...items: (typeof product)[]) =>
      Schema.decodeUnknownSync(StorefrontProductSearchResponseSchema)({ items, sort: 'RELEVANCE', state: 'results' });
    const disabled = { state: 'disabled' };
    const full = (...items: (typeof product)[]) =>
      Schema.decodeUnknownSync(StorefrontSearchResponseSchema)({
        categories: disabled,
        content: disabled,
        groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
        products: { items },
        state: 'results',
      });
    const suggestions = Schema.decodeUnknownSync(StorefrontSearchSuggestionsResponseSchema);
    const suggest = (...items: (typeof product)[]) =>
      suggestions({ groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' });
    const wrongGroup = suggestions({
      groups: [{ group: 'CATEGORIES', items: [{ categoryId: productId, link: unavailableLink, name: productName }] }],
      state: 'suggestions',
    });
    const empty = { state: 'empty_query' };
    const pageOfProducts = { ...listing(product), facets: ready(category(1)) };
    const complete = { ...pageOfProducts, total: 1 };
    const valid = ok(filtered(complete));
    const facetReplies = [
      valid,
      ok(filtered({ ...complete, facets: ready(category(1, other.productId)) })),
      ok(filtered({ ...complete, facets: ready(category(2)) })),
      ok(filtered({ ...complete, facets: { state: 'unavailable' } })),
      ok(filtered({ ...complete, facets: ready(category(1), category(1)) })),
      ok(filtered({ ...complete, facets: ready(category(2)), items: [other, product], total: 2 })),
      ok(filtered({ ...complete, facets: ready(category(1), category(2, other.productId)) })),
      valid,
    ];
    const productReplies = [
      ok(filtered({ ...complete, items: [stale] })),
      ok(filtered({ ...complete, items: [other] })),
      ok(filtered({ ...complete, facets: ready(category(2)), items: [product, product], total: 2 })),
      ok(filtered({ ...complete, nextCursor: 'another-page' })),
      ok(filtered(pageOfProducts)),
      ok(filtered({ ...complete, facets: ready(category(3)), total: 3 })),
      { ...valid, status: 202 },
      refused(filtered(complete)),
    ];
    const assigned = scenario !== 'unassigned';
    const tokenFailed = scenario === 'token failure';
    const replies = [
      token('listing'),
      ok(listing(product)),
      ok(listing()),
      ok(listing(other, stale)),
      refused(listing(product)),
      ok(listing(other, product)),
      ok(Schema.decodeUnknownSync(StorefrontProductSearchResponseSchema)(empty)),
      ok({ ...listing(product), ...full(product) }),
      ok(listing(product)),
      token('full'),
      ok(full(product)),
      ok(full(other)),
      ok(full(stale)),
      refused(full(product)),
      ok(full()),
      ok(Schema.decodeUnknownSync(StorefrontSearchResponseSchema)(empty)),
      ok({ ...full(product), ...listing(product) }),
      ok(full(other, product)),
      token('suggestions'),
      ok(suggest(other, product)),
      ok(suggest(other)),
      ok(suggest(stale)),
      refused(suggest(product)),
      ok(wrongGroup),
      ok(suggestions(disabled)),
      ok(suggestions(empty)),
      ok({ ...suggest(product), items: [product] }),
    ];
    if (tokenFailed) {
      replies.push(refused({}));
    } else if (assigned) {
      replies.push(token('filter'), ...(scenario === 'facets' ? facetReplies : productReplies));
    }
    const { calls, http } = scriptedHttp(replies);
    const samples = 8;
    yield* runTimings({
      config,
      owner: Option.none(),
      samples,
      storefront: Option.some(assigned ? { ...seeded, assignedCategoryId } : seeded),
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const reads = (route: string, bearer: string, body: JsonBody) =>
      Array.from({ length: samples }, () => ({
        authorization: `Bearer ${bearer}`,
        body,
        method: 'POST',
        url: `${config.storefrontApi}/storefront/v1/${route}`,
      }));
    const page = { limit: 24, locale: 'cs', query };
    expect(calls).toEqual([
      issue,
      ...reads('product-searches', 'listing', page),
      issue,
      ...reads('searches', 'full', page),
      issue,
      ...reads('search-suggestions', 'suggestions', { locale: 'cs', query: 'orchi' }),
      ...(assigned ? [issue] : []),
      ...(assigned && !tokenFailed
        ? reads('product-searches', 'filter', {
            ...page,
            facets: true,
            filters: { categoryIds: [assignedCategoryId] },
          })
        : []),
    ]);
    const recorder = yield* ProofRecorder;
    const failed = { samples, statuses: { '200': 7, '503': 1 }, verdict: 'FAIL' };
    const timings = yield* recorder.timings;
    expect(timings.slice(0, 3)).toMatchObject([
      { errors: 5, kind: 'storefront.listing', ...failed },
      { errors: 6, kind: 'storefront.full', ...failed },
      { errors: 7, kind: 'storefront.suggestions', ...failed },
    ]);
    if (!assigned || tokenFailed) {
      expect(timings).toHaveLength(3);
      const blocked = { phase: 'timing', step: 'storefront.filter', verdict: 'BLOCKED' };
      expect(yield* recorder.checks).toMatchObject([tokenFailed ? { ...blocked, httpStatus: 503 } : blocked]);
      return;
    }
    expect(timings.slice(3)).toMatchObject([
      {
        errors: scenario === 'facets' ? 5 : 8,
        kind: 'storefront.filter',
        samples,
        statuses: scenario === 'facets' ? { '200': 8 } : { '200': 6, '202': 1, '503': 1 },
        verdict: 'FAIL',
      },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive));

it.effect('requires a ready, unique assigned Category facet counted across the complete filtered listing', () =>
  storefrontTimingsFor('facets'),
);
it.effect('rejects stale, wrong, duplicate, incomplete or non-200 filtered Product answers', () =>
  storefrontTimingsFor('products'),
);
it.effect('blocks filter timing without an assignment and still measures the other storefront routes', () =>
  storefrontTimingsFor('unassigned'),
);
it.effect('records one refused token, not eight synthetic listing samples', () =>
  storefrontTimingsFor('token failure'),
);

const pollFixture = () => {
  const { assignedCategoryId, category, filtered, issue, product, ready, seeded } = storefrontFixture();
  const page = { facets: ready(category(1)), items: [product], sort: 'RELEVANCE', state: 'results' };
  const complete = filtered({ ...page, total: 1 });
  const read = {
    authorization: 'Bearer filter',
    body: {
      facets: true,
      filters: { categoryIds: [assignedCategoryId] },
      limit: 24,
      locale: 'cs',
      query: seeded.query,
    },
    method: 'POST',
    url: `${config.storefrontApi}/storefront/v1/product-searches`,
  };
  const poll = pollFilteredListing(config, seeded, assignedCategoryId, Duration.seconds(4));
  return { complete, credential: token('filter'), issue, page, poll, read };
};

it.effect('reuses one token through a 503, withheld total and unavailable facets until the filter is ready', () =>
  Effect.gen(function* catchUp() {
    const { complete, credential, issue, page, poll, read } = pollFixture();
    const { calls, http } = scriptedHttp([
      credential,
      refused(complete),
      ok(page),
      ok({ ...page, facets: { state: 'unavailable' }, total: 1 }),
      ok(complete),
    ]);
    const fiber = yield* poll.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(3));
    expect(yield* Fiber.join(fiber)).toMatchObject({
      answer: { status: 200 },
      attempts: 4,
      elapsedMs: 3000,
      fields: { statuses: '200,503' },
      non200: 1,
      passes: true,
    });
    expect(calls).toEqual([issue, read, read, read, read]);
  }),
);

it.effect('stops immediately on a malformed 200 or refusal and never counts a token as a listing', () =>
  Effect.gen(function* deniedFilter() {
    const { complete, credential, issue, poll, read } = pollFixture();
    for (const reply of [ok({ state: 'invalid' }), { body: complete, status: 403 }]) {
      const { calls, http } = scriptedHttp([credential, reply]);
      const result = yield* poll.pipe(Effect.provideService(HttpClient.HttpClient, http));
      expect(result).toMatchObject({
        answer: { status: reply.status },
        attempts: 1,
        elapsedMs: 0,
        non200: reply.status === 200 ? 0 : 1,
        passes: false,
      });
      expect(calls).toEqual([issue, read]);
    }
    const { calls, http } = scriptedHttp([refused({})]);
    const result = yield* poll.pipe(Effect.provideService(HttpClient.HttpClient, http));
    expect(result).toMatchObject({
      attempts: 0,
      fields: { credentialStatus: 503, statuses: '' },
      non200: 0,
      passes: false,
    });
    expect(result.answer).toBeUndefined();
    expect(calls).toEqual([issue]);
  }),
);

it.effect('respects the filter deadline during a retry delay and a slow successful response', () =>
  Effect.gen(function* deadline() {
    const { complete, credential, issue, page, poll, read } = pollFixture();
    for (const delay of [3500, 4100]) {
      const { calls, http } = scriptedHttp([credential, ok(delay < 4000 ? page : complete)], Duration.millis(delay));
      const fiber = yield* poll.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        attempts: 1,
        elapsedMs: 4000,
        fields: { problem: 'freshness timeout', statuses: delay < 4000 ? '200' : '' },
        passes: false,
      });
      expect(calls).toEqual([issue, read]);
    }
  }),
);
