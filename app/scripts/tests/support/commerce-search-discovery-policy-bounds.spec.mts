import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { groupFixture, limitHits } from './commerce-search-discovery-groups.spec.mts';

const query = { locale: 'cs-CZ', query: 'Kameninová sada' };
const { categories, content, products } = limitHits;
const ranked = products.toSorted((left, right) => {
  if (left.name === right.name) {
    return 0;
  }
  return left.name < right.name ? -1 : 1;
});
const listing = (sort: 'TITLE_ASC' | 'TITLE_DESC', order: readonly number[]) => ({
  items: order.map((index) => products[index]),
  sort,
  state: 'results',
  total: 6,
});
export const boundsReplies = (mode: 'default' | 'maximum') =>
  [
    listing('TITLE_ASC', [0, 2, 5, 1, 3, 4]),
    listing('TITLE_DESC', [4, 3, 1, 5, 2, 0]),
    {
      categories: { items: categories, state: 'ready' },
      content: { items: content, state: 'ready' },
      products: { items: ranked, total: 6 },
      state: 'results',
    },
    {
      groups: [
        { group: 'PRODUCTS', items: ranked.slice(0, mode === 'default' ? 5 : 6) },
        { group: 'CATEGORIES', items: categories.slice(0, 2) },
        { group: 'CONTENT', items: content.slice(0, 2) },
      ],
      state: 'suggestions',
    },
  ] as const;

const requests = [
  ['product-searches', { ...query, sort: 'TITLE_ASC' }],
  ['product-searches', { ...query, sort: 'TITLE_DESC' }],
  ['searches', query],
  ['search-suggestions', query],
] as const;
export const policyBoundsClient = (
  mode: 'default' | 'maximum',
  override?: { at: number; body: object },
  calls: string[] = [],
) => {
  const replies = boundsReplies(mode);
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
    const body = override?.at === index ? override.body : replies[index];
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { headers })));
  });
};
