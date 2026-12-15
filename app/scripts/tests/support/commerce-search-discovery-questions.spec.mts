import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { runDiscoveryQuestions } from '../../integration/support/commerce-search-discovery-questions.mts';
import { axis, red } from './commerce-search-discovery-compatibility.spec.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import { attributionReader, catalog, exactSku, title } from './commerce-search-discovery-retail.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

export const sku = '  NaTiVe-MuG-Cs-001  ';
export const formerSku = 'LEGACY-CUP-7149';
export const gtin = '  4006381333931  ';
export const invalid = 'x'.repeat(201);
export const routes = ['product-searches', 'searches', 'search-suggestions'] as const;
const queries = [
  sku,
  'NATIVEMUGCS001',
  'NATIVE-MUG-CS-1',
  'NATIVF-MUG-CS-001',
  gtin,
  '4006381333948',
  '4006381333932',
  formerSku,
  '   ',
  invalid,
  'zzqvnotfound',
];
export const browseCategory = randomUUID();
export const browseChild = randomUUID();
export const syntheticQuery = 'Kameninová sada';
export const dualVariantId = randomUUID();
export const dualText = { ...title, name: 'Kameninová sada modrá', productId: groupFixture.limitProductIds[1] };
export const dualHit = {
  ...dualText,
  exactTarget: { kind: 'variant', variantId: dualVariantId },
  matches: [...title.matches, ...exactSku.matches],
};
export const gtinVariantId = randomUUID();
export const competitor = {
  matches: [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }],
  name: 'Kameninová sada zelená - držák',
  productId: groupFixture.limitProductIds[3],
};
const yellow = {
  exactTarget: { kind: 'variant', variantId: gtinVariantId },
  matches: [{ code: 'GTIN', historical: false, kind: 'code' }],
  name: 'Kameninová sada žlutá',
  productId: groupFixture.limitProductIds[4],
};
export const rankings = [
  { query: 'GLAZE-RED-671', winner: red },
  { query: '5901234123457', winner: yellow },
];
const locale = 'cs-CZ';
const matrix = (child: string): { category?: string; query?: string; route: string }[] => [
  ...queries.flatMap((query) => routes.map((route) => ({ query, route }))),
  { category: browseCategory, route: routes[0] },
  { category: child, route: routes[0] },
  { category: browseCategory, query: syntheticQuery, route: routes[0] },
  ...['MODRÁ', 'MODRA'].flatMap((query) => routes.map((route) => ({ query, route }))),
  ...rankings.flatMap(({ query }) => routes.map((route) => ({ query, route }))),
];
const attributed = { ...title, matches: [{ code: 'GTIN', historical: false, kind: 'code' }] };
const ready = { items: [], state: 'ready' };
export const productReply = (route: string, items: Schema.JsonObject[], total?: number): Schema.JsonObject => {
  const products = total === undefined ? { items } : { items, total };
  if (route === routes[0]) {
    return { ...products, sort: 'RELEVANCE', state: 'results' };
  }
  if (route === 'searches') {
    return { categories: ready, content: ready, products, state: 'results' };
  }
  return {
    groups: [
      { group: 'PRODUCTS', items },
      { group: 'CATEGORIES', items: [] },
      { group: 'CONTENT', items: [] },
    ],
    state: 'suggestions',
  };
};
const answer = (route: string, query: string | undefined): Schema.JsonObject => {
  if (query === '   ') {
    return { state: 'empty_query' };
  }
  const items = [];
  if (query === undefined) {
    items.push({ ...title, matches: [] });
  }
  if (query === sku) {
    items.push(exactSku);
  }
  if (query === formerSku) {
    items.push({ ...title, matches: [{ code: 'SKU', historical: true, kind: 'code' }] });
  }
  if (query === gtin) {
    items.push(attributed);
  }
  if (query === 'MODRÁ' || query === 'MODRA') {
    items.push(query === 'MODRÁ' ? dualHit : dualText);
  }
  const rank = rankings.find((entry) => entry.query === query);
  if (rank !== undefined) {
    items.push(rank.winner, competitor);
  }
  return productReply(route, items, items.length);
};
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
export const observeQuestions = Effect.fnUntraced(function* observeQuestions(
  projectionRevision: string,
  change: (
    route: string,
    query: string | undefined,
    reply: Reply,
    correlation: string,
    category: string | undefined,
  ) => Reply,
  child: string = browseChild,
  refused?: 'before' | 'after',
) {
  const remaining = matrix(child);
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe('Bearer offline-category-bearer');
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const correlation = request.headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(correlation)).toBe(true);
      expect(seen.has(correlation)).toBe(false);
      seen.add(correlation);
      const payload = yield* Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => Effect.succeed(decode(new TextDecoder().decode(encoded.body)))),
        Match.orElse(() => Effect.die('Expected JSON question')),
      );
      const filters = JSON.stringify(payload['filters']);
      const index = remaining.findIndex(
        ({ category, query, route }) =>
          url.href === `${groupFixture.d24BaseUrl}/storefront/v1/${route}` &&
          query === payload['query'] &&
          (category === undefined || filters === JSON.stringify({ categoryIds: [category] })),
      );
      const question = remaining[index];
      if (question === undefined) {
        return yield* Effect.die('Unexpected or repeated D24 question');
      }
      if (
        seen.size > 36 ||
        rankings.some(({ query }) => query === question.query) ||
        question.query === 'MODRÁ' ||
        question.query === 'MODRA'
      ) {
        expect(seen.size).toBeGreaterThan(36);
        expect(index).toBe(0);
      }
      remaining.splice(index, 1);
      const { category, query, route } = question;
      const expected = category === undefined ? { locale } : { filters: { categoryIds: [category] }, locale };
      expect(payload).toStrictEqual(query === undefined ? expected : { ...expected, query });
      const id = randomUUID();
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': id });
      if (query === invalid) {
        headers.set('content-type', 'application/problem+json; charset=utf-8');
      }
      const body =
        query === invalid ? yield* makeStorefrontProblem({ code: 'REQUEST_INVALID' }, id) : answer(route, query);
      const response = { body, headers, status: query === invalid ? 400 : 200 };
      const reply = change(route, query, response, correlation, category);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  const tenantId = randomUUID();
  const checks: number[] = [];
  const admin = attributionReader((params) => {
    checks.push(seen.size);
    expect(params).toContain(projectionRevision);
    expect(params).toContain(catalog.permitted);
    expect(params).toContain(
      `display/${tenantId}/commerce.catalog/commerce.catalog.variant/${catalog.permittedVariant}`,
    );
    expect(params).toContain(`1/v/1/${catalog.permittedVariant}`);
    expect(params).toContain('sku');
    expect(params).toContain('historical');
    expect(params).toContain(formerSku);
    return refused !== (seen.size === 0 ? 'before' : 'after');
  });
  const input = {
    ...groupFixture,
    admin,
    browseCategory,
    browseChild: child,
    dualVariantId,
    gtinVariantId,
    legalEntityId: randomUUID(),
    marketId: randomUUID(),
    projectionRevision,
    redVariantId: axis.redVariantId,
    storefrontAppId: randomUUID(),
    tenantId,
  };
  const proof = yield* runDiscoveryQuestions(input).pipe(Effect.provideService(HttpClient.HttpClient, client));
  expect(remaining).toStrictEqual([]);
  expect(checks).toStrictEqual([0, 48]);
  return proof;
});

export const questionObservations = (projectionRevision: string) =>
  observeQuestions(projectionRevision, (_route, _query, reply) => reply);
