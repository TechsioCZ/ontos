import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { DateTime, Effect, Exit, Option, Schema } from 'effect';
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
const retail = {
  discoveryProof: `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(32)}`,
  marketId: 'ab333333-3333-4333-8333-333333333333',
};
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
  expect(Option.isNone(listing({ ...request, sort: 'RATING' }))).toBe(true);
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

it('refuses a definition ranged twice, including in a converted Unit and across Tenants', () => {
  const listing = strict(StorefrontListingRequestSchema);
  const definitionRef = catalogRef('commerce.catalog.attribute-definition');
  const unitRef = catalogRef('commerce.catalog.unit');
  const otherUnitRef = { ...unitRef, resourceId: 'ab444444-4444-4444-8444-444444444444' };
  const range = (unit: typeof unitRef, max: string) => ({ definitionRef, range: { max, min: '1', unitRef: unit } });
  const single = listing({ filters: { attributes: [range(unitRef, '10')] }, languageTag });
  expect(Option.isSome(single)).toBe(true);
  expect(
    Option.isNone(
      listing({ filters: { attributes: [range(unitRef, '10'), range(otherUnitRef, '100')] }, languageTag }),
    ),
  ).toBe(true);
  const foreignDefinition = { ...definitionRef, tenantId: 'ab555555-5555-4555-8555-555555555555' };
  expect(
    Option.isNone(
      listing({
        filters: {
          attributes: [
            range(unitRef, '10'),
            { definitionRef: foreignDefinition, range: { max: '100', min: '10', unitRef } },
          ],
        },
        languageTag,
      }),
    ),
  ).toBe(true);
  // Two definitions each ranged once, or one definition ranged and another filtered by value, stay valid.
  const otherDefinition = { ...definitionRef, resourceId: 'ab666666-6666-4666-8666-666666666666' };
  expect(
    Option.isSome(
      listing({
        filters: {
          attributes: [range(unitRef, '10'), { ...range(otherUnitRef, '100'), definitionRef: otherDefinition }],
        },
        languageTag,
      }),
    ),
  ).toBe(true);
});

it('keeps Retail selection on the internal listing hop, never in the public query intent', () => {
  const signedIn = { ...request, retail };
  const browse = { filters: { categories: [catalogRef('commerce.catalog.product-category')] }, languageTag, retail };
  const schema = storefrontProductSearchOperation.request;
  for (const input of [request, signedIn, browse]) {
    expect(Schema.decodeUnknownOption(schema)(input)).toEqual(Option.some(input));
    expect(Schema.encodeUnknownOption(schema)(input)).toEqual(Option.some(input));
    expect(Schema.decodeUnknownOption(Schema.toType(schema))(input)).toEqual(Option.some(input));
  }
  for (const decode of [
    strict(StorefrontListingRequestSchema),
    strict(StorefrontFullSearchRequestSchema),
    strict(StorefrontSuggestionsRequestSchema),
  ]) {
    expect(Option.isNone<unknown>(decode(signedIn))).toBe(true);
  }
});

it('rejects partial, misplaced or extended Retail authority under every default SDK codec', () => {
  const schema = storefrontProductSearchOperation.request;
  const { discoveryProof, marketId } = retail;
  for (const input of [
    { ...request, discoveryProof },
    { ...request, marketId },
    { ...request, retail, tenantId: marketId },
    ...[
      undefined,
      null,
      {},
      { discoveryProof },
      { marketId },
      { ...retail, discoveryProof: 'not-a-proof' },
      { ...retail, marketId: '' },
      { ...retail, principalId: marketId },
      { ...retail, visibility: 'PRIVATE' },
    ].map((selection) => ({ ...request, retail: selection })),
    { ...request, filters: { retail } },
    { ...request, filters: { brands: [{ ...catalogRef('commerce.catalog.brand'), discoveryProof }] } },
    { languageTag, retail },
    { filters: { brands: [] }, languageTag, retail },
  ]) {
    expect(Schema.decodeUnknownOption(schema)(input)).toEqual(Option.none());
    expect(Schema.encodeUnknownOption(schema)(input)).toEqual(Option.none());
    expect(Schema.decodeUnknownOption(Schema.toType(schema))(input)).toEqual(Option.none());
  }
});

it('carries a business buyer on the internal hop of all three reads, never beside a Retail shopper', () => {
  const b2b = { ...retail, counterpartyId: 'ab444444-4444-4444-8444-444444444444' };
  for (const schema of [
    storefrontProductSearchOperation.request,
    storefrontSearchOperation.request,
    storefrontSearchSuggestionsOperation.request,
  ]) {
    expect(Schema.decodeUnknownOption(schema)({ ...request, b2b })).toEqual(Option.some({ ...request, b2b }));
    for (const selection of [{}, { ...b2b, counterpartyId: '' }, { ...b2b, discoveryProof: 'not-a-proof' }]) {
      expect(Schema.decodeUnknownOption(schema)({ ...request, b2b: selection })).toEqual(Option.none());
    }
  }
  // One audience per listing: a buyer acting for a company is never also a Retail shopper.
  const both = { ...request, b2b, retail };
  expect(Schema.decodeUnknownOption(storefrontProductSearchOperation.request)(both)).toEqual(Option.none());
  expect(Schema.encodeUnknownOption(storefrontProductSearchOperation.request)(both)).toEqual(Option.none());
  for (const decode of [
    strict(StorefrontListingRequestSchema),
    strict(StorefrontFullSearchRequestSchema),
    strict(StorefrontSuggestionsRequestSchema),
  ]) {
    expect(Option.isNone<unknown>(decode({ ...request, b2b }))).toBe(true);
  }
});

it('answers only the declared result states', () => {
  const full = strict(StorefrontFullSearchResponseSchema);
  const listing = strict(StorefrontListingResponseSchema);
  const suggestions = strict(StorefrontSuggestionsResponseSchema);
  const products = { hits: [hit], state: 'ready' };
  const result = {
    categories: { state: 'disabled' },
    content: { hits: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products,
    state: 'results',
  };
  expect(Option.isSome(full(result))).toBe(true);
  // Every group exactly once, in the configured order; a disabled group keeps its place.
  expect(Option.isSome(full({ ...result, groupOrder: ['CATEGORIES', 'CONTENT', 'PRODUCTS'] }))).toBe(true);
  for (const groupOrder of [undefined, ['PRODUCTS', 'CONTENT'], ['PRODUCTS', 'CONTENT', 'CONTENT'], ['STAFF']]) {
    expect(Option.isNone(full({ ...result, groupOrder }))).toBe(true);
  }
  // A group is off only by an explicit setting; an unavailable or forced-off group is not a public state.
  expect(Option.isNone(full({ ...result, categories: { state: 'unavailable' } }))).toBe(true);
  expect(Option.isNone(full({ ...result, content: { state: 'forced_off' } }))).toBe(true);
  for (const decode of [full, listing]) {
    expect(Option.isSome<unknown>(decode({ state: 'restart_required' }))).toBe(true);
    expect(Option.isSome<unknown>(decode({ state: 'empty_query' }))).toBe(true);
  }
  const offer = { metricScope: 'MATCHING_SELECTIONS', sorts: ['RELEVANCE'] };
  expect(
    Option.isSome(listing({ appliedSort: 'RELEVANCE', ...offer, products: { hits: [hit] }, state: 'results' })),
  ).toBe(true);
  expect(Option.isNone(listing({ appliedSort: 'NEWEST', ...offer, products: { hits: [hit] }, state: 'results' }))).toBe(
    true,
  );
  // An answer names its price policy and offers each order once.
  expect(Option.isNone(listing({ appliedSort: 'RELEVANCE', products: { hits: [hit] }, state: 'results' }))).toBe(true);
  expect(
    Option.isNone(
      listing({
        appliedSort: 'RELEVANCE',
        ...offer,
        products: { hits: [hit] },
        sorts: ['RELEVANCE', 'RELEVANCE'],
        state: 'results',
      }),
    ),
  ).toBe(true);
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
    const listingAnswer = {
      appliedSort: 'RELEVANCE',
      metricScope: 'MATCHING_SELECTIONS',
      products: { hits: [hit] },
      sorts: ['RELEVANCE'],
      state: 'results',
    };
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

it.effect('relays the selected market and opaque proof only in the listing POST body', () =>
  Effect.gen(function* relayProof() {
    const signedIn = { ...request, retail };
    const { exit, sent } = yield* sentBy(executeStorefrontProductSearchWithAuthorization(signedIn, ...options), {
      state: 'empty_query',
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(sent).toHaveLength(1);
    const [post] = sent;
    expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(post?.body ?? '')).toEqual(signedIn);
    expect([post?.url, ...Object.values(post?.headers ?? {})].join('\n')).not.toContain(retail.discoveryProof);
  }),
);

it('only requests one-unit pricing inside an internal first-page Retail selection', () => {
  const priced = { ...request, retail: { ...retail, pricing: 'one_unit' } };
  const schema = storefrontProductSearchOperation.request;
  expect(Schema.decodeUnknownOption(schema)(priced)).toEqual(Option.some(priced));
  expect(Option.isNone(strict(StorefrontListingRequestSchema)(priced))).toBe(true);
  for (const input of [
    { ...priced, cursor: 'next' },
    { ...request, pricing: 'one_unit' },
    { ...request, retail: { ...retail, pricing: 'two_units' } },
  ]) {
    expect(Option.isNone(Schema.decodeUnknownOption(schema)(input))).toBe(true);
    expect(Option.isNone(Schema.encodeUnknownOption(schema)(input))).toBe(true);
  }
});

it('lets only a priced Retail listing ask for a price range or price order, never a Guest one', () => {
  const listing = strict(StorefrontListingRequestSchema);
  const schema = storefrontProductSearchOperation.request;
  const priced = { ...request, retail: { ...retail, pricing: 'one_unit' } };
  for (const ask of [
    { sort: 'PRICE_ASC' },
    { sort: 'PRICE_DESC' },
    { filters: { price: { max: '500', min: '150' } } },
  ]) {
    expect(Option.isSome(listing({ ...request, ...ask })), JSON.stringify(ask)).toBe(true);
    expect(Option.isSome(Schema.decodeUnknownOption(schema)({ ...priced, ...ask }))).toBe(true);
    for (const unpriced of [
      { ...request, ...ask },
      { ...request, ...ask, retail },
    ]) {
      expect(Option.isNone(Schema.decodeUnknownOption(schema)(unpriced)), JSON.stringify(unpriced)).toBe(true);
    }
  }
  expect(Option.isSome(listing({ ...request, filters: { price: { min: '0' } } }))).toBe(true);
  for (const price of [{}, { min: '-1' }, { max: '-0.5' }, { max: '100', min: '100.01' }, { min: '1e3' }]) {
    expect(Option.isNone(listing({ ...request, filters: { price } })), JSON.stringify(price)).toBe(true);
  }
  // A price range narrows a query or another filter; alone it is no browse.
  expect(Option.isNone(listing({ filters: { price: { max: '10' } }, languageTag }))).toBe(true);
});

const pairedCatalog = <Pricing extends ReturnType<typeof makeCatalogSearchPricingWire>['response']>(
  pricing: Pricing,
) => ({
  kind: 'verified',
  pricing,
  selections: { basis: pricing.basis, kind: 'verified', products: pricing.products },
});

const pricedPage = () => {
  const evaluatedAt = '2026-12-10T09:00:00.000Z';
  const validUntil = '2026-12-10T09:01:00.000Z';
  const { tenantId } = hit.identity.productRef;
  const assessedAt = '2026-12-10T09:00:01.000Z';
  const fixture = (amount: '1' | '2') =>
    makeCatalogSearchPricingWire({
      amount,
      assessedAt: DateTime.makeUnsafe(assessedAt),
      tenantId,
      validUntil: DateTime.makeUnsafe(validUntil),
    });
  const { id, productRef, response } = fixture('1');
  const context = {
    channel: 'B2C',
    evaluatedAt,
    evidenceRef: `v1:${'a'.repeat(64)}`,
    languageTag,
    marketId: retail.marketId,
    nextApplicabilityBoundary: validUntil,
    principalId: id(10),
    retailProfileId: id(11),
    sellingLegalEntityId: id(12),
    storefrontAppId: 'shop',
    storefrontApplicationId: id(13),
    subject: { bindingId: id(14), kind: 'RETAIL', profileId: id(11) },
    tenantId,
    visibility: 'PUBLIC',
  };
  // Every Product's relevant selections: here the whole roster, as under PRODUCT_LEVEL.
  const priceCohorts = response.products.map(({ productRef: ref, selections }) => ({
    productRef: ref,
    selections: selections.map(({ selection }) => selection),
  }));
  const retailPricing = {
    catalog: pairedCatalog(response),
    context,
    priceCohorts,
    publication: 'b'.repeat(64),
    validUntil,
  };
  const hits = [{ ...hit, identity: { ...hit.identity, productRef } }];
  const products = { hits, total: { kind: 'exact', value: 1 } };
  const result = {
    appliedSort: 'RELEVANCE',
    metricScope: 'MATCHING_SELECTIONS',
    products,
    retailPricing,
    sorts: ['RELEVANCE'],
    state: 'results',
  };
  return {
    assessedAt,
    catalog: pairedCatalog,
    context,
    fixture,
    id,
    products,
    response,
    result,
    retailPricing,
    validUntil,
  };
};

it.effect('rejects a discovery proof injected into a generated listing client answer', () =>
  Effect.gen(function* rejectProof() {
    const { result, retailPricing } = pricedPage();
    const call = executeStorefrontProductSearchWithAuthorization(
      { ...request, retail: { ...retail, pricing: 'one_unit' } },
      ...options,
    );
    expect(Exit.isSuccess((yield* sentBy(call, result)).exit)).toBe(true);
    const { exit, sent } = yield* sentBy(call, {
      ...result,
      retailPricing: { ...retailPricing, discoveryProof: retail.discoveryProof },
    });
    expect(sent).toHaveLength(1);
    expect(Exit.isFailure(exit)).toBe(true);
  }),
);

it('states a declined Retail pricing only on a complete, nonempty page without prices', () => {
  const decode = strict(storefrontProductSearchOperation.response);
  const { products, result } = pricedPage();
  const { retailPricing: _priced, ...unpriced } = result;
  const declined = { ...unpriced, retailPricingDeclined: 'TOO_MANY_SELECTIONS' };
  expect(Option.getOrThrow(decode(declined))).toMatchObject({ retailPricingDeclined: 'TOO_MANY_SELECTIONS' });
  for (const invalid of [
    { ...result, retailPricingDeclined: 'TOO_MANY_SELECTIONS' },
    { ...declined, retailPricingDeclined: 'UNAVAILABLE' },
    { ...declined, products: { ...products, next: 'more' } },
    { ...declined, products: { ...products, total: { kind: 'exact', value: 2 } } },
    { ...declined, products: { hits: [], total: { kind: 'exact', value: 0 } } },
  ]) {
    expect(Option.isNone(decode(invalid))).toBe(true);
  }
});

it('names facet hypotheses of a complete counted page only, and only its own Products and selections (#1599 B5)', () => {
  const decode = strict(storefrontProductSearchOperation.response);
  const { id, result, retailPricing } = pricedPage();
  const [cohort] = retailPricing.priceCohorts;
  const productRef = cohort?.productRef;
  const [own] = cohort?.selections ?? [];
  const counted = { ...result, facets: { groups: [], state: 'ready' } };
  const value = {
    brandRef: { ...productRef, resourceId: id(30), resourceType: 'commerce.catalog.brand' },
    kind: 'brand',
  };
  const hypothesis = (products: readonly unknown[]) => [
    { key: { kind: 'brand' }, state: 'evaluated', values: [{ products, value }] },
  ];
  expect(Option.isSome(decode({ ...counted, metricFacets: hypothesis([{ productRef, selections: [own] }]) }))).toBe(
    true,
  );
  const stranger = { ...productRef, resourceId: id(31) };
  for (const invalid of [
    // A Product the answer does not hold, which this customer may not see.
    { ...counted, metricFacets: hypothesis([{ productRef: stranger, selections: [] }]) },
    // A selection outside the Product's own priced roster.
    { ...counted, metricFacets: hypothesis([{ productRef, selections: [{ ...own, productRef: stranger }] }]) },
    // A priced answer names each Product's selections.
    { ...counted, metricFacets: hypothesis([{ productRef }]) },
    // Only beside counted facets.
    { ...result, metricFacets: hypothesis([{ productRef, selections: [own] }]) },
  ]) {
    expect(Option.isNone(decode(invalid))).toBe(true);
  }
});

it('binds internal Retail pricing to the entire returned page, context and one-unit amount', () => {
  const { assessedAt, catalog, context, fixture, id, products, response, result, retailPricing, validUntil } =
    pricedPage();
  const { hits } = products;
  const bounded = (nextBoundary: string) => catalog({ ...response, basis: { ...response.basis, nextBoundary } });
  const decode = strict(storefrontProductSearchOperation.response);
  expect(
    Option.isSome(
      decode({ ...result, retailPricing: { ...retailPricing, catalog: bounded('2026-12-10T09:01:00.000000Z') } }),
    ),
  ).toBe(true);
  expect(Option.isSome(decode(result))).toBe(true);
  expect(Option.isNone(strict(StorefrontListingResponseSchema)(result))).toBe(true);
  for (const page of [
    { hits },
    { ...products, next: 'more' },
    { ...products, hits: [hit] },
    { ...products, hits: [...hits, ...hits], total: { kind: 'exact', value: 2 } },
    { ...products, total: { kind: 'exact', value: 2 } },
  ]) {
    expect(Option.isNone(decode({ ...result, products: page }))).toBe(true);
  }
  for (const change of [
    { catalog: catalog(fixture('2').response) },
    { catalog: { kind: 'unavailable' } },
    { context: { ...context, tenantId: id(15) } },
    { context: { ...context, languageTag: 'en-US' } },
    { publication: 'A'.repeat(64) },
    { context: { ...context, evaluatedAt: validUntil, nextApplicabilityBoundary: '2026-12-10T09:02:00.000Z' } },
    { validUntil: assessedAt },
    { catalog: bounded('2026-12-10T09:00:59.999999Z') },
    { context: { ...context, nextApplicabilityBoundary: '2026-12-10T09:00:59.999Z' } },
    {
      context: { ...context, nextApplicabilityBoundary: '2026-12-10T09:02:00.000Z' },
      validUntil: '2026-12-10T09:01:00.001Z',
    },
    { discoveryProof: retail.discoveryProof },
  ]) {
    expect(Option.isNone(decode({ ...result, retailPricing: { ...retailPricing, ...change } }))).toBe(true);
  }
});

it('names only roster selections of each roster Product as its price cohort, in roster order', () => {
  const { response, result, retailPricing } = pricedPage();
  const decode = strict(storefrontProductSearchOperation.response);
  const [group] = response.products;
  const [bare, packaged] = group?.selections.map(({ selection }) => selection) ?? [];
  if (group === undefined || bare === undefined || packaged === undefined) {
    throw new Error('Expected the fixture roster of one Variant and one package');
  }
  const { productRef } = group;
  interface Cohort {
    readonly productRef: typeof productRef;
    readonly selections: readonly (typeof bare)[];
  }
  const withCohorts = (priceCohorts: readonly Cohort[]) =>
    decode({ ...result, retailPricing: { ...retailPricing, priceCohorts } });
  for (const selections of [[], [bare], [bare, packaged]]) {
    expect(Option.isSome(withCohorts([{ productRef, selections }]))).toBe(true);
  }
  const other = response.basis.incarnation;
  const otherVariant = { ...bare, variantRef: { ...bare.variantRef, resourceId: other } };
  for (const cohorts of [
    [],
    [{ productRef, selections: [bare, bare] }],
    [{ productRef, selections: [otherVariant] }],
    [{ productRef: { ...productRef, resourceId: other }, selections: [bare] }],
    [
      { productRef, selections: [bare] },
      { productRef, selections: [packaged] },
    ],
  ]) {
    expect(Option.isNone(withCohorts(cohorts)), JSON.stringify(cohorts)).toBe(true);
  }
  // Every priced page names them, whatever it asked: they are what each Product shows, not only what orders it.
  const { priceCohorts: _named, ...unnamed } = retailPricing;
  expect(Option.isNone(decode({ ...result, retailPricing: unnamed }))).toBe(true);
});

it('offers the Price facet only with the price cohorts it is bounded by and the facets it is stated in', () => {
  const { response, result, retailPricing } = pricedPage();
  const decode = strict(storefrontProductSearchOperation.response);
  const [group] = response.products;
  if (group === undefined) {
    throw new Error('Expected the fixture roster of one Product');
  }
  const priceCohorts = [{ productRef: group.productRef, selections: [] }];
  const facets = { groups: [], state: 'ready' };
  interface Offer {
    readonly priceCohorts?: typeof priceCohorts;
    readonly priceFacet?: boolean;
  }
  // The fixture page names its own cohorts; each case below states them or leaves them out.
  const { priceCohorts: _named, ...unnamed } = retailPricing;
  const offered = (pricing: Offer, counted = true) =>
    decode({ ...result, ...(counted ? { facets } : undefined), retailPricing: { ...unnamed, ...pricing } });
  expect(Option.isSome(offered({ priceCohorts, priceFacet: true }))).toBe(true);
  expect(Option.isSome(offered({ priceCohorts }))).toBe(true);
  for (const refused of [
    offered({ priceFacet: true }),
    offered({ priceCohorts, priceFacet: true }, false),
    offered({ priceCohorts, priceFacet: false }),
  ]) {
    expect(Option.isNone(refused)).toBe(true);
  }
});
