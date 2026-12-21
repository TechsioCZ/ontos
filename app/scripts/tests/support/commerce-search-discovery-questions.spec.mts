import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';
import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { DiscoveryMaximumActivation } from '../../integration/support/commerce-search-discovery-configuration.mts';
import {
  isDiscoveryQuestionScope,
  runDiscoveryQuestions,
} from '../../integration/support/commerce-search-discovery-questions.mts';
import { axis, red } from './commerce-search-discovery-compatibility.spec.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import { attributionReader, catalog, exactSku, title, offlineLink } from './commerce-search-discovery-retail.spec.mts';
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
  link: offlineLink,
  matches: [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }],
  name: 'Kameninová sada zelená - držák',
  productId: groupFixture.limitProductIds[3],
};
const yellow = {
  exactTarget: { kind: 'variant', variantId: gtinVariantId },
  link: offlineLink,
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
  ...['Redakčníkartotéka', 'ARCHIVEX92741', 'zirkonelka'].flatMap((query) =>
    routes.slice(1).map((route) => ({ query, route })),
  ),
];
const attributed = { ...title, matches: [{ code: 'GTIN', historical: false, kind: 'code' }] };
const ready = { items: [], state: 'ready' };
export const productReply = (route: string, items: Schema.JsonObject[], total?: number): Schema.JsonObject => {
  const products = total === undefined ? { items } : { items, total };
  if (route === routes[0]) {
    return { ...products, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' };
  }
  if (route === 'searches') {
    return {
      categories: ready,
      content: ready,
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products,
      state: 'results',
    };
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
export const browseFacets = (child: string, rootCount = 1, childCount = 1) => ({
  items: [
    {
      key: { kind: 'category' },
      kind: 'values',
      values: [
        { count: rootCount, value: { categoryId: browseCategory, kind: 'category' } },
        { count: childCount, value: { categoryId: child, kind: 'category' } },
      ],
    },
  ],
  state: 'ready',
});
const answer = (route: string, query: string | undefined, child: string): Schema.JsonObject => {
  if (query === '   ') {
    return { state: 'empty_query' };
  }
  const items = [];
  if (query === undefined) {
    return {
      facets: browseFacets(child),
      items: [{ ...title, matches: [] }],
      sort: 'RELEVANCE',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: 1,
    };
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
interface QuestionHost {
  readonly composition: { readonly revision: string };
  readonly tenants: {
    readonly first: Pick<
      Parameters<typeof runDiscoveryQuestions>[0],
      'tenantId' | 'marketId' | 'legalEntityId' | 'storefrontAppId'
    >;
  };
}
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
  host?: QuestionHost,
  maximumProof?: DiscoveryMaximumActivation,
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
      expect(payload).toStrictEqual(query === undefined ? { ...expected, facets: true } : { ...expected, query });
      const id = randomUUID();
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': id });
      if (query === invalid) {
        headers.set('content-type', 'application/problem+json; charset=utf-8');
      }
      const body =
        query === invalid ? yield* makeStorefrontProblem({ code: 'REQUEST_INVALID' }, id) : answer(route, query, child);
      const response = { body, headers, status: query === invalid ? 400 : 200 };
      const reply = change(route, query, response, correlation, category);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  const tenantId = host?.tenants.first.tenantId ?? randomUUID();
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
    compositionRevision: host?.composition.revision ?? randomUUID(),
    draftRevisionId: groupFixture.content.draftRevisionId,
    dualVariantId,
    gtinVariantId,
    legalEntityId: host?.tenants.first.legalEntityId ?? randomUUID(),
    marketId: host?.tenants.first.marketId ?? randomUUID(),
    projectionRevision,
    redVariantId: axis.redVariantId,
    storefrontAppId: host?.tenants.first.storefrontAppId ?? randomUUID(),
    tenantId,
  };
  const { questionsProof: proof } = yield* runDiscoveryQuestions(input, maximumProof).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
  );
  expect(remaining).toStrictEqual([]);
  expect(checks).toStrictEqual([0, 48]);
  expect(isDiscoveryQuestionScope(proof, input, maximumProof)).toBe(true);
  for (const field of [
    'tenantId',
    'legalEntityId',
    'marketId',
    'storefrontAppId',
    'compositionRevision',
    'draftRevisionId',
  ]) {
    expect(isDiscoveryQuestionScope(proof, { ...input, [field]: randomUUID() }, maximumProof)).toBe(false);
  }
  if (maximumProof !== undefined) {
    expect(isDiscoveryQuestionScope(proof, input)).toBe(false);
    expect(isDiscoveryQuestionScope(proof, input, { ...maximumProof })).toBe(false);
  }
  return proof;
});

export const questionObservations = (
  projectionRevision: string,
  host?: QuestionHost,
  maximumProof?: DiscoveryMaximumActivation,
) => observeQuestions(projectionRevision, (_route, _query, reply) => reply, browseChild, undefined, host, maximumProof);
