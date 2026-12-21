import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';
import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { catalog, offlineLink } from './commerce-search-discovery-retail.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

export const lossInput = {
  bearer: Redacted.make('offline-storefront'),
  catalog,
  d24BaseUrl: 'https://edge.invalid/edge-api',
  projectionRevision: `${randomUUID()}:2:4:0`,
};
const routes = ['product-searches', 'searches', 'search-suggestions'];
const products = {
  items: [
    {
      exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
      link: offlineLink,
      matches: [{ code: 'SKU', historical: false, kind: 'code' }],
      name: 'Horní hrnek - viditelný',
      productId: catalog.permitted,
    },
  ],
  total: 1,
};
const ready = { items: [], state: 'ready' };
const answers: readonly Schema.JsonObject[] = [
  { ...products, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' },
  { categories: ready, content: ready, groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'], products, state: 'results' },
  {
    groups: [
      { group: 'PRODUCTS', items: products.items },
      { group: 'CATEGORIES', items: [] },
      { group: 'CONTENT', items: [] },
    ],
    state: 'suggestions',
  },
];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
export const lossClient = (
  statuses: readonly (200 | 503)[],
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
) => {
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = seen.size;
      const route = index % routes.length;
      const status = statuses[Math.floor(index / routes.length)];
      const answer = answers[route];
      if (status === undefined || answer === undefined) {
        return yield* Effect.die('Unexpected discovery loss request');
      }
      expect(url.href).toBe(`${lossInput.d24BaseUrl}/storefront/v1/${routes[route]}`);
      expect(request.method).toBe('POST');
      const { headers } = request;
      expect(headers['authorization']).toBe('Bearer offline-storefront');
      expect(headers['ontos-channel']).toBe('B2C');
      expect(headers['content-type']).toBe('application/json');
      expect(headers['ontos-customer-session']).toBeUndefined();
      expect(headers['cookie']).toBeUndefined();
      const id = headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      const payload = Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => decode(new TextDecoder().decode(encoded.body))),
        Match.orElse(() => null),
      );
      expect(payload).toStrictEqual({ locale: 'cs-CZ', query: 'NATIVE-MUG-CS-001' });
      const correlation = randomUUID();
      const responseHeaders = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': correlation });
      if (status === 503) {
        responseHeaders.set('content-type', 'application/problem+json; charset=utf-8');
      }
      const body = status === 200 ? answer : yield* makeStorefrontProblem({ code: 'SEARCH_UNAVAILABLE' }, correlation);
      const reply = change(index, { body, headers: responseHeaders, status });
      return HttpClientResponse.fromWeb(request, Response.json(reply.body, reply));
    }),
  );
  return { client, count: () => seen.size };
};
