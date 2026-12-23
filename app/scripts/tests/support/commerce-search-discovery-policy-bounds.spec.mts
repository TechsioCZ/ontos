import { randomBytes, randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { offlineLink } from './commerce-search-discovery-retail.spec.mts';
import { axis, broad } from './commerce-search-discovery-compatibility.spec.mts';
import { rankingProductIds, groupFixture, limitHits } from './commerce-search-discovery-groups.spec.mts';
import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';

const listingRoute = 'product-searches';
const maximumQuery = { locale: 'cs-CZ', query: 'Zinkovník' };
export const maximumProductIds = Array.from({ length: 14 }, () => randomUUID());
const titles = maximumProductIds.map((productId, index) => ({
  link: offlineLink,
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
  name: `Zinkovník ${101 + index}`,
  productId,
}));
const query = { locale: 'cs-CZ', query: 'Kameninová sada' };
const { categories, content, products } = limitHits;
const ranked = products.toSorted((left, right) => {
  if (left.name === right.name) {
    return 0;
  }
  return left.name < right.name ? -1 : 1;
});
const description = (name: string, productId: string) => ({
  link: offlineLink,
  matches: [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }],
  name,
  productId,
});
const descriptions = [
  ...ranked
    .filter(({ productId }) => productId !== groupFixture.limitProductIds[5])
    .map(({ name, productId }) => description(name, productId)),
  description('Potah desky', rankingProductIds[4]),
  description('Potah na stůl', rankingProductIds[3]),
  description('Potah stoku', rankingProductIds[5]),
  description('Potah stolu', rankingProductIds[0]),
  description('Potah stolu bílý', rankingProductIds[2]),
  description('Potah stolu bílý', rankingProductIds[1]),
];
const listing = (sort: 'TITLE_ASC' | 'TITLE_DESC', order: readonly number[]) => ({
  items: order.map((index) => products[index]),
  sort,
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: 6,
});
export const boundsReplies = (mode: 'default' | 'maximum') => {
  const eligible = mode === 'default' ? [...titles, ...descriptions] : [...descriptions, ...titles];
  return [
    listing('TITLE_ASC', [0, 2, 5, 1, 3, 4]),
    listing('TITLE_DESC', [4, 3, 1, 5, 2, 0]),
    {
      categories: { items: categories, state: 'ready' },
      content: { items: content, state: 'ready' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items: ranked, total: 6 },
      state: 'results',
    },
    {
      groups: [
        { group: 'PRODUCTS', items: ranked.slice(0, mode === 'default' ? 5 : 6) },
        { group: 'CATEGORIES', items: categories.slice(0, mode === 'default' ? 2 : 3) },
        { group: 'CONTENT', items: content.slice(0, mode === 'default' ? 2 : 3) },
      ],
      state: 'suggestions',
    },
    {
      items: eligible.slice(0, 24),
      nextCursor: `v1.test.${randomBytes(12).toString('base64url')}.${randomBytes(32).toString('base64url')}`,
      sort: 'RELEVANCE',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: 25,
    },
    { items: eligible.slice(24), sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 25 },
    {
      groups: [
        { group: 'PRODUCTS', items: eligible.slice(0, mode === 'default' ? 5 : 24) },
        { group: 'CATEGORIES', items: [] },
        { group: 'CONTENT', items: [] },
      ],
      state: 'suggestions',
    },
    {
      items: mode === 'default' ? [] : [broad],
      sort: 'RELEVANCE',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: mode === 'default' ? 0 : 1,
    },
  ] as const;
};

const requestsFor = (cursor: string) =>
  [
    [listingRoute, { ...query, sort: 'TITLE_ASC' }],
    [listingRoute, { ...query, sort: 'TITLE_DESC' }],
    ['searches', query],
    ['search-suggestions', query],
    [listingRoute, { ...maximumQuery, limit: 24 }],
    [listingRoute, { ...maximumQuery, cursor, limit: 24 }],
    ['search-suggestions', maximumQuery],
    [
      listingRoute,
      {
        filters: {
          attributes: [{ attributeId: axis.attributeId, values: [{ kind: 'controlled', valueId: axis.blueId }] }],
        },
        locale: 'cs-CZ',
        query: 'GLAZE-RED-671',
      },
    ],
  ] as const;
export const policyBoundsClient = (
  mode: 'default' | 'maximum',
  override?: { at: number; body: object; vary?: string },
  calls: string[] = [],
  replies = boundsReplies(mode),
) => {
  const requests = requestsFor(replies[4].nextCursor);
  return HttpClient.make((request, url) => {
    const index = calls.length;
    const expected = requests[index];
    if (expected === undefined) {
      return Effect.die('Unexpected policy bounds request');
    }
    const [route, payload] = expected;
    calls.push(route);
    expect(url.href).toBe(`${groupFixture.d24BaseUrl}/storefront/v1/${route}`);
    expect(request.method).toBe('POST');
    expect(request.headers['authorization']).toBe(`Bearer ${Redacted.value(groupFixture.bearer)}`);
    expect(request.headers['ontos-channel']).toBe('B2C');
    expect(request.headers['ontos-customer-session']).toBeUndefined();
    expect(request.headers['cookie']).toBeUndefined();
    expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(request.headers['x-correlation-id'])).toBe(true);
    const text = Match.value(request.body).pipe(
      Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
      Match.orElse(() => ''),
    );
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(text)).toStrictEqual(payload);
    const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
    if (override?.at === index && override.vary !== undefined) {
      headers.set('vary', override.vary);
    }
    const body = override?.at === index ? override.body : replies[index];
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { headers })));
  });
};
