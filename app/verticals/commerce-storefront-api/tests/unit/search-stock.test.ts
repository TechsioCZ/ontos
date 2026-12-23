import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResultsSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchResultsSchema,
} from '@app/commerce-storefront-api-contracts/search';
import type {
  StorefrontProductSearchResponse,
  StorefrontProductSearchResults,
  StorefrontSearchResponse,
  StorefrontSearchResults,
} from '@app/commerce-storefront-api-contracts/search';
import { StorefrontPurchasingContextViewSchema } from '@app/commerce-customer-context-contracts/purchasing-context';
import { ConfigProvider, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import {
  AdmittedRouteDeadline,
  channelRouteOwnerAttempts,
  listingQuestionOwnerAttempts,
} from '../../api/ingress/channel-routes.ts';
import {
  answerSearchFull,
  answerSearchList,
  productSearchQuestion,
  searchQuestion,
} from '../../api/ingress/search-ingress.ts';

/** What Search states of every listing: the storefront's price policy and the orders it offers this question. */
const searchOffer = { metricScope: 'MATCHING_SELECTIONS', sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'] };

const tenantId = '50000000-0000-4000-8000-000000000001';
const sellerId = '70000000-0000-4000-8000-000000000001';
const brandId = '10000000-0000-4000-8000-000000000003';
const marketId = '6a9b9f1e-8e3d-4f3c-8d2e-0c1d2e3f4a5b';
const productA = '10000000-0000-4000-8000-000000000001';
const productB = '10000000-0000-4000-8000-000000000004';
const a1 = '10000000-0000-4000-8000-000000000002';
const b1 = '10000000-0000-4000-8000-000000000006';
const unitId = '10000000-0000-4000-8000-000000000009';
const instant = '2026-12-01T08:00:00.000Z';
const now = Date.parse(instant);
const issuedAt = '2026-12-01T07:59:59.000Z';
const expiresAt = '2026-12-01T08:00:02.000Z';
const issuer = 'https://shell.example.test';
const catalogRef = <Kind extends string>(resourceType: Kind, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${resourceType}`,
    tenantId,
  }) as const;

describe('The stock question as Search reads it (#1687, #1767)', () => {
  it('asks Search to answer the current stock roster of a listing question that names a Market', () => {
    const payload = Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
      locale: 'cs-CZ',
      query: 'drill',
      stock: { marketId },
    });
    expect(productSearchQuestion(payload, tenantId)).toStrictEqual({
      languageTag: 'cs-CZ',
      query: 'drill',
      stock: 'current',
    });
  });

  it('maps the stock filter as a filter for the edge and never sends it to Search', () => {
    const payload = Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
      filters: { brandIds: [brandId], stock: { inStock: true } },
      locale: 'cs-CZ',
      query: 'drill',
      stock: { marketId },
    });
    const question = productSearchQuestion(payload, tenantId);
    expect(question.filters).toStrictEqual({
      brands: [
        {
          moduleId: 'commerce.catalog',
          resourceId: brandId,
          resourceType: 'commerce.catalog.brand',
          tenantId,
        },
      ],
    });
  });

  it('does not ask Search for stock when the question names no stock', () => {
    const payload = Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
      locale: 'cs-CZ',
      query: 'drill',
    });
    const question = productSearchQuestion(payload, tenantId);
    expect(question).toStrictEqual({ languageTag: 'cs-CZ', query: 'drill' });
    expect(Object.hasOwn(question, 'stock')).toBe(false);
  });

  it('asks Search to answer the current stock roster of a Full Search question in its Market', () => {
    const payload = Schema.decodeUnknownSync(StorefrontSearchRequestSchema)({
      filters: { stock: { minimum: '2' } },
      locale: 'cs-CZ',
      query: 'drill',
      stock: { marketId },
    });
    expect(searchQuestion(payload)).toStrictEqual({
      languageTag: 'cs-CZ',
      query: 'drill',
      stock: 'current',
    });
  });
});

const json = (status: number, body: Schema.JsonObject) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

/** The storefront workload's channel of one admitted request, without the boundary: every credential is recorded. */
const directChannel = (
  audiences: string[],
  { customer = false }: { readonly customer?: boolean } = {},
): StorefrontChannelRequestContext => {
  const base: StorefrontChannelRequestContext = {
    channel: 'B2C',
    correlationId: 'support-42',
    delegate: (audience: string) =>
      Effect.sync(() => {
        audiences.push(audience);
        return {
          apiBaseUrl: new URL(`${issuer}/${audience}-api`),
          authorization: Redacted.make('Bearer delegated'),
          compositionRevision: 'revision-1',
        };
      }),
    refuse: (cause) =>
      makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
    sellingLegalEntityId: sellerId,
    startedAtMillis: now - 1100,
    storefrontAppId: 'shop-a',
    tenantId,
  };
  return customer
    ? {
        ...base,
        customer: {
          delegate: (audience: string) =>
            Effect.sync(() => {
              audiences.push(`customer:${audience}`);
              return {
                apiBaseUrl: new URL(`${issuer}/${audience}-api`),
                authorization: Redacted.make('Bearer customer-delegated'),
                compositionRevision: 'revision-1',
              };
            }),
        },
      }
    : base;
};

const unitRef = catalogRef('product-unit', unitId);
const a = { productRef: catalogRef('product', productA), unitRef, variantRef: catalogRef('variant', a1) };
const b = { productRef: catalogRef('product', productB), unitRef, variantRef: catalogRef('variant', b1) };
const hits = [a, b].map(({ productRef }, index) => ({
  identity: { kind: 'product', productRef },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'prefix' }],
  title: index === 0 ? 'Drill A' : 'Drill B',
}));
const defaultRoster: Schema.Json = {
  products: [a, b].map(({ productRef, unitRef: unit, variantRef }) => ({
    productRef,
    variants: [{ unitRef: unit, variantRef }],
  })),
  state: 'named',
};
const issuedView = Schema.decodeUnknownSync(StorefrontPurchasingContextViewSchema)({
  channelId: 'B2C',
  currencyCode: 'CZK',
  marketContextRef: 'context',
  marketId,
  operationTime: issuedAt,
  outcome: 'ISSUED',
  purchasingContext: {
    accessDecision: {
      decisionRef: 'ccc:display-only:access:anonymous-not-owner-verified',
      decisionRevision: 'nonce',
    },
    actor: {
      guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
      guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
      kind: 'GUEST',
    },
    commercialSettingsDecision: {
      decisionRef: 'ccc:display-only:commercial-settings:not-an-owner-decision',
      decisionRevision: 'nonce',
    },
    contextRef: 'context',
    contextRevision: '1',
    currencyResolution: {
      currencyCode: 'CZK',
      resolutionRef: 'ccc:display-only:currency:decided-when-issued',
      resolutionRevision: '1',
    },
    subject: {
      guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
      guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
      kind: 'GUEST',
    },
  },
  sellingLegalEntityId: sellerId,
  validUntil: expiresAt,
});
const availability = {
  evaluatedAt: instant,
  items: [
    {
      available: { amount: '5', unitRef },
      selection: { productRef: a.productRef, variantRef: a.variantRef },
      state: 'IN_STOCK',
      unitRef,
    },
    {
      available: { amount: '0', unitRef },
      selection: { productRef: b.productRef, variantRef: b.variantRef },
      state: 'OUT_OF_STOCK',
      unitRef,
    },
  ],
  purchasingContext: {
    contextRef: 'context',
    contextRevision: '1',
    dimensions: { ownerRef: 'context', ownerRevisionRef: '1', storefrontRef: 'shop-a' },
    scope: { channelId: 'B2C', legalEntityId: sellerId, marketId, tenantId },
    verificationRef: 'ccc:display-only:verification:nonce',
  },
};

interface StockScenario {
  readonly attempts?: number;
  readonly availability?: 'outage';
  readonly customer?: boolean;
  readonly facets?: boolean;
  /** Search's facet hypotheses of the page (`metricFacets`), when the edge asked them. */
  readonly metricFacets?: Schema.Json;
  readonly next?: string;
  readonly roster?: Schema.Json;
}

type SearchPayload =
  | (typeof StorefrontProductSearchRequestSchema)['Encoded']
  | (typeof StorefrontSearchRequestSchema)['Encoded'];
type SearchOutcome = Result.Result<StorefrontProductSearchResponse | StorefrontSearchResponse, StorefrontProblem>;
interface SearchCall {
  readonly body: Schema.JsonObject;
  readonly pathname: string;
}

const searchAnswerBody = (
  route: 'search.list' | 'search.full',
  scenario: StockScenario,
  roster: Schema.Json,
): Schema.JsonObject => {
  const products = {
    hits,
    ...(scenario.next === undefined ? undefined : { next: scenario.next }),
    stock: roster,
    total: { kind: 'exact' as const, value: 2 },
  };
  if (route === 'search.list') {
    return {
      appliedSort: 'RELEVANCE' as const,
      ...searchOffer,
      ...(scenario.facets === true ? { facets: { groups: [], state: 'ready' as const } } : undefined),
      ...(scenario.metricFacets === undefined ? undefined : { metricFacets: scenario.metricFacets }),
      products,
      state: 'results' as const,
    };
  }
  return {
    categories: { state: 'disabled' as const },
    content: { state: 'disabled' as const },
    groupOrder: ['PRODUCTS' as const, 'CATEGORIES' as const, 'CONTENT' as const],
    products: { ...products, state: 'ready' as const },
    state: 'results' as const,
  };
};

const exchange = (route: 'search.list' | 'search.full', payload: SearchPayload, scenario: StockScenario = {}) =>
  Effect.gen(function* exchangeStock() {
    yield* TestClock.setTime(now);
    const audiences: string[] = [];
    const calls: SearchCall[] = [];
    const roster: Schema.Json = scenario.roster === undefined ? defaultRoster : scenario.roster;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      const body = Schema.decodeUnknownSync(Schema.JsonObject)(await request.json());
      calls.push({ body, pathname });
      if (pathname.startsWith('/commerce-search-api')) {
        return json(200, searchAnswerBody(route, scenario, roster));
      }
      if (pathname.endsWith('/storefront-purchasing-context')) {
        return json(200, issuedView);
      }
      if (pathname.endsWith('/issue-storefront-discovery-proof')) {
        return json(200, {
          discoveryProof: 'ccc:discovery:v1:0123456789abcdef.0123456789abcdef01234567',
          expiresAt: new Date(now + 30_000).toISOString(),
          outcome: 'ISSUED',
        });
      }
      if (pathname.startsWith('/availability-api')) {
        return scenario.availability === 'outage'
          ? json(503, { status: 503, title: 'Unavailable', type: 'about:blank' })
          : json(200, availability);
      }
      return json(404, {});
    };
    const channel = directChannel(audiences, scenario.customer === true ? { customer: true } : {});
    const run = Effect.gen(function* performSearch() {
      if (route === 'search.list') {
        return yield* answerSearchList(
          { payload: Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)(payload) },
          channel,
        );
      }
      return yield* answerSearchFull(
        { payload: Schema.decodeUnknownSync(StorefrontSearchRequestSchema)(payload) },
        channel,
      );
    });
    const outcome = yield* run.pipe(
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      Effect.provideService(AdmittedRouteDeadline, {
        deadlineMillis: 10_000,
        maxOwnerAttempts: scenario.attempts ?? channelRouteOwnerAttempts(route),
        routeKey: route,
      }),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ONTOS_STOREFRONT_ROUTE_LIMITS: JSON.stringify({
              [route]: {
                deadlineMillis: 10_000,
                maxBodyBytes: 1024,
                maxOwnerAttempts: channelRouteOwnerAttempts(route),
              },
            }),
          }),
        ),
      ),
      Effect.result,
    );
    return { audiences, calls, outcome };
  });

const q = { locale: 'cs-CZ', query: 'drill' } as const;
const stocked = { ...q, stock: { marketId } };

const searchCallOf = (calls: readonly SearchCall[]): Schema.JsonObject =>
  calls.find(({ pathname }) => pathname.startsWith('/commerce-search-api'))?.body ?? {};
const availabilityCallOf = (calls: readonly SearchCall[]): Schema.JsonObject =>
  calls.find(({ pathname }) => pathname.startsWith('/availability-api'))?.body ?? {};

const listingAnswerOf = (outcome: SearchOutcome): StorefrontProductSearchResults => {
  const answer = Result.match(outcome, {
    onFailure: (problem) => {
      throw new Error(`Expected an answer, refused with ${problem.code}`);
    },
    onSuccess: (value) => value,
  });
  if (answer.state !== 'results' || !('items' in answer)) {
    throw new Error(`Expected a Product listing answer, got ${JSON.stringify(answer)}`);
  }
  return Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)(answer);
};
const refusalOfResult = (outcome: SearchOutcome): string =>
  Result.match(outcome, {
    onFailure: (problem) => problem.code,
    onSuccess: () => {
      throw new Error('Expected a refusal');
    },
  });

const fullAnswerOf = (outcome: SearchOutcome): StorefrontSearchResults => {
  const answer = Result.match(outcome, {
    onFailure: (problem) => {
      throw new Error(`Expected an answer, refused with ${problem.code}`);
    },
    onSuccess: (value) => value,
  });
  if (answer.state !== 'results' || !('products' in answer)) {
    throw new Error(`Expected a Full Search answer, got ${JSON.stringify(answer)}`);
  }
  return Schema.decodeUnknownSync(StorefrontSearchResultsSchema)(answer);
};

const listedItems = (outcome: SearchOutcome): StorefrontProductSearchResults['items'] => listingAnswerOf(outcome).items;
const listingStockOf = (outcome: SearchOutcome): StorefrontProductSearchResults['stock'] =>
  listingAnswerOf(outcome).stock;

describe('Stock in the Product listing (#1687, #1696, #1767)', () => {
  it.effect('answers each listed Product stock with amounts from one Availability read per page', () =>
    Effect.gen(function* listingStock() {
      const { audiences, calls, outcome } = yield* exchange('search.list', stocked);
      const items = listedItems(outcome);
      expect(items[0]?.stock).toStrictEqual({
        state: 'IN_STOCK',
        variants: [{ available: { amount: '5', unitId }, state: 'IN_STOCK', variantId: a1 }],
      });
      expect(items[1]?.stock?.state).toBe('OUT_OF_STOCK');
      expect(audiences).toEqual(['commerce-search', 'commerce-customer-context', 'availability']);
      expect(availabilityCallOf(calls)).toStrictEqual({
        contextResolutionRef: 'context',
        items: [
          { selection: { productRef: a.productRef, variantRef: a.variantRef }, unitRef },
          { selection: { productRef: b.productRef, variantRef: b.variantRef }, unitRef },
        ],
      });
      const searchCall = searchCallOf(calls);
      expect(searchCall['stock']).toBe('current');
      expect(searchCall['filters']).toBeUndefined();
    }),
  );

  it.effect('states stock unavailable and no item stock when Availability is out', () =>
    Effect.gen(function* outage() {
      const { outcome } = yield* exchange('search.list', stocked, { availability: 'outage' });
      expect(listingStockOf(outcome)).toStrictEqual({ state: 'unavailable' });
      expect(listedItems(outcome).every((item) => item.stock === undefined)).toBe(true);
    }),
  );

  it.effect('refuses a too_many roster before asking Availability or Customer Context', () =>
    Effect.gen(function* tooMany() {
      const { audiences, outcome } = yield* exchange('search.list', stocked, { roster: { state: 'too_many' } });
      expect(refusalOfResult(outcome)).toBe('REQUEST_TOO_LARGE');
      expect(audiences).not.toContain('availability');
      expect(audiences).not.toContain('commerce-customer-context');
    }),
  );

  it.effect('answers an unavailable roster as stock unavailable without asking Availability', () =>
    Effect.gen(function* unavailableRoster() {
      const { audiences, outcome } = yield* exchange('search.list', stocked, { roster: { state: 'unavailable' } });
      expect(listingStockOf(outcome)).toStrictEqual({ state: 'unavailable' });
      expect(audiences).not.toContain('availability');
    }),
  );

  it.effect('answers a listing without stock as before and asks Search for no stock', () =>
    Effect.gen(function* noStock() {
      const { audiences, calls, outcome } = yield* exchange('search.list', q);
      expect(audiences).toEqual(['commerce-search']);
      expect(Object.hasOwn(searchCallOf(calls), 'stock')).toBe(false);
      expect(listedItems(outcome).every((item) => item.stock === undefined)).toBe(true);
    }),
  );

  it.effect(
    'answers a stocked listing on a route budgeted for a priced listing alone, as before stock beside prices',
    () =>
      Effect.gen(function* pricedListingBudget() {
        // A deployment not yet raised for the priced and stocked listing still answers every question it answered.
        const attempts = listingQuestionOwnerAttempts({ priced: true, stocked: false });
        expect(attempts).toBe(channelRouteOwnerAttempts('search.list') - 1);
        expect(listingQuestionOwnerAttempts({ priced: false, stocked: true })).toBe(attempts);
        const { audiences, outcome } = yield* exchange('search.list', stocked, { attempts });
        expect(listedItems(outcome)[0]?.stock?.state).toBe('IN_STOCK');
        expect(audiences).toEqual(['commerce-search', 'commerce-customer-context', 'availability']);
      }),
  );

  it.effect('refuses stock on a route allowed only three attempts before asking any owner', () =>
    Effect.gen(function* tooFewAttempts() {
      const { audiences, calls, outcome } = yield* exchange('search.list', stocked, { attempts: 3 });
      expect(refusalOfResult(outcome)).toBe('STOREFRONT_CONFIGURATION_UNAVAILABLE');
      expect(audiences).toEqual([]);
      expect(calls).toEqual([]);
    }),
  );

  it.effect('keeps only in-stock Products under a stock filter and counts them in total', () =>
    Effect.gen(function* inStockFilter() {
      const { calls, outcome } = yield* exchange('search.list', {
        ...stocked,
        filters: { stock: { inStock: true } },
      });
      const answer = listingAnswerOf(outcome);
      expect(answer.items.map(({ productId }) => productId)).toStrictEqual([productA]);
      expect(answer.total).toBe(1);
      expect(searchCallOf(calls)['filters'] ?? {}).toStrictEqual({});
    }),
  );

  it.effect('filters listed Products by an exact minimum amount in the Variant Unit', () =>
    Effect.gen(function* minimumFilter() {
      const above = yield* exchange('search.list', {
        ...stocked,
        filters: { stock: { minimum: '6' } },
      });
      const aboveAnswer = listingAnswerOf(above.outcome);
      expect(aboveAnswer.items).toEqual([]);
      expect(aboveAnswer.total).toBe(0);
      const exact = yield* exchange('search.list', {
        ...stocked,
        filters: { stock: { minimum: '5' } },
      });
      const exactAnswer = listingAnswerOf(exact.outcome);
      expect(exactAnswer.items.map(({ productId }) => productId)).toStrictEqual([productA]);
      expect(exactAnswer.total).toBe(1);
    }),
  );

  it.effect('refuses a stock filter with PRODUCT_DATA_UNAVAILABLE when Availability is out', () =>
    Effect.gen(function* filterOutage() {
      const { outcome } = yield* exchange(
        'search.list',
        { ...stocked, filters: { stock: { inStock: true } } },
        { availability: 'outage' },
      );
      expect(refusalOfResult(outcome)).toBe('PRODUCT_DATA_UNAVAILABLE');
    }),
  );

  it.effect('refuses a stock filter over an answer with a next page as too large and asks Availability', () =>
    Effect.gen(function* filteredNextPage() {
      const filtered = yield* exchange(
        'search.list',
        { ...stocked, filters: { stock: { inStock: true } } },
        { next: 'products-2' },
      );
      expect(refusalOfResult(filtered.outcome)).toBe('REQUEST_TOO_LARGE');
      expect(filtered.audiences).not.toContain('availability');
      const unfiltered = yield* exchange('search.list', stocked, { next: 'products-2' });
      const items = listedItems(unfiltered.outcome);
      expect(items.map(({ stock }) => stock?.state)).toStrictEqual(['IN_STOCK', 'OUT_OF_STOCK']);
    }),
  );

  it.effect(
    'adds the in_stock count to a complete faceted answer and, under a filter, counts each value by its own answer',
    () =>
      Effect.gen(function* inStockFacet() {
        const faceted = yield* exchange('search.list', { ...stocked, facets: true }, { facets: true });
        expect(listingAnswerOf(faceted.outcome).facets).toStrictEqual({
          items: [{ count: 1, key: { kind: 'stock' }, kind: 'in_stock' }],
          state: 'ready',
        });
        expect(searchCallOf(faceted.calls)).not.toHaveProperty('metricFacets');
        const filteredPayload = { ...stocked, facets: true, filters: { stock: { inStock: true } } } as const;
        // Without Search's hypotheses no count can be stated under the filter: never Search's unfiltered counts.
        const unnamed = yield* exchange('search.list', filteredPayload, { facets: true });
        expect(searchCallOf(unnamed.calls)).toMatchObject({ facets: 'include', metricFacets: 'evaluate' });
        expect(listingAnswerOf(unnamed.outcome).facets).toStrictEqual({ state: 'unavailable' });
        expect(listingAnswerOf(unnamed.outcome).total).toBe(1);
        // Brand 1 holds both Products; only A is in stock. Brand 2 holds only B, which is not. The Category group could
        // bring in Products outside the answer.
        const brand = (resourceId: string) => ({ brandRef: catalogRef('brand', resourceId), kind: 'brand' });
        const holds = (...products: readonly (typeof a)[]) =>
          products.map(({ productRef, unitRef: unit, variantRef }) => ({
            productRef,
            variants: [{ unitRef: unit, variantRef }],
          }));
        const otherBrand = '10000000-0000-4000-8000-00000000000e';
        const category = { categoryRef: catalogRef('product-category', otherBrand), kind: 'category' };
        const metricFacets = [
          {
            key: { kind: 'brand' },
            state: 'evaluated',
            values: [
              { products: holds(a, b), value: brand(brandId) },
              { products: holds(b), value: brand(otherBrand) },
            ],
          },
          { key: { kind: 'category' }, state: 'uncounted', values: [{ value: category }] },
        ];
        const counted = yield* exchange('search.list', filteredPayload, { facets: true, metricFacets });
        const answer = listingAnswerOf(counted.outcome);
        expect(answer.total).toBe(1);
        expect(answer.facets).toStrictEqual({
          items: [
            { key: { kind: 'brand' }, kind: 'values', values: [{ count: 1, value: { brandId, kind: 'brand' } }] },
            { count: 1, key: { kind: 'stock' }, kind: 'in_stock' },
          ],
          state: 'ready',
          uncounted: [{ key: { kind: 'category' }, values: [{ value: { categoryId: otherBrand, kind: 'category' } }] }],
        });
      }),
  );

  it.effect('answers a signed-in Retail shopper stock read in the display context of the Market', () =>
    Effect.gen(function* retailStock() {
      const { audiences, calls, outcome } = yield* exchange(
        'search.list',
        {
          ...stocked,
          retail: { marketId, retailProfileId: '80000000-0000-4000-8000-000000000001' },
        },
        { customer: true },
      );
      const items = listedItems(outcome);
      expect(items.map(({ productId }) => productId)).toStrictEqual([productA, productB]);
      expect(items[0]?.stock).toStrictEqual({
        state: 'IN_STOCK',
        variants: [{ available: { amount: '5', unitId }, state: 'IN_STOCK', variantId: a1 }],
      });
      expect(items[1]?.stock?.state).toBe('OUT_OF_STOCK');
      expect(audiences).toEqual([
        'customer:commerce-customer-context',
        'commerce-search',
        'commerce-customer-context',
        'availability',
      ]);
      const searchCall = searchCallOf(calls);
      expect(searchCall['retail']).toStrictEqual({
        discoveryProof: 'ccc:discovery:v1:0123456789abcdef.0123456789abcdef01234567',
        marketId,
      });
      expect(searchCall['stock']).toBe('current');
      const contextCall = calls.find(({ pathname }) => pathname.endsWith('/storefront-purchasing-context'));
      expect(contextCall?.body).toStrictEqual({ channel: 'B2C', marketId });
    }),
  );
});

describe('Stock in Full Search (#1687, #1696)', () => {
  it.effect('answers each Full Search Product stock with amounts from one Availability read', () =>
    Effect.gen(function* fullStock() {
      const { audiences, calls, outcome } = yield* exchange('search.full', stocked);
      const answer = fullAnswerOf(outcome);
      expect(answer.products.items[0]?.stock).toStrictEqual({
        state: 'IN_STOCK',
        variants: [{ available: { amount: '5', unitId }, state: 'IN_STOCK', variantId: a1 }],
      });
      expect(answer.products.items[1]?.stock?.state).toBe('OUT_OF_STOCK');
      expect(answer.categories).toStrictEqual({ state: 'disabled' });
      expect(answer.content).toStrictEqual({ state: 'disabled' });
      expect(answer.groupOrder).toStrictEqual(['PRODUCTS', 'CATEGORIES', 'CONTENT']);
      expect(audiences).toEqual(['commerce-search', 'commerce-customer-context', 'availability']);
      expect(calls.filter(({ pathname }) => pathname.startsWith('/availability-api'))).toHaveLength(1);
      expect(searchCallOf(calls)['stock']).toBe('current');
    }),
  );

  it.effect('keeps only in-stock Products under a stock filter and counts them in total', () =>
    Effect.gen(function* fullInStock() {
      const { calls, outcome } = yield* exchange('search.full', {
        ...stocked,
        filters: { stock: { inStock: true } },
      });
      const answer = fullAnswerOf(outcome);
      expect(answer.products.items.map(({ productId }) => productId)).toStrictEqual([productA]);
      expect(answer.products.items[0]?.stock?.state).toBe('IN_STOCK');
      expect(answer.products.total).toBe(1);
      expect(Object.keys(answer.products).toSorted()).toStrictEqual(['items', 'total']);
      expect(Object.hasOwn(searchCallOf(calls), 'filters')).toBe(false);
    }),
  );

  it.effect('refuses a stock filter over Products with a next page as too large', () =>
    Effect.gen(function* fullFilteredNextPage() {
      const { audiences, outcome } = yield* exchange(
        'search.full',
        { ...stocked, filters: { stock: { inStock: true } } },
        { next: 'products-2' },
      );
      expect(refusalOfResult(outcome)).toBe('REQUEST_TOO_LARGE');
      expect(audiences).not.toContain('availability');
    }),
  );

  it.effect('states stock unavailable and no item stock when Availability is out', () =>
    Effect.gen(function* fullOutage() {
      const { outcome } = yield* exchange('search.full', stocked, { availability: 'outage' });
      const answer = fullAnswerOf(outcome);
      expect(answer.stock).toStrictEqual({ state: 'unavailable' });
      expect(answer.products.items.every((item) => item.stock === undefined)).toBe(true);
    }),
  );

  it.effect('answers a Full Search without stock as before and asks Search for no stock', () =>
    Effect.gen(function* fullNoStock() {
      const { audiences, calls, outcome } = yield* exchange('search.full', q);
      const answer = fullAnswerOf(outcome);
      expect(audiences).toEqual(['commerce-search']);
      expect(Object.hasOwn(searchCallOf(calls), 'stock')).toBe(false);
      expect(answer.stock).toBeUndefined();
      expect(answer.products.items.every((item) => item.stock === undefined)).toBe(true);
    }),
  );

  it.effect('refuses stock on a Full Search allowed only four attempts before asking any owner', () =>
    Effect.gen(function* fullTooFewAttempts() {
      const { audiences, calls, outcome } = yield* exchange('search.full', stocked, { attempts: 4 });
      expect(refusalOfResult(outcome)).toBe('STOREFRONT_CONFIGURATION_UNAVAILABLE');
      expect(audiences).toEqual([]);
      expect(calls).toEqual([]);
    }),
  );

  it.effect('answers an unstocked Full Search on the old three-attempt budget', () =>
    Effect.gen(function* fullUnstockedBudget() {
      const { outcome } = yield* exchange('search.full', q, { attempts: 3 });
      const answer = fullAnswerOf(outcome);
      expect(answer.stock).toBeUndefined();
      expect(answer.products.items.every((item) => item.stock === undefined)).toBe(true);
    }),
  );
});
