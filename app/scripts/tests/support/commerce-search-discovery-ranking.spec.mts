import { randomUUID } from 'node:crypto';

import { Effect, Layer, Match, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';
import { discoveryOwnerActionLayer } from '../../integration/support/commerce-search-discovery-owner-facts.mts';
import { verifyDiscoveryRanking } from '../../integration/support/commerce-search-discovery-ranking.mts';
import { offlineLink } from './commerce-search-discovery-retail.spec.mts';
import { groupFixture, rankingProductIds } from './commerce-search-discovery-groups.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

import { secondRelevance } from './commerce-search-discovery-tenants.spec.mts';

const hit = (productId: string, name: string, ...mechanisms: string[]) => ({
  link: offlineLink,
  matches: mechanisms.map((mechanism) => ({ field: 'PRODUCT_TITLE', kind: 'text', mechanism })),
  name,
  productId,
});
const exact = hit(rankingProductIds[0], 'Potah stolu', 'EXACT_TITLE');
const first = hit(rankingProductIds[2], 'Potah stolu bílý', 'DIRECT');
const second = hit(rankingProductIds[1], 'Potah stolu bílý', 'DIRECT');
const morphology = hit(rankingProductIds[3], 'Potah na stůl', 'DIRECT', 'MORPHOLOGY');
const synonym = hit(rankingProductIds[4], 'Potah desky', 'DIRECT', 'SYNONYM');
const typo = hit(rankingProductIds[5], 'Potah stoku', 'DIRECT', 'TYPO');
export const relevance = [exact, first, second, morphology, synonym, typo] as const;
const query = { locale: 'cs-CZ', query: 'Potah stolu' };
const products = (items: readonly (typeof exact)[], sort?: string) => ({
  body: { items: [...items], sort: sort ?? 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 6 },
  payload: sort === undefined ? query : { ...query, sort },
  route: 'product-searches',
});
const ascending = [synonym, morphology, typo, exact, first, second];
const descending = [first, second, exact, typo, morphology, synonym];
const configured = { ...products(ascending, 'TITLE_ASC'), payload: query };
const questions: { body: Reply['body']; payload: Schema.JsonObject; route: string }[] = [
  products(relevance),
  {
    body: {
      categories: { state: 'disabled' },
      content: { state: 'disabled' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items: [...relevance], total: 6 },
      state: 'results',
    },
    payload: query,
    route: 'searches',
  },
  {
    body: { groups: [{ group: 'PRODUCTS', items: [exact] }], state: 'suggestions' },
    payload: query,
    route: 'search-suggestions',
  },
  products(ascending, 'TITLE_ASC'),
  products(descending, 'TITLE_DESC'),
  products(relevance),
  configured,
  products(relevance, 'RELEVANCE'),
  products(descending, 'TITLE_DESC'),
  configured,
  secondRelevance,
  products(relevance),
];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
type Input = Omit<Parameters<typeof verifyDiscoveryRanking>[0], 'bearer' | 'd24BaseUrl'>;
export const runRanking = Effect.fnUntraced(function* runRanking(
  input: Input,
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
) {
  const seen = new Set<string>();
  const { storefrontAppId } = input.rankingConfiguration;
  const target = { kind: 'STOREFRONT', storefrontAppId };
  const actions = (['TITLE_ASC', 'RELEVANCE'] as const).flatMap((defaultSort, index) => {
    const revisionId = randomUUID();
    const validationId = randomUUID();
    const expectedGeneration = 3 + index;
    const options = {
      autocompleteLimits: { categories: 0, content: 0, products: 1 },
      defaultSort,
      fullSearch: { categories: false, content: false },
      priceAvailabilityPolicy: 'PRODUCT_LEVEL',
      variantPolicy: 'BROAD_PRODUCT',
    };
    return [
      {
        action: 'save-storefront-search-configuration-draft',
        body: { expectedDraftVersion: 5 + index, options: [{ ...target, options }], target },
        reply: { draftVersion: 6 + index, revisionId },
      },
      {
        action: 'validate-storefront-search-configuration',
        body: { expectedGeneration, revisionId, target },
        reply: {
          observedGeneration: expectedGeneration,
          outcome: 'READY',
          problems: [],
          revisionId,
          validationId,
          warnings: [],
        },
      },
      {
        action: 'activate-storefront-search-configuration',
        body: { expectedGeneration, operation: { kind: 'ACTIVATE', revisionId, validationId }, storefrontAppId },
        reply: { activationId: randomUUID(), generation: expectedGeneration + 1, revisionId },
      },
    ];
  });
  const provideFetch = Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
    const request = new Request(url, init);
    const next = actions.shift();
    if (!next) {
      throw new Error('Unexpected ranking policy request');
    }
    expect(request.url).toBe(`https://fixture.invalid/commerce-search-api/commerce-search/actions/${next.action}`);
    expect(decode(await request.text())).toStrictEqual(next.body);
    return Response.json(next.reply);
  });
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = seen.size;
      const expectedBeforeRestore = index < 11 ? 3 : 0;
      expect(actions.length).toBe(index < 6 ? 6 : expectedBeforeRestore);
      const question = questions[index];
      if (!question) {
        return yield* Effect.die('Repeated ranking question');
      }
      const { body, route } = question;
      expect(url.href).toBe(`https://storefront.invalid/storefront/v1/${route}`);
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe(
        index === 10 ? 'Bearer offline-second-bearer' : 'Bearer offline-category-bearer',
      );
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const id = request.headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      const payload = yield* Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => Effect.succeed(decode(new TextDecoder().decode(encoded.body)))),
        Match.orElse(() => Effect.die('Expected JSON ranking question')),
      );
      expect(payload).toStrictEqual(question.payload);
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
      const reply = change(index, {
        body,
        headers,
        status: 200,
      });
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  const provide = Effect.provideService(HttpClient.HttpClient, client);
  const proof = yield* verifyDiscoveryRanking({
    ...input,
    bearer: groupFixture.bearer,
    d24BaseUrl: groupFixture.d24BaseUrl,
  }).pipe(provide, Effect.provideContext(yield* Layer.build(discoveryOwnerActionLayer)), provideFetch);
  expect(seen.size).toBe(questions.length);
  return proof;
});
