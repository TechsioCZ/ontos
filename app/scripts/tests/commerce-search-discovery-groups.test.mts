import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import {
  isDiscoveryGroupsProof,
  isDiscoveryMembershipProof,
  isDiscoveryProductsOnlyProof,
  runDiscoveryGroups,
  runDiscoveryProductsOnly,
  verifyDiscoveryPolicyIsolation,
} from '../integration/support/commerce-search-discovery-groups.mts';

import {
  exercise,
  exerciseActivation,
  exerciseRefusal,
} from './support/commerce-search-discovery-configuration.spec.mts';
import { catalog, title } from './support/commerce-search-discovery-retail.spec.mts';

import { groupClient, groupFixture, limitHits } from './support/commerce-search-discovery-groups.spec.mts';

const token = 'offline-category-bearer';
const projectionRevision = `${randomUUID()}:2:4:0`;
const input = { ...groupFixture, projectionRevision };
const { article, page: guide } = input.content;
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const current = { categoryId: input.permittedCategory, link, name: 'Porcelánové hrnky' };
const hidden = { categoryId: input.hiddenCategory, link, name: 'Porcelánové šálky' };
const hits = [
  { contentId: article.contentId, language: 'cs-CZ', link, name: 'Horní hrnek novinky', useKey: article.useKey },
  { contentId: guide.contentId, language: 'cs-CZ', link, name: 'Horní hrnek průvodce', useKey: guide.useKey },
] as const;
const full = (items: readonly Schema.JsonObject[], content: readonly Schema.JsonObject[] = []) => ({
  categories: { items, state: 'ready' },
  content: { items: content, state: 'ready' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: content.length === 0 ? [] : [title] },
  state: 'results',
});
const suggestions = (items: readonly Schema.JsonObject[], content: readonly Schema.JsonObject[] = []) => ({
  groups: [
    { group: 'PRODUCTS', items: content.length === 0 ? [] : [title] },
    { group: 'CATEGORIES', items },
    { group: 'CONTENT', items: content },
  ],
  state: 'suggestions',
});

const disabled = { state: 'disabled' };
const journey = (
  search: Schema.JsonObject = full([current]),
  suggest: Schema.JsonObject = suggestions([current]),
  change?: (headers: Headers, correlation: string) => void,
  contentSearch: Schema.JsonObject = full([], hits),
  contentSuggest: Schema.JsonObject = suggestions([], hits),
  limitSuggestion?: Schema.JsonObject,
  limitFull?: Schema.JsonObject,
) => {
  const paths: string[] = [];
  const real = groupClient(search['categories'] === disabled);
  const client = HttpClient.make((request, url) => {
    if (request.method === 'GET') {
      return real.execute(request);
    }
    paths.push(url.href);
    const reply = [search, suggest, contentSearch, contentSuggest, limitFull, limitSuggestion][paths.length - 1];
    if (reply === undefined) {
      return real.execute(request);
    }
    expect(request.method).toBe('POST');
    expect(request.headers['authorization']).toBe(`Bearer ${token}`);
    expect(request.headers['ontos-channel']).toBe('B2C');
    expect(request.headers['ontos-customer-session']).toBeUndefined();
    const correlation = request.headers['x-correlation-id'] ?? '';
    expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(correlation)).toBe(true);
    const text = Match.value(request.body).pipe(
      Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
      Match.orElse(() => ''),
    );
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(text)).toStrictEqual({
      locale: 'cs-CZ',
      query: ['Porcelánové', 'Horní hrnek', 'Kameninová sada'][Math.floor((paths.length - 1) / 2)],
    });
    const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
    change?.(headers, correlation);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(reply, {
          headers,
        }),
      ),
    );
  });
  const provide = Effect.provideService(HttpClient.HttpClient, client);
  return {
    paths,
    productsOnly: Effect.gen(function* activatedProducts() {
      const { configurationProof, groupsProof } = yield* exerciseActivation(projectionRevision);
      return yield* runDiscoveryProductsOnly({ ...input, configurationProof, groupsProof }).pipe(provide);
    }),
    run: runDiscoveryGroups(input).pipe(provide),
  };
};

const privateValues = [
  'ARCHIVEX92741',
  'Redakčníkartotéka',
  'Rozpracovaná zirkonelka',
  'zirkonelka',
  input.content.draftRevisionId,
];

describe('D24 Guest Current Category and selected Content', () => {
  it.effect('asks both public routes without customer selectors', () =>
    Effect.gen(function* routes() {
      const { paths, run } = journey();
      yield* run;
      const endpoints = [
        'https://storefront.invalid/storefront/v1/searches',
        'https://storefront.invalid/storefront/v1/search-suggestions',
      ];
      expect(paths).toStrictEqual([...endpoints, ...endpoints, ...endpoints]);
    }),
  );
  it.effect('rejects a typo Product collision on the category-only probe without reporting the hit', () =>
    Effect.gen(function* categoryCollision() {
      const collision = {
        ...title,
        matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'TYPO' }],
        name: 'Porcelánová konvice',
      };
      const error = yield* Effect.flip(journey({ ...full([current]), products: { items: [collision], total: 1 } }).run);
      expect(error.message).toBe('D24 searches enabled category: unexpected group membership');
    }),
  );
  it.effect('requires all 6/3/3 eligible hits and the first 5/2/2 suggestions, not merely at most those limits', () =>
    Effect.gen(function* configuredBounds() {
      const bounded = {
        categories: limitHits.categories.slice(0, 2),
        content: limitHits.content.slice(0, 2),
        products: limitHits.products.slice(0, 5),
      };
      for (const key of ['products', 'categories', 'content'] as const) {
        const shorter = { ...limitHits, [key]: bounded[key] };
        const incomplete = {
          ...full(shorter.categories, shorter.content),
          products: { items: shorter.products, total: shorter.products.length },
        };
        yield* Effect.flip(journey(undefined, undefined, undefined, undefined, undefined, undefined, incomplete).run);
        for (const replacement of [
          limitHits[key],
          bounded[key].slice(1),
          limitHits[key].slice(1),
          bounded[key].toReversed(),
        ]) {
          const changed = { ...bounded, [key]: replacement };
          const ask = {
            groups: [
              { group: 'PRODUCTS', items: changed.products },
              { group: 'CATEGORIES', items: changed.categories },
              { group: 'CONTENT', items: changed.content },
            ],
            state: 'suggestions',
          };
          yield* Effect.flip(journey(undefined, undefined, undefined, undefined, undefined, ask).run);
        }
      }
    }),
  );
  it.effect('checks owners and DIRECT title matches even outside the suggestion prefixes', () =>
    Effect.gen(function* owners() {
      const { categories, content, products } = limitHits;
      const last = products.slice(5);
      for (const changed of [
        {
          categories: categories.map((hit, index) => (index === 2 ? { ...hit, categoryId: randomUUID() } : hit)),
          content,
          products,
        },
        {
          categories,
          content: content.map((hit, index) => (index === 2 ? { ...hit, contentId: randomUUID() } : hit)),
          products,
        },
        ...[
          { productId: randomUUID() },
          { matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' }] },
        ].map((patch) => ({
          categories,
          content,
          products: [...products.slice(0, 5), ...last.map((hit) => ({ ...hit, ...patch }))],
        })),
      ]) {
        yield* Effect.flip(
          journey(undefined, undefined, undefined, undefined, undefined, undefined, {
            ...full(changed.categories, changed.content),
            products: { items: changed.products, total: 6 },
          }).run,
        );
      }
    }),
  );
  it.effect('requires one exact owner answer on each route', () =>
    Effect.gen(function* categories() {
      for (const items of [
        [],
        [current, current],
        [hidden],
        [{ ...current, categoryId: randomUUID() }],
        [{ ...current, name: 'Hrnky' }],
        [{ ...current, revision: 1 }],
      ]) {
        yield* Effect.flip(journey(full(items)).run);
        yield* Effect.flip(journey(undefined, suggestions(items)).run);
      }
      yield* Effect.flip(journey({ ...full([]), categories: { state: 'disabled' } }).run);
      yield* Effect.flip(journey(undefined, { groups: [], state: 'suggestions' }).run);
      yield* Effect.flip(
        journey(undefined, {
          groups: [...suggestions([current]).groups, ...suggestions([current]).groups],
          state: 'suggestions',
        }).run,
      );
    }),
  );
  it.effect('requires both selected Czech publications on both routes, never the unselected Page', () =>
    Effect.gen(function* publications() {
      const [news, page] = hits;
      for (const patch of [
        { language: 'cs' },
        { name: 'other' },
        { useKey: page.useKey },
        { contentId: input.content.hidden.contentId },
        { revisionId: article.revisionId },
      ]) {
        const changed = [{ ...news, ...patch }, page];
        yield* Effect.flip(journey(undefined, undefined, undefined, full([], changed)).run);
        yield* Effect.flip(journey(undefined, undefined, undefined, undefined, suggestions([], changed)).run);
      }
      yield* Effect.flip(
        journey(undefined, undefined, undefined, { ...full([], hits), content: { state: 'disabled' } }).run,
      );
      yield* Effect.flip(
        journey(undefined, undefined, undefined, undefined, {
          ...suggestions([], hits),
          groups: suggestions([], hits).groups.toReversed(),
        }).run,
      );
    }),
  );
  it.effect('rejects reflected correlations, cacheable or private answers without echoing them', () =>
    Effect.gen(function* privacy() {
      yield* Effect.flip(journey(undefined, undefined, (headers, id) => headers.set('x-correlation-id', id)).run);
      for (const [key, value] of [
        ['cache-control', 'public'],
        ['set-cookie', 'session=opaque'],
        ['x-debug', token],
        ['x-debug', hidden.categoryId],
        ...privateValues.filter((fact) => fact !== 'Redakčníkartotéka').map((fact) => ['x-debug', fact] as const),
      ] as const) {
        const error = yield* Effect.flip(journey(undefined, undefined, (headers) => headers.set(key, value)).run);
        expect(error.message).not.toContain(value);
      }
      for (const name of [hidden.name, hidden.categoryId, token, ...privateValues]) {
        const products = { items: [{ link, matches: [], name, productId: randomUUID() }] };
        const error = yield* Effect.flip(journey({ ...full([current]), products }).run);
        expect(error.message).not.toContain(name);
      }
      const client = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ cause: new Error(token), request }),
          }),
        ),
      );
      const error = yield* Effect.flip(
        runDiscoveryGroups(input).pipe(Effect.provideService(HttpClient.HttpClient, client)),
      );
      expect(error.message).toBe('D24 groups: transport failure');
    }),
  );
});

const onlyFull = (items: readonly Schema.JsonObject[]) => ({
  categories: disabled,
  content: disabled,
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items },
  state: 'results',
});
const onlySuggestions = (items: readonly Schema.JsonObject[]) => ({
  groups: [{ group: 'PRODUCTS', items }],
  state: 'suggestions',
});
const productsJourney = (
  search: Schema.JsonObject = onlyFull([]),
  suggest: Schema.JsonObject = onlySuggestions([]),
  titleSearch: Schema.JsonObject = onlyFull([title]),
  titleSuggest: Schema.JsonObject = onlySuggestions([title]),
) => journey(search, suggest, undefined, titleSearch, titleSuggest).productsOnly;

const limited = (items: readonly Schema.JsonObject[], answer?: Schema.JsonObject) =>
  journey(
    onlyFull([]),
    onlySuggestions([]),
    undefined,
    onlyFull([title]),
    onlySuggestions([title]),
    onlySuggestions(items),
    answer,
  ).productsOnly;

describe('D24 products-only activation', () => {
  it.effect('binds membership to one activation, publication and ordered owner list', () =>
    Effect.gen(function* membership() {
      const first = yield* exercise(undefined, undefined, undefined, projectionRevision).run;
      const second = yield* exercise(undefined, undefined, undefined, projectionRevision).run;
      const controls = { ...input, ...first };
      expect(isDiscoveryMembershipProof(controls)).toBe(true);
      for (const patch of [
        { catalog: { ...catalog } },
        { projectionRevision: `${randomUUID()}:2:4:0` },
        { limitProductIds: input.limitProductIds.toReversed() },
        { groupsProof: { ...first.groupsProof } },
        { configurationProof: { ...first.configurationProof } },
        { productsOnlyProof: { ...first.productsOnlyProof } },
        { groupsProof: second.groupsProof },
        { configurationProof: second.configurationProof },
        { productsOnlyProof: second.productsOnlyProof },
      ]) {
        expect(isDiscoveryMembershipProof({ ...controls, ...patch })).toBe(false);
      }
      yield* Effect.flip(
        runDiscoveryProductsOnly({ ...controls, configurationProof: second.configurationProof }).pipe(
          Effect.provideService(HttpClient.HttpClient, groupClient(true)),
        ),
      );
    }),
  );
  it.effect('requires a numeric Full total in both policies and stable order beyond the suggestion prefix', () =>
    Effect.gen(function* stableOrder() {
      const { categories, content, products } = limitHits;
      const leading = products.slice(0, 1);
      for (const counts of [{}, { total: '6' }, { total: 5 }]) {
        const answer = { items: products, ...counts };
        yield* Effect.flip(
          journey(undefined, undefined, undefined, undefined, undefined, undefined, {
            ...full(categories, content),
            products: answer,
          }).run,
        );
        yield* Effect.flip(limited(leading, { ...onlyFull(products), products: answer }));
      }
      const reordered = [...leading, ...products.slice(1).toReversed()];
      yield* Effect.flip(limited(leading, { ...onlyFull(reordered), products: { items: reordered, total: 6 } }));
    }),
  );
  it.effect('binds distinct opaque proofs to the original catalog after both modes check all three queries', () =>
    Effect.gen(function* proofs() {
      const before = yield* journey().run;
      const { paths, productsOnly } = journey(
        onlyFull([]),
        onlySuggestions([]),
        undefined,
        onlyFull([title]),
        onlySuggestions([title]),
      );
      const after = yield* productsOnly;
      const pair = ['searches', 'search-suggestions'];
      expect(paths.map((path) => path.split('/').at(-1))).toStrictEqual([...pair, ...pair, ...pair, ...pair]);
      for (const [check, proof, other] of [
        [isDiscoveryGroupsProof, before, after],
        [isDiscoveryProductsOnlyProof, after, before],
      ] as const) {
        expect(check(proof, catalog, projectionRevision)).toBe(true);
        expect(check(proof, { ...catalog }, projectionRevision)).toBe(false);
        expect(check(other, catalog, projectionRevision)).toBe(false);
        expect(check({ ...proof }, catalog, projectionRevision)).toBe(false);
        expect(check(proof, catalog, `${randomUUID()}:2:4:0`)).toBe(false);
        expect(Object.keys(proof)).toStrictEqual([]);
      }
    }),
  );
  it.effect('requires exactly the leading hit from a six-product Full Search when the limit is one', () =>
    Effect.gen(function* bounded() {
      const white = { ...title, name: 'Kameninová sada bílá', productId: input.limitProductIds[0] };
      const blue = { ...title, name: 'Kameninová sada modrá', productId: input.limitProductIds[1] };
      yield* limited([white]);
      for (const items of [[], [blue], [white, blue], [white, white], [title]]) {
        yield* Effect.flip(limited(items));
      }
    }),
  );
  it.effect('distinguishes disabled groups from ready empty ones and keeps the empty Products group', () =>
    Effect.gen(function* groups() {
      for (const key of ['categories', 'content']) {
        yield* Effect.flip(
          productsJourney(undefined, undefined, { ...onlyFull([title]), [key]: { items: [], state: 'ready' } }),
        );
      }
      yield* Effect.flip(productsJourney(full([current])));
      yield* Effect.flip(productsJourney(onlyFull([title])));
      yield* Effect.flip(productsJourney(undefined, suggestions([current])));
      yield* Effect.flip(productsJourney(undefined, { groups: [], state: 'suggestions' }));
      yield* Effect.flip(productsJourney(undefined, undefined, undefined, suggestions([], hits)));
    }),
  );
  it.effect('rejects missing, fabricated, private or extra product data on either route', () =>
    Effect.gen(function* products() {
      for (const items of [
        [],
        [title, title],
        [{ ...title, productId: randomUUID() }],
        [{ ...title, matches: [] }],
        [{ ...title, matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' }] }],
        [{ ...title, matches: [...title.matches, ...title.matches] }],
        [{ ...title, revision: 1 }],
        [{ ...title, exactTarget: { kind: 'variant', variantId: catalog.permittedVariant } }],
      ]) {
        yield* Effect.flip(productsJourney(undefined, undefined, onlyFull(items)));
        yield* Effect.flip(productsJourney(undefined, undefined, undefined, onlySuggestions(items)));
      }
      for (const value of [
        input.permittedCategory,
        guide.contentId,
        catalog.hiddenVariant,
        input.limitCategoryIds[2],
        input.content.limits[2].useKey,
      ]) {
        const error = yield* Effect.flip(
          journey(
            onlyFull([]),
            onlySuggestions([]),
            (headers) => headers.set('x-debug', value),
            onlyFull([title]),
            onlySuggestions([title]),
          ).productsOnly,
        );
        expect(error.message).not.toContain(value);
      }
    }),
  );
});

describe('D24 Guest privacy after a blocked field activation', () => {
  it.effect('rejects a private hit or drift in an otherwise valid aggregate after the owner refused the policy', () =>
    Effect.gen(function* observeAgain() {
      const verified = yield* exerciseRefusal(undefined, projectionRevision).run;
      const replay = verifyDiscoveryPolicyIsolation({ ...verified, ...input });
      const original = groupClient(true);
      for (const [at, answer] of [
        [0, { ...onlyFull([]), products: { items: [], total: 0 } }],
        [6, onlyFull(limitHits.products.slice(0, 1))],
        [7, onlySuggestions(limitHits.products.slice(0, 1))],
      ] as const) {
        let count = 0;
        const changed = HttpClient.make((request) => {
          const index = count;
          count += 1;
          if (index !== at) {
            return original.execute(request);
          }
          const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(answer, { headers })));
        });
        yield* Effect.flip(replay.pipe(Effect.provideService(HttpClient.HttpClient, changed)));
        expect(count).toBeGreaterThan(at);
      }
      yield* Effect.flip(
        verifyDiscoveryPolicyIsolation({
          ...input,
          ...verified,
          refusedPolicyProof: { ...verified.refusedPolicyProof },
        }).pipe(Effect.provideService(HttpClient.HttpClient, original)),
      );
    }),
  );
});
