import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';

import { catalog, title } from './commerce-search-discovery-retail.spec.mts';

const ids = () => ({ contentId: randomUUID(), revisionId: randomUUID(), variantId: randomUUID() });
const article = { ...ids(), useKey: 'discovery-mug-news' };
const page = { ...ids(), useKey: 'discovery-mug-guide' };
const hidden = ids();
const token = 'offline-category-bearer';
const limitProductIds: readonly [string, string] = [randomUUID(), randomUUID()];
export const groupFixture = {
  bearer: Redacted.make(token),
  catalog,
  content: { article, hidden, page },
  d24BaseUrl: 'https://storefront.invalid',
  hiddenCategory: randomUUID(),
  limitProductIds,
  permittedCategory: randomUUID(),
};
const base = `${groupFixture.d24BaseUrl}/storefront/v1`;
const language = 'cs-CZ';
const publications = [
  { kind: 'ARTICLE', name: 'Horní hrnek novinky', seed: article },
  { kind: 'PAGE', name: 'Horní hrnek průvodce', seed: page },
];
const hits = publications.map(({ name, seed }) => ({ contentId: seed.contentId, language, name, useKey: seed.useKey }));
const sets = [
  { ...title, name: 'Kameninová sada bílá', productId: limitProductIds[0] },
  { ...title, name: 'Kameninová sada modrá', productId: limitProductIds[1] },
];
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      locale: Schema.Literal(language),
      query: Schema.Literals(['Porcelánové', 'Horní hrnek', 'Kameninová sada']),
    }),
  ),
  { onExcessProperty: 'error' },
);
const search = (query: ReturnType<typeof decode>['query'], suggest: boolean, onlyProducts: boolean) => {
  const categories =
    query === 'Porcelánové' ? [{ categoryId: groupFixture.permittedCategory, name: 'Porcelánové hrnky' }] : [];
  const content = query === 'Horní hrnek' ? hits : [];
  const products = { 'Horní hrnek': [title], 'Kameninová sada': sets, Porcelánové: [] }[query];
  if (suggest) {
    const group = { group: 'PRODUCTS', items: onlyProducts ? products.slice(0, 1) : products };
    return {
      groups: onlyProducts
        ? [group]
        : [group, { group: 'CATEGORIES', items: categories }, { group: 'CONTENT', items: content }],
      state: 'suggestions',
    };
  }
  return {
    categories: onlyProducts ? { state: 'disabled' } : { items: categories, state: 'ready' },
    content: onlyProducts ? { state: 'disabled' } : { items: content, state: 'ready' },
    products: { items: products },
    state: 'results',
  };
};
const detailUrl = (useKey: string, contentId: string) =>
  `${base}/contents/${useKey}?language=${language}&contentId=${contentId}`;
const detail = Effect.fnUntraced(function* detail(href: string, id: string) {
  const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': id });
  if (href === detailUrl(page.useKey, hidden.contentId)) {
    headers.set('content-type', 'application/problem+json; charset=utf-8');
    return Response.json(yield* makeStorefrontProblem({ code: 'CONTENT_NOT_FOUND' }, id), { headers, status: 404 });
  }
  const publication = publications.find(({ seed }) => href === detailUrl(seed.useKey, seed.contentId));
  if (publication === undefined) {
    return yield* Effect.die('unexpected Content request');
  }
  const { kind, name, seed } = publication;
  return Response.json(
    {
      ...seed,
      blocks: [{ blockId: 'body', spans: [{ text: name, type: 'text' }], subjects: [], type: 'paragraph' }],
      changePosition: 5,
      dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
      kind,
      language,
      title: name,
    },
    { headers },
  );
});

export const groupClient = (onlyProducts: boolean) =>
  HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      expect(request.headers['authorization']).toBe(`Bearer ${token}`);
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const id = request.headers['x-correlation-id'];
      if (id === undefined) {
        return yield* Effect.die('missing correlation');
      }
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      if (request.method === 'GET' && !onlyProducts) {
        return HttpClientResponse.fromWeb(request, yield* detail(url.href, id));
      }
      const suggest = url.href === `${base}/search-suggestions`;
      if (request.method !== 'POST' || (!suggest && url.href !== `${base}/searches`)) {
        return yield* Effect.die('unexpected search request');
      }
      const { query } = yield* Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => Effect.succeed(decode(new TextDecoder().decode(encoded.body)))),
        Match.orElse(() => Effect.die('unexpected search body')),
      );
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
      return HttpClientResponse.fromWeb(request, Response.json(search(query, suggest, onlyProducts), { headers }));
    }),
  );
