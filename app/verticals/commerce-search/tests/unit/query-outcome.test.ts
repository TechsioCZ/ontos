import { ReadPermissionDenied } from '@app/core-runtime';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { DiscoveryProductHitSchema } from '@app/commerce-search-contracts/domain/discovery-result';
import {
  StorefrontFullSearchResponseSchema,
  StorefrontListingResponseSchema,
  StorefrontSuggestionsResponseSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { QueryUnavailable, RestartRequired, mapDiscoveryOutcome } from '../../src/query/outcome.ts';
import {
  DiscoveryIntentSchema,
  QUERY_PARSE_OPTIONS,
  QueryInvalid,
  decodeFullSearch,
  decodeListing,
  decodeSuggestions,
} from '../../src/query/request.ts';
import type { DiscoveryIntent } from '../../src/query/request.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const catalogRef = <const ResourceType extends string>(resourceType: ResourceType) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: 'ab222222-2222-4222-8222-222222222222',
  resourceType,
  tenantId,
});
const category = catalogRef('commerce.catalog.product-category');
const definition = catalogRef('commerce.catalog.attribute-definition');
const unit = catalogRef('commerce.catalog.unit');
const hitFixture = {
  identity: { kind: 'product', productRef: catalogRef('commerce.catalog.product') },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
  title: 'Vrták do betonu',
};
const request = { languageTag: 'cs-CZ', query: 'vrták' };
const disabled = { setting: 'TENANT', state: 'disabled' };
const groupOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'];
const fullZero = {
  categories: { hits: [], state: 'ready' },
  content: { hits: [], state: 'ready' },
  groupOrder,
  kind: 'full_search',
  products: { hits: [] },
};

const expectInvalid = Effect.fn(function* expectInvalid<Input>(input: Input) {
  const error = yield* decodeListing(input).pipe(Effect.flip);
  expect(Schema.is(QueryInvalid)(error)).toBe(true);
  const encoded = yield* Schema.encodeEffect(QueryInvalid)(error);
  expect(Object.keys(encoded).toSorted()).toEqual(['_tag', 'code']);
  expect(encoded.code).toBe('commerce_search_invalid');
});

describe('operation-specific strict intent decoding', () => {
  it.effect('blank text is empty_query on each operation, never implicit catalog browse', () =>
    Effect.gen(function* scenario() {
      const blank = { ...request, query: ' \t\n ' };
      const intents = yield* Effect.all([decodeFullSearch(blank), decodeListing(blank), decodeSuggestions(blank)], {
        concurrency: 'unbounded',
      });
      expect(intents.map(({ purpose }) => purpose)).toEqual(['empty_query', 'empty_query', 'empty_query']);
      // The published listing contract refuses a listing with neither a query nor a filter.
      yield* expectInvalid({ languageTag: request.languageTag });
      expect((yield* decodeListing({ ...blank, filters: { attributes: [], categories: [] } })).purpose).toBe(
        'empty_query',
      );
    }),
  );

  it.effect('filter-only browse has its own intent, exact filters, sort and continuation', () =>
    Effect.gen(function* scenario() {
      const input = {
        cursor: 'v1.active-key.bm9uY2U.Y2lwaGVydGV4dA',
        facets: 'include',
        filters: { categories: [category] },
        languageTag: request.languageTag,
        pageSize: 24,
        sort: 'TITLE_ASC',
      };
      const intent = yield* decodeListing(input);
      expect(intent).toEqual({ ...input, kind: 'listing', purpose: 'browse' });
      expect(yield* Schema.decodeUnknownEffect(DiscoveryIntentSchema, QUERY_PARSE_OPTIONS)(intent)).toEqual(intent);
      expect((yield* decodeListing({ ...input, query: '  ' })).purpose).toBe('browse');
      const attribute = { definitionRef: definition, values: [{ kind: 'special', state: 'NONE' }] };
      expect((yield* decodeListing({ ...request, filters: { attributes: [attribute] }, query: '' })).purpose).toBe(
        'browse',
      );
    }),
  );

  it.effect('the intent union rejects contradictory purposes and round-trips decoder outputs', () =>
    Effect.gen(function* scenario() {
      const decodeIntent = Schema.decodeUnknownEffect(DiscoveryIntentSchema, QUERY_PARSE_OPTIONS);
      const blank = { ...request, query: ' ' };
      const listing = { kind: 'listing', languageTag: request.languageTag };
      const filters = { categories: [category] };
      const contradictory = [
        { ...listing, purpose: 'browse' },
        { ...listing, filters: { attributes: [], brands: [], categories: [] }, purpose: 'browse' },
        { ...blank, kind: 'full_search', purpose: 'text' },
        { ...request, kind: 'suggestions', purpose: 'empty_query' },
        { ...listing, filters, purpose: 'empty_query' },
      ];
      yield* Effect.forEach(contradictory, (input) => decodeIntent(input).pipe(Effect.flip), {
        concurrency: 'unbounded',
      });
      const valid = yield* Effect.all([
        decodeFullSearch(request),
        decodeListing({ ...blank, filters }),
        decodeSuggestions(blank),
      ]);
      expect(valid.map(({ purpose }) => purpose)).toEqual(['text', 'browse', 'empty_query']);
      expect(yield* Effect.forEach(valid, (intent) => decodeIntent(intent), { concurrency: 'unbounded' })).toEqual(
        valid,
      );
    }),
  );

  it.effect('punctuation is text; the tokenizer drives the completed page to a safe zero', () =>
    Effect.gen(function* scenario() {
      const hit = yield* Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS)(hitFixture);
      const titleTokens = new Set(tokenizeLexicalText(hit.title).map(({ normalized }) => normalized));
      yield* Effect.forEach(['... !!!', request.query], (query, index) =>
        Effect.gen(function* verifyPage() {
          const intent = yield* decodeFullSearch({ ...request, query });
          expect(intent.purpose).toBe('text');
          const tokens = tokenizeLexicalText(intent.query);
          expect(tokens.map(({ surface }) => surface)).toEqual(index === 0 ? [] : [request.query]);
          const matching = tokens.some(({ normalized }) => titleTokens.has(normalized));
          expect(
            yield* mapDiscoveryOutcome(intent, { ...fullZero, products: { hits: matching ? [hit] : [] } }),
          ).toEqual({
            categories: fullZero.categories,
            content: fullZero.content,
            groupOrder,
            products: { hits: index === 0 ? [] : [hit], state: 'ready' },
            state: 'results',
          });
        }),
      );
    }),
  );

  it.effect('rejects unknown sorts, filters, nested keys, authority injection and malformed bounds', () =>
    Effect.gen(function* scenario() {
      const invalidInputs = [
        { ...request, sort: 'CHEAPEST' },
        { ...request, filters: { availability: true } },
        { ...request, tenantId },
        { ...request, pageSize: 25 },
        { ...request, cursor: '' },
        { ...request, filters: { categories: [{ ...category, secret: 'private' }] } },
        { ...request, filters: { categories: [{ ...category, resourceId: category.resourceId.toUpperCase() }] } },
        { ...request, filters: { attributes: [{ definitionRef: definition, values: [] }] } },
        { ...request, filters: { attributes: [{ definitionRef: definition }] } },
        {
          ...request,
          filters: { attributes: [{ definitionRef: definition, range: { max: '2', min: '10', unitRef: unit } }] },
        },
        { ...request, filters: { attributes: [{ definitionRef: definition, range: { unitRef: unit } }] } },
        {
          ...request,
          filters: {
            attributes: [{ definitionRef: definition, values: [{ categoryRef: category, kind: 'category' }] }],
          },
        },
      ];
      yield* Effect.forEach(invalidInputs, expectInvalid, { concurrency: 'unbounded' });
      expect(Schema.is(QueryInvalid)(yield* decodeFullSearch({ ...request, filters: {} }).pipe(Effect.flip))).toBe(
        true,
      );
      expect(
        Schema.is(QueryInvalid)(yield* decodeSuggestions({ ...request, cursor: 'private' }).pipe(Effect.flip)),
      ).toBe(true);
    }),
  );

  it.effect('preserves exact input, rejects overlong, NUL and surrogate input instead of truncating', () =>
    Effect.gen(function* scenario() {
      const code = '  AbC-123  ';
      expect((yield* decodeFullSearch({ ...request, query: code })).query).toBe(code);
      yield* Effect.forEach(
        ['x'.repeat(201), 'a\u0000b', 'a\uD800b'],
        (query) => expectInvalid({ ...request, query }),
        { concurrency: 'unbounded' },
      );
      expect((yield* decodeSuggestions({ ...request, query: '🔎�' })).purpose).toBe('text');
    }),
  );
});

const readyProducts = { group: 'PRODUCTS', result: { hits: [], state: 'ready' } };
const categoriesOff = { group: 'CATEGORIES', result: disabled };
const contentOff = { group: 'CONTENT', result: { limit: 0, state: 'disabled' } };
const suggestions = { groups: [readyProducts, categoriesOff, contentOff], kind: 'suggestions' };
const cursor = 'v1.active-key.bm9uY2U.Y2lwaGVydGV4dA';
const expectUnavailable = Effect.fn(function* expectUnavailable<Input>(intent: DiscoveryIntent, outcome: Input) {
  expect(Schema.is(QueryUnavailable)(yield* mapDiscoveryOutcome(intent, outcome).pipe(Effect.flip))).toBe(true);
});

describe('public outcome mapping', () => {
  it.effect('explicit settings alone disable groups; successful zero and disabled stay distinct', () =>
    Effect.gen(function* scenario() {
      const intent = yield* decodeFullSearch(request);
      const suggestionIntent = yield* decodeSuggestions(request);
      const hit = yield* Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS)(hitFixture);
      const response = yield* mapDiscoveryOutcome(intent, {
        ...fullZero,
        categories: disabled,
        content: disabled,
        products: { hits: [hit] },
      });
      expect(response.state === 'results' && response.products.state).toBe('ready');
      expect(response).toEqual({
        categories: { state: 'disabled' },
        content: { state: 'disabled' },
        groupOrder,
        products: { hits: [hit], state: 'ready' },
        state: 'results',
      });
      // Disabled groups keep their configured place: the order states configuration, never contents.
      const reordered = ['CONTENT', 'PRODUCTS', 'CATEGORIES'];
      expect(
        yield* mapDiscoveryOutcome(intent, {
          ...fullZero,
          categories: disabled,
          content: disabled,
          groupOrder: reordered,
          products: { hits: [hit] },
        }),
      ).toEqual({ ...response, groupOrder: reordered });
      expect(yield* mapDiscoveryOutcome(suggestionIntent, { kind: 'disabled', setting: 'STOREFRONT' })).toEqual({
        state: 'disabled',
      });
      const blank = yield* decodeFullSearch({ ...request, query: '' });
      expect(yield* mapDiscoveryOutcome(blank, { kind: 'empty_query' })).toEqual({ state: 'empty_query' });
    }),
  );

  it.effect('releases either restart outcome only for a listing or Full Search continuation', () =>
    Effect.gen(function* scenario() {
      const restart = new RestartRequired({});
      const encoded = yield* Schema.encodeEffect(RestartRequired)(restart);
      expect(Object.keys(encoded)).toEqual(['_tag']);
      const kind = 'restart_required';
      const firstFull = yield* decodeFullSearch(request);
      const firstListing = yield* decodeListing(request);
      const suggestion = yield* decodeSuggestions(request);
      const continuedFull = yield* decodeFullSearch({ ...request, cursor });
      const continuedListing = yield* decodeListing({ ...request, cursor });
      yield* Effect.forEach([restart, { kind }], (outcome) =>
        Effect.gen(function* verifyRestart() {
          yield* expectUnavailable(firstFull, outcome);
          yield* expectUnavailable(firstListing, outcome);
          yield* expectUnavailable(suggestion, outcome);
          expect(yield* mapDiscoveryOutcome(continuedFull, outcome)).toEqual({ state: kind });
          expect(yield* mapDiscoveryOutcome(continuedListing, outcome)).toEqual({ state: kind });
        }),
      );
    }),
  );

  it.effect('an enabled group missing its capability fails the operation, never disabled or []', () =>
    Effect.gen(function* scenario() {
      const intent = yield* decodeFullSearch(request);
      const { groupOrder: _order, ...unordered } = fullZero;
      const cases = [
        { ...fullZero, categories: { state: 'unavailable' } },
        { ...fullZero, content: { state: 'unavailable' } },
        { ...fullZero, products: { state: 'unavailable' } },
        { ...fullZero, categories: { state: 'disabled' } },
        unordered,
        { ...fullZero, groupOrder: ['PRODUCTS', 'CATEGORIES'] },
        { ...fullZero, groupOrder: ['PRODUCTS', 'PRODUCTS', 'CONTENT'] },
        { kind: 'disabled' },
      ];
      yield* Effect.forEach(cases, (outcome) => expectUnavailable(intent, outcome), { concurrency: 'unbounded' });
    }),
  );

  it.effect('requires every suggestions decision exactly once, including explicit suppressions', () =>
    Effect.gen(function* scenario() {
      const intent = yield* decodeSuggestions(request);
      const incomplete = [
        [],
        [readyProducts],
        [readyProducts, categoriesOff, readyProducts],
        [readyProducts, categoriesOff, { ...contentOff, result: { state: 'unavailable' } }],
      ];
      yield* Effect.forEach(incomplete, (groups) => expectUnavailable(intent, { ...suggestions, groups }), {
        concurrency: 'unbounded',
      });
      expect(yield* mapDiscoveryOutcome(intent, suggestions)).toEqual({
        groups: [{ group: 'PRODUCTS', hits: [] }],
        state: 'suggestions',
      });
    }),
  );

  it.effect('whole-response discard and unsafe internal metadata release no hits, counts or query bytes', () =>
    Effect.gen(function* scenario() {
      const intent = yield* decodeFullSearch(request);
      const unsafe = {
        ...fullZero,
        omittedCount: 7,
        query: 'hidden-SKU',
        refs: [catalogRef('commerce.catalog.product')],
      };
      yield* Effect.forEach([{ kind: 'discarded' }, { kind: 'unavailable' }, unsafe], (outcome) =>
        Effect.gen(function* checkProblem() {
          const error = yield* mapDiscoveryOutcome(intent, outcome).pipe(Effect.flip);
          expect(Schema.is(QueryUnavailable)(error)).toBe(true);
          if (Schema.is(QueryUnavailable)(error)) {
            const encoded = yield* Schema.encodeEffect(QueryUnavailable)(error);
            expect(Object.keys(encoded).toSorted()).toEqual(['_tag', 'code', 'retryable']);
            expect(encoded.code).toBe('commerce_search_unavailable');
            expect(encoded.retryable).toBe(true);
          }
        }),
      );
      const invalid = yield* mapDiscoveryOutcome(intent, { kind: 'invalid' }).pipe(Effect.flip);
      expect(Schema.is(QueryInvalid)(invalid)).toBe(true);
      const denied = yield* mapDiscoveryOutcome(intent, { kind: 'denied' }).pipe(Effect.flip);
      expect(Schema.is(ReadPermissionDenied)(denied)).toBe(true);
      expect(denied).toMatchObject({ code: 'read_permission_denied', reason: expect.any(String) });
    }),
  );

  it.effect('suggestions retain supplied order and hit data while suppressing explicitly disabled groups', () =>
    Effect.gen(function* scenario() {
      const intent = yield* decodeSuggestions(request);
      const hit = yield* Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS)(hitFixture);
      const categoryHit = { identity: { categoryRef: category, kind: 'category' }, title: 'Vrtáky' };
      const response = yield* mapDiscoveryOutcome(intent, {
        ...suggestions,
        groups: [
          { group: 'CATEGORIES', result: { hits: [categoryHit], state: 'ready' } },
          contentOff,
          { ...readyProducts, result: { hits: [hit], state: 'ready' } },
        ],
      });
      expect(response.state === 'suggestions' && response.groups).toEqual([
        { group: 'CATEGORIES', hits: [categoryHit] },
        { group: 'PRODUCTS', hits: [hit] },
      ]);
      expect(response.state).toBe('suggestions');
    }),
  );

  const facets = {
    groups: [
      {
        key: { kind: 'category' },
        kind: 'values',
        values: [{ count: 2, value: { categoryRef: category, kind: 'category' } }],
      },
    ],
    state: 'ready',
  };

  it.effect('rejects a response incompatible with the requested operation or facet selection', () =>
    Effect.gen(function* scenario() {
      const full = yield* decodeFullSearch(request);
      const listing = yield* decodeListing({ ...request, facets: 'omit' });
      yield* expectUnavailable(full, { kind: 'disabled', setting: 'TENANT' });
      yield* expectUnavailable(listing, suggestions);
      yield* expectUnavailable(listing, {
        appliedSort: 'TITLE_ASC',
        facets,
        kind: 'listing',
        metricScope: 'MATCHING_SELECTIONS',
        products: fullZero.products,
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
      });
    }),
  );

  it.effect('rejects empty_query for browse and completed results for blank search', () =>
    Effect.gen(function* scenario() {
      const browse = yield* decodeListing({ filters: { categories: [category] }, languageTag: request.languageTag });
      const blank = yield* decodeFullSearch({ ...request, query: ' ' });
      yield* expectUnavailable(browse, { kind: 'empty_query' });
      yield* expectUnavailable(blank, fullZero);
    }),
  );

  it.effect('listing releases only its public fields and omits unrequested facets', () =>
    Effect.gen(function* scenario() {
      const include = yield* decodeListing({ ...request, facets: 'include' });
      const omit = yield* decodeListing(request);
      const hit = yield* Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS)(hitFixture);
      const products = { hits: [hit], next: cursor, total: { kind: 'exact', value: 2 } };
      const page = {
        appliedSort: 'TITLE_ASC',
        metricScope: 'MATCHING_SELECTIONS',
        products,
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
      };
      const outcome = { ...page, kind: 'listing' };
      const response = yield* mapDiscoveryOutcome(include, { ...outcome, facets });
      expect(response.state === 'results' && response.appliedSort).toBe(page.appliedSort);
      expect(response).toEqual({ ...page, facets, state: 'results' });
      const withoutFacets = yield* mapDiscoveryOutcome(omit, outcome);
      expect(withoutFacets).toEqual({ ...page, state: 'results' });
      expect(Object.hasOwn(withoutFacets, 'facets')).toBe(false);
      yield* expectUnavailable(omit, { ...outcome, internal: true });
    }),
  );

  it.effect('listing answers its Products with facets that cannot be counted as unavailable', () =>
    Effect.gen(function* scenario() {
      const include = yield* decodeListing({ ...request, facets: 'include' });
      const page = {
        appliedSort: 'TITLE_ASC',
        metricScope: 'MATCHING_SELECTIONS',
        products: fullZero.products,
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
      };
      const unavailable = { state: 'unavailable' };
      const response = yield* mapDiscoveryOutcome(include, { ...page, facets: unavailable, kind: 'listing' });
      expect(response).toEqual({ ...page, facets: unavailable, state: 'results' });
    }),
  );

  it.effect('each operation answers only members its published response admits under a strict decode', () =>
    Effect.gen(function* scenario() {
      // The mapping is the only gate between internal outcomes and the wire: it must drop every internal member (the
      // outcome `kind`, a disabled group's `setting`, a suppression's `limit`, an unready result) itself.
      const strict = { onExcessProperty: 'error' } as const;
      const hit = yield* Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS)(hitFixture);
      const categoryHit = { identity: { categoryRef: category, kind: 'category' }, title: 'Vrtáky' };
      const products = { hits: [hit], next: cursor, total: { kind: 'exact', value: 2 } };
      const full = yield* decodeFullSearch(request);
      const fullAnswers = yield* Effect.all([
        mapDiscoveryOutcome(full, { ...fullZero, categories: disabled, content: disabled, products }),
        mapDiscoveryOutcome(full, {
          ...fullZero,
          categories: { hits: [categoryHit], state: 'ready' },
          content: { setting: 'STOREFRONT', state: 'disabled' },
          products,
        }),
        mapDiscoveryOutcome(yield* decodeFullSearch({ ...request, cursor }), { kind: 'restart_required' }),
        mapDiscoveryOutcome(yield* decodeFullSearch({ ...request, query: ' ' }), { kind: 'empty_query' }),
      ]);
      const listingOutcome = {
        appliedSort: 'TITLE_ASC',
        kind: 'listing',
        metricScope: 'MATCHING_SELECTIONS',
        products,
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
      };
      const listingAnswers = yield* Effect.all([
        mapDiscoveryOutcome(yield* decodeListing({ ...request, facets: 'include' }), { ...listingOutcome, facets }),
        mapDiscoveryOutcome(yield* decodeListing(request), listingOutcome),
        mapDiscoveryOutcome(yield* decodeListing({ ...request, cursor }), new RestartRequired({})),
      ]);
      const suggestionIntent = yield* decodeSuggestions(request);
      const suggestionAnswers = yield* Effect.all([
        mapDiscoveryOutcome(suggestionIntent, {
          ...suggestions,
          groups: [
            { group: 'CATEGORIES', result: { hits: [categoryHit], state: 'ready' } },
            { group: 'CONTENT', result: disabled },
            { group: 'PRODUCTS', result: { limit: 0, state: 'disabled' } },
          ],
        }),
        mapDiscoveryOutcome(suggestionIntent, {
          ...suggestions,
          groups: [{ ...readyProducts, result: { hits: [hit], state: 'ready' } }, categoriesOff, contentOff],
        }),
        mapDiscoveryOutcome(suggestionIntent, { kind: 'disabled', setting: 'STOREFRONT' }),
      ]);
      const fullSearchResponse = Schema.decodeUnknownEffect(StorefrontFullSearchResponseSchema, strict);
      const listingResponse = Schema.decodeUnknownEffect(StorefrontListingResponseSchema, strict);
      const suggestionsResponse = Schema.decodeUnknownEffect(StorefrontSuggestionsResponseSchema, strict);
      const concurrency = { concurrency: 'unbounded' } as const;
      expect(yield* Effect.forEach(fullAnswers, (answer) => fullSearchResponse(answer), concurrency)).toEqual(
        fullAnswers,
      );
      expect(yield* Effect.forEach(listingAnswers, (answer) => listingResponse(answer), concurrency)).toEqual(
        listingAnswers,
      );
      expect(yield* Effect.forEach(suggestionAnswers, (answer) => suggestionsResponse(answer), concurrency)).toEqual(
        suggestionAnswers,
      );
    }),
  );

  it.effect('refuses a results answer of another operation', () =>
    Effect.gen(function* scenario() {
      const listing = yield* decodeListing({ ...request, facets: 'include' });
      const full = yield* decodeFullSearch(request);
      const listingResults = {
        appliedSort: 'TITLE_ASC',
        kind: 'listing',
        metricScope: 'MATCHING_SELECTIONS',
        products: fullZero.products,
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
      };
      // Neither operation answers the other's results, whatever state the answer carries.
      yield* expectUnavailable(listing, fullZero);
      yield* expectUnavailable(full, listingResults);
    }),
  );

  it.effect('strict parser options cannot be overridden through extra arguments', () =>
    Effect.gen(function* scenario() {
      // Check that each inferred arity fits the exact literal, not the reverse: an optional argument widens it.
      type Arity<Expected extends number, Actual extends Expected> = Actual;
      const signatures: [
        Arity<1, Parameters<typeof decodeListing>['length']>,
        Arity<1, Parameters<typeof decodeFullSearch>['length']>,
        Arity<1, Parameters<typeof decodeSuggestions>['length']>,
        Arity<2, Parameters<typeof mapDiscoveryOutcome>['length']>,
      ] = [1, 1, 1, 2];
      expect(signatures).toEqual([1, 1, 1, 2]);
      const ignore = { onExcessProperty: 'ignore' };
      const listing = { ...request, filters: { unknown: true } };
      const unsafe = { ...fullZero, internal: true };
      const callListing: (input: typeof listing, options: typeof ignore) => ReturnType<typeof decodeListing> =
        decodeListing;
      const listingError = yield* callListing(listing, ignore).pipe(Effect.flip);
      expect(Schema.is(QueryInvalid)(listingError)).toBe(true);
      const intent = yield* decodeFullSearch(request);
      const callMapper: (
        intent: DiscoveryIntent,
        input: typeof unsafe,
        options: typeof ignore,
      ) => ReturnType<typeof mapDiscoveryOutcome> = mapDiscoveryOutcome;
      const outcomeError = yield* callMapper(intent, unsafe, ignore).pipe(Effect.flip);
      expect(Schema.is(QueryUnavailable)(outcomeError)).toBe(true);
    }),
  );
});
