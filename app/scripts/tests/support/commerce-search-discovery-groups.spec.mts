import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';

import { catalog, limitProductIds, title, offlineLink } from './commerce-search-discovery-retail.spec.mts';

export const rankingProductIds = [
  '11111111-1111-4111-8111-111111111110',
  '11111111-1111-4111-8111-111111111112',
  '11111111-1111-4111-8111-111111111111',
  '11111111-1111-4111-8111-111111111113',
  '11111111-1111-4111-8111-111111111114',
  '11111111-1111-4111-8111-111111111115',
] as const;
const ids = () => ({ contentId: randomUUID(), revisionId: randomUUID(), variantId: randomUUID() });
const article = { ...ids(), useKey: 'discovery-mug-news' };
const page = { ...ids(), useKey: 'discovery-mug-guide' };
const hidden = ids();
const token = 'offline-category-bearer';
const limitCategoryIds = [randomUUID(), randomUUID(), randomUUID()] as const;
const limits = [
  { ...ids(), useKey: 'discovery-set-ideas' },
  { ...ids(), useKey: 'discovery-set-care' },
  { ...ids(), useKey: 'discovery-set-making' },
] as const;
export const groupFixture = {
  bearer: Redacted.make(token),
  catalog,
  content: { article, draftRevisionId: randomUUID(), hidden, limits, page },
  d24BaseUrl: 'https://storefront.invalid',
  hiddenCategory: randomUUID(),
  limitCategoryIds,
  limitProductIds,
  permittedCategory: randomUUID(),
};
const base = `${groupFixture.d24BaseUrl}/storefront/v1`;
const language = 'cs-CZ';
const publications = [
  { kind: 'ARTICLE', name: 'Horní hrnek novinky', seed: article },
  { kind: 'PAGE', name: 'Horní hrnek průvodce', seed: page },
];
const hits = publications.map(({ name, seed }) => ({
  contentId: seed.contentId,
  language,
  link: offlineLink,
  name,
  useKey: seed.useKey,
}));
export const limitHits = {
  categories: [
    { categoryId: limitCategoryIds[0], link: offlineLink, name: 'Kameninová sada misek' },
    { categoryId: limitCategoryIds[1], link: offlineLink, name: 'Kameninová sada talířů' },
    { categoryId: limitCategoryIds[2], link: offlineLink, name: 'Kameninová sada šálků' },
  ],
  content: [
    {
      contentId: limits[0].contentId,
      language,
      link: offlineLink,
      name: 'Kameninová sada inspirace',
      useKey: limits[0].useKey,
    },
    {
      contentId: limits[1].contentId,
      language,
      link: offlineLink,
      name: 'Kameninová sada péče',
      useKey: limits[1].useKey,
    },
    {
      contentId: limits[2].contentId,
      language,
      link: offlineLink,
      name: 'Kameninová sada výroba',
      useKey: limits[2].useKey,
    },
  ],
  products: [
    { ...title, name: 'Kameninová sada bílá', productId: limitProductIds[0] },
    { ...title, name: 'Kameninová sada modrá', productId: limitProductIds[1] },
    { ...title, name: 'Kameninová sada černá', productId: limitProductIds[2] },
    { ...title, name: 'Kameninová sada zelená - držák', productId: limitProductIds[3] },
    { ...title, name: 'Kameninová sada žlutá', productId: limitProductIds[4] },
    { ...title, name: 'Kameninová sada červená', productId: limitProductIds[5] },
  ],
};
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      locale: Schema.Literal(language),
      query: Schema.Literals(['Porcelánové', 'Horní hrnek', 'Kameninová sada', 'Privátníobklad']),
    }),
  ),
  { onExcessProperty: 'error' },
);
const search = (query: ReturnType<typeof decode>['query'], suggest: boolean, onlyProducts: boolean) => {
  const { categories, content, products } = {
    'Horní hrnek': { categories: [], content: hits, products: [title] },
    'Kameninová sada': limitHits,
    Porcelánové: {
      categories: [{ categoryId: groupFixture.permittedCategory, link: offlineLink, name: 'Porcelánové hrnky' }],
      content: [],
      products: [],
    },
    Privátníobklad: { categories: [], content: [], products: [] },
  }[query];
  if (suggest) {
    const group = { group: 'PRODUCTS', items: products.slice(0, onlyProducts ? 1 : 5) };
    return {
      groups: onlyProducts
        ? [group]
        : [
            group,
            { group: 'CATEGORIES', items: categories.slice(0, 2) },
            { group: 'CONTENT', items: content.slice(0, 2) },
          ],
      state: 'suggestions',
    };
  }
  return {
    categories: onlyProducts ? { state: 'disabled' } : { items: categories, state: 'ready' },
    content: onlyProducts ? { state: 'disabled' } : { items: content, state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: query === 'Kameninová sada' ? { items: products, total: products.length } : { items: products },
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
      mediaPublicUse: 'ANSWERED',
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
