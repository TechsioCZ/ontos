import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { runDiscoveryGroups } from '../integration/support/commerce-search-discovery-groups.mts';

import { catalog, title } from './support/commerce-search-discovery-retail.spec.mts';

const published = () => ({ contentId: randomUUID(), revisionId: randomUUID(), variantId: randomUUID() });
const article = { ...published(), useKey: 'discovery-mug-news' };
const guide = { ...published(), useKey: 'discovery-mug-guide' };
const token = 'offline-category-bearer';
const input = {
  bearer: Redacted.make(token),
  catalog,
  content: { article, hidden: published(), page: guide },
  d24BaseUrl: 'https://storefront.invalid',
  hiddenCategory: randomUUID(),
  permittedCategory: randomUUID(),
};
const current = { categoryId: input.permittedCategory, name: 'Porcelánové hrnky' };
const hidden = { categoryId: input.hiddenCategory, name: 'Porcelánové šálky' };
const hits = [
  { contentId: article.contentId, language: 'cs-CZ', name: 'Horní hrnek novinky', useKey: article.useKey },
  { contentId: guide.contentId, language: 'cs-CZ', name: 'Horní hrnek průvodce', useKey: guide.useKey },
] as const;
const full = (items: readonly Schema.JsonObject[], content: readonly Schema.JsonObject[] = []) => ({
  categories: { items, state: 'ready' },
  content: { items: content, state: 'ready' },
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

const journey = (
  search: Schema.JsonObject = full([current]),
  suggest: Schema.JsonObject = suggestions([current]),
  change?: (headers: Headers, correlation: string) => void,
  contentSearch: Schema.JsonObject = full([], hits),
  contentSuggest: Schema.JsonObject = suggestions([], hits),
) => {
  const paths: string[] = [];
  const client = HttpClient.make((request, url) => {
    paths.push(url.href);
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
      query: paths.length <= 2 ? 'Porcelánové' : 'Horní hrnek',
    });
    const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
    change?.(headers, correlation);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json([search, suggest, contentSearch, contentSuggest][paths.length - 1], { headers }),
      ),
    );
  });
  return { paths, run: runDiscoveryGroups(input).pipe(Effect.provideService(HttpClient.HttpClient, client)) };
};

describe('D24 Guest Current Category and selected Content', () => {
  it.effect('asks both public routes without customer selectors', () =>
    Effect.gen(function* routes() {
      const { paths, run } = journey();
      yield* run;
      const endpoints = [
        'https://storefront.invalid/storefront/v1/searches',
        'https://storefront.invalid/storefront/v1/search-suggestions',
      ];
      expect(paths).toStrictEqual([...endpoints, ...endpoints]);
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
      ] as const) {
        const error = yield* Effect.flip(journey(undefined, undefined, (headers) => headers.set(key, value)).run);
        expect(error.message).not.toContain(value);
      }
      for (const name of [hidden.name, hidden.categoryId, token]) {
        const products = { items: [{ matches: [], name, productId: randomUUID() }] };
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
