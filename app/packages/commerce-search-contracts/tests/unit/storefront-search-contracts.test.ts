import { Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { executeStorefrontProductSearchWithAuthorization } from '../../src/api/storefront-product-search-client.ts';
import { executeStorefrontSearchSuggestionsWithAuthorization } from '../../src/api/storefront-search-suggestions-client.ts';
import { executeStorefrontSearchWithAuthorization } from '../../src/api/storefront-search-client.ts';
import { storefrontProductSearchOperation } from '../../src/apis/storefront-product-search.ts';
import { storefrontSearchSuggestionsOperation } from '../../src/apis/storefront-search-suggestions.ts';
import { storefrontSearchOperation } from '../../src/apis/storefront-search.ts';
import {
  STOREFRONT_SEARCH_PARSE_OPTIONS,
  StorefrontFullSearchRequestSchema,
  StorefrontFullSearchResponseSchema,
  StorefrontListingRequestSchema,
  StorefrontListingResponseSchema,
  StorefrontSuggestionsRequestSchema,
  StorefrontSuggestionsResponseSchema,
} from '../../src/domain/storefront-search.ts';

const languageTag = 'cs-CZ';
const query = 'vrták SDS-plus 8×160';
const request = { languageTag, query };
const catalogRef = <const ResourceType extends string>(resourceType: ResourceType) => ({
  moduleId: 'commerce.catalog',
  resourceId: 'ab222222-2222-4222-8222-222222222222',
  resourceType,
  tenantId: 'ab111111-1111-4111-8111-111111111111',
});
const hit = {
  identity: { kind: 'product', productRef: catalogRef('commerce.catalog.product') },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
  title: 'Vrták do betonu',
};

const strict = <Type, Encoded>(schema: Schema.Codec<Type, Encoded>) =>
  Schema.decodeUnknownOption(schema, STOREFRONT_SEARCH_PARSE_OPTIONS);

it('names each published read by its owner entrypoint and its fixed POST path', () => {
  expect(
    [storefrontProductSearchOperation, storefrontSearchOperation, storefrontSearchSuggestionsOperation].map(
      ({ kind, provider, route }) => ({
        entrypointKey: provider.entrypointKey,
        kind,
        moduleId: provider.moduleId,
        route,
      }),
    ),
  ).toEqual(
    ['storefront-product-search', 'storefront-search', 'storefront-search-suggestions'].map((read) => ({
      entrypointKey: `commerce.search.api.${read}`,
      kind: 'read',
      moduleId: 'commerce.search',
      route: { _tag: 'Module', path: `/reads/${read}` },
    })),
  );
});

it('refuses undeclared members, unrepresentable text and uninstalled sorts in every request', () => {
  const full = strict(StorefrontFullSearchRequestSchema);
  const listing = strict(StorefrontListingRequestSchema);
  const suggestions = strict(StorefrontSuggestionsRequestSchema);
  for (const decode of [full, listing, suggestions]) {
    expect(Option.isSome<unknown>(decode(request))).toBe(true);
    // Scope comes from the authenticated storefront, never from the body.
    for (const member of ['tenantId', 'storefrontAppId', 'sellingLegalEntityId', 'channel']) {
      expect(Option.isNone<unknown>(decode({ ...request, [member]: 'other' })), member).toBe(true);
    }
    for (const text of ['vr\u0000ták', 'vr\uD800ták', 'a'.repeat(201)]) {
      expect(Option.isNone<unknown>(decode({ ...request, query: text })), text).toBe(true);
    }
    // A valid surrogate pair is ordinary text and stays exactly as sent.
    expect(Option.getOrUndefined<unknown>(decode({ ...request, query: 'vrták 🛠️' }))).toMatchObject({
      query: 'vrták 🛠️',
    });
  }
  for (const decode of [full, listing]) {
    expect(Option.isSome<unknown>(decode({ ...request, pageSize: 24 }))).toBe(true);
    expect(Option.isNone<unknown>(decode({ ...request, pageSize: 25 }))).toBe(true);
    expect(Option.isNone<unknown>(decode({ ...request, cursor: '' }))).toBe(true);
  }
  expect(Option.isNone(listing({ ...request, sort: 'PRICE_ASC' }))).toBe(true);
  expect(Option.isSome(listing({ ...request, sort: 'TITLE_DESC' }))).toBe(true);
  expect(Option.isNone(suggestions({ ...request, query: '' }))).toBe(true);
  expect(Option.isNone(suggestions({ ...request, pageSize: 5 }))).toBe(true);
});

it('treats a listing without a query as a browse of at least one filter', () => {
  const listing = strict(StorefrontListingRequestSchema);
  expect(Option.isNone(listing({ languageTag }))).toBe(true);
  expect(Option.isNone(listing({ filters: { brands: [], categories: [] }, languageTag }))).toBe(true);
  expect(Option.isSome(listing({ languageTag, query: '' }))).toBe(true);
  const category = catalogRef('commerce.catalog.product-category');
  expect(Option.isSome(listing({ filters: { categories: [category] }, languageTag }))).toBe(true);
  expect(
    Option.isNone(
      listing({ filters: { categories: [{ ...category, tenantId: category.tenantId.toUpperCase() }] }, languageTag }),
    ),
  ).toBe(true);
});

it('answers only the declared result states', () => {
  const full = strict(StorefrontFullSearchResponseSchema);
  const listing = strict(StorefrontListingResponseSchema);
  const suggestions = strict(StorefrontSuggestionsResponseSchema);
  const products = { hits: [hit], state: 'ready' };
  const result = {
    categories: { state: 'disabled' },
    content: { hits: [], state: 'ready' },
    products,
    state: 'results',
  };
  expect(Option.isSome(full(result))).toBe(true);
  // A group is off only by an explicit setting; an unavailable or forced-off group is not a public state.
  expect(Option.isNone(full({ ...result, categories: { state: 'unavailable' } }))).toBe(true);
  expect(Option.isNone(full({ ...result, content: { state: 'forced_off' } }))).toBe(true);
  for (const decode of [full, listing]) {
    expect(Option.isSome<unknown>(decode({ state: 'restart_required' }))).toBe(true);
    expect(Option.isSome<unknown>(decode({ state: 'empty_query' }))).toBe(true);
  }
  expect(Option.isSome(listing({ appliedSort: 'RELEVANCE', products: { hits: [hit] }, state: 'results' }))).toBe(true);
  expect(Option.isNone(listing({ appliedSort: 'NEWEST', products: { hits: [hit] }, state: 'results' }))).toBe(true);
  const group = { group: 'PRODUCTS', hits: [hit] };
  expect(Option.isSome(suggestions({ groups: [{ group: 'CONTENT', hits: [] }, group], state: 'suggestions' }))).toBe(
    true,
  );
  expect(Option.isNone(suggestions({ groups: [group, group], state: 'suggestions' }))).toBe(true);
  expect(Option.isSome(suggestions({ state: 'disabled' }))).toBe(true);
});

interface SentRequest {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly url: string;
}

/** `answer` is the raw JSON the owner sends back, which the generated client decodes. */
const sentBy = <Value, Failure>(call: Effect.Effect<Value, Failure>, answer: Schema.Json) =>
  Effect.gen(function* send() {
    const sent: SentRequest[] = [];
    const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const outgoing = new Request(input, init);
      return outgoing.text().then((body) => {
        sent.push({
          body,
          headers: Object.fromEntries(outgoing.headers.entries()),
          method: outgoing.method,
          url: outgoing.url,
        });
        return Response.json(answer);
      });
    };
    const exit = yield* Effect.exit(Effect.provideService(call, FetchHttpClient.Fetch, fetch));
    return { exit, sent };
  });

const options = [
  'Bearer storefront-delegation',
  'support-42',
  { baseUrl: 'https://search.example/commerce-search-api' },
] as const;

it.effect('sends the query only as the JSON body of one POST, never in the URL or a header', () =>
  Effect.gen(function* queryInBody() {
    const listingAnswer = { appliedSort: 'RELEVANCE', products: { hits: [hit] }, state: 'results' };
    const calls = [
      [
        executeStorefrontProductSearchWithAuthorization(request, ...options),
        listingAnswer,
        'storefront-product-search',
      ],
      [executeStorefrontSearchWithAuthorization(request, ...options), { state: 'empty_query' }, 'storefront-search'],
      [
        executeStorefrontSearchSuggestionsWithAuthorization(request, ...options),
        { state: 'disabled' },
        'storefront-search-suggestions',
      ],
    ] as const;
    for (const [call, answer, read] of calls) {
      const { exit, sent } = yield* sentBy<unknown, unknown>(call, answer);
      expect(Exit.isSuccess(exit), read).toBe(true);
      expect(sent).toHaveLength(1);
      const [outgoing] = sent;
      expect(outgoing?.method).toBe('POST');
      expect(outgoing?.url).toBe(`https://search.example/commerce-search-api/reads/${read}`);
      expect(outgoing?.headers['content-type']).toContain('application/json');
      expect(outgoing?.headers['x-correlation-id']).toBe('support-42');
      const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(outgoing?.body ?? '');
      expect(decoded).toEqual(request);
      const outside = [outgoing?.url ?? '', ...Object.values(outgoing?.headers ?? {})].join('\n');
      expect(outside).not.toContain('vrt');
      expect(outside).not.toContain(encodeURIComponent('vrták'));
    }
  }),
);

it.effect('refuses an owner answer outside the published states', () =>
  Effect.gen(function* undeclaredAnswer() {
    const { exit } = yield* sentBy<unknown, unknown>(executeStorefrontSearchWithAuthorization(request, ...options), {
      state: 'unavailable',
    });
    expect(Exit.isFailure(exit)).toBe(true);
  }),
);
