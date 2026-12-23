import { randomUUID } from 'node:crypto';
import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';
import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  discoveryExpectedFacts,
  discoveryOfferedSorts,
} from '../../integration/support/commerce-search-discovery-expected.mts';
import { startDiscoveryTenants } from '../../integration/support/commerce-search-discovery-tenants.mts';
import { storefrontAppId } from './commerce-search-discovery-configuration.spec.mts';
import { groupFixture, limitHits } from './commerce-search-discovery-groups.spec.mts';
import { exactSku, retailMarketId, title } from './commerce-search-discovery-retail.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

const scope = (marketId: string) => ({
  clientId: randomUUID(),
  legalEntityId: randomUUID(),
  marketId,
  storefrontAppId,
  storefrontRegistrationId: randomUUID(),
  tenantId: randomUUID(),
});
export const tenants = {
  first: { ...scope(retailMarketId), deniedProductId: randomUUID(), deniedVariantId: randomUUID() },
  second: {
    ...scope(randomUUID()),
    englishProjectionRevision: `${randomUUID()}:2:4:0`,
    productIds: [randomUUID(), randomUUID()] as const,
    projectionRevision: `${randomUUID()}:2:4:0`,
    variantIds: [randomUUID(), randomUUID()] as const,
  },
};
const { productIds, variantIds } = tenants.second;
const amber = { ...title, name: 'Kameninová sada jantarová - hrnek', productId: productIds[0] };
const copper = { ...title, name: 'Kameninová sada měděná', productId: productIds[1] };
const yellow = { ...title, name: 'Stoneware set yellow - phone', productId: groupFixture.limitProductIds[4] };
const englishAmber = { ...amber, name: 'Stoneware set yellow amber mug' };
const golden = { ...yellow, matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'SYNONYM' }] };
const sku = { locale: 'cs-CZ', query: discoveryExpectedFacts['guest-czech-mug'][1].intent.permittedSku };
const set = { limit: 1, locale: 'cs-CZ', query: 'Kameninová sada', sort: 'TITLE_ASC' };
const result = (...items: Schema.JsonObject[]) => ({
  items,
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: items.length,
});
const codes = [
  result(exactSku),
  result({
    ...exactSku,
    ...amber,
    exactTarget: { kind: 'variant', variantId: variantIds[0] },
    matches: exactSku.matches,
  }),
] as const;
const cursor = () => `v1.fixture.0123456789abcdef.${randomUUID()}`;
const pair = (payload: Schema.JsonObject, first: Schema.JsonObject, second: Schema.JsonObject) => [
  { body: first, payload },
  { body: second, payload },
];
const en = (query: string, first?: Schema.JsonObject, second?: Schema.JsonObject) =>
  pair({ locale: 'en-US', query }, first ? result(first) : result(), second ? result(second) : result());
const page = (items: Schema.JsonObject[], total: number) => ({
  items,
  sort: 'TITLE_ASC',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total,
});
const phase = (active: boolean) => {
  const a = cursor();
  const b = cursor();
  return [
    ...pair(sku, ...codes),
    ...en('yellow', yellow, englishAmber),
    ...en('golden', active ? golden : undefined),
    ...en('phone', yellow),
    ...en('amber', undefined, englishAmber),
    ...pair(sku, ...codes),
    ...pair(set, { ...page(limitHits.products.slice(0, 1), 6), nextCursor: a }, { ...page([amber], 2), nextCursor: b }),
    { body: null, payload: { ...set, cursor: b } },
    { body: null, payload: { ...set, cursor: a } },
    { body: { ...page(limitHits.products.slice(2, 3), 6), nextCursor: cursor() }, payload: { ...set, cursor: a } },
    { body: page([copper], 2), payload: { ...set, cursor: b } },
  ];
};
const guest = [
  ...pair({ locale: 'cs-CZ', query: 'hrnek' }, result(title), result(amber)),
  ...en('mug', { ...title, name: 'Highland mug - visible' }, englishAmber),
  ...pair({ locale: 'cs-CZ', query: 'skrytý' }, result(), result()),
  ...pair({ locale: 'cs-CZ', query: 'soukromý' }, result(), result()),
  ...en('hidden'),
  ...en('private'),
];
const payload = { locale: set.locale, query: set.query };
const items = [amber, copper];
export const secondRelevance = { body: result(...items), payload, route: 'product-searches' };
const groups = [
  {
    body: {
      categories: { items: [], state: 'ready' },
      content: { state: 'disabled' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items, total: 2 },
      state: 'results',
    },
    payload,
  },
  {
    body: {
      groups: [
        { group: 'PRODUCTS', items },
        { group: 'CATEGORIES', items: [] },
      ],
      state: 'suggestions',
    },
    payload,
  },
] as const;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
type Input = Omit<
  Parameters<typeof startDiscoveryTenants>[0],
  'bearer' | 'secondBearer' | 'd24BaseUrl' | 'observeGuestVisibility'
> &
  Parameters<Effect.Success<ReturnType<typeof startDiscoveryTenants>>>[0];
export const runTenants = Effect.fnUntraced(function* runTenants(
  input: Input,
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
  secondBearer: Redacted.Redacted = Redacted.make('offline-second-bearer'),
  observe?: (index: number) => Effect.Effect<readonly [string, string], Error>,
) {
  const questions = [...phase(false), ...phase(true), ...guest, ...groups];
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = seen.size;
      const question = questions[index];
      if (question === undefined) {
        return yield* Effect.die('Unexpected tenant question');
      }
      const route = ['searches', 'search-suggestions'][index - 48] ?? 'product-searches';
      expect(url.href).toBe(`https://storefront.invalid/storefront/v1/${route}`);
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe(
        index < 48 && index % 2 === 0 ? 'Bearer offline-category-bearer' : 'Bearer offline-second-bearer',
      );
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const id = request.headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      const raw = Match.value(request.body).pipe(
        Match.tag('Uint8Array', (value) => new TextDecoder().decode(value.body)),
        Match.orElse(() => ''),
      );
      expect(decode(raw)).toStrictEqual(question.payload);
      const correlation = randomUUID();
      const refusal = question.body === null;
      const headers = new Headers({
        'cache-control': 'no-store',
        'content-type': refusal ? 'application/problem+json' : 'application/json',
        'x-correlation-id': correlation,
      });
      const body = question.body ?? (yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, correlation));
      const reply = change(index, { body, headers, status: refusal ? 409 : 200 });
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  const provide = Effect.provideService(HttpClient.HttpClient, client);
  const { configurationProof, productsOnlyProof, ...start } = input;
  const epochs = [randomUUID(), randomUUID()] as const;
  let observations = 0;
  const observeGuestVisibility = Effect.suspend(() => {
    expect(seen.size).toBe([36, 50][observations]);
    const index = observations;
    observations += 1;
    return observe ? observe(index) : Effect.succeed(epochs);
  });
  const finish = yield* startDiscoveryTenants({
    ...start,
    bearer: groupFixture.bearer,
    d24BaseUrl: groupFixture.d24BaseUrl,
    observeGuestVisibility,
    secondBearer,
  }).pipe(provide);
  expect(seen.size).toBe(18);
  const proof = yield* finish({ configurationProof, productsOnlyProof }).pipe(provide);
  expect(seen.size).toBe(50);
  expect(observations).toBe(2);
  expect(yield* Effect.isFailure(finish({ configurationProof, productsOnlyProof }).pipe(provide))).toBe(true);
  expect(seen.size).toBe(50);
  expect(observations).toBe(2);
  return proof;
});
