import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { verifyDiscoveryRanking } from '../../integration/support/commerce-search-discovery-ranking.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

export const rankingProductIds = [
  '11111111-1111-4111-8111-111111111110',
  '11111111-1111-4111-8111-111111111112',
  '11111111-1111-4111-8111-111111111111',
  '11111111-1111-4111-8111-111111111113',
  '11111111-1111-4111-8111-111111111114',
  '11111111-1111-4111-8111-111111111115',
] as const;
const hit = (productId: string, name: string, ...mechanisms: string[]) => ({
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
  body: { items: [...items], sort: sort ?? 'RELEVANCE', state: 'results', total: 6 },
  payload: sort === undefined ? query : { ...query, sort },
  route: 'product-searches',
});
const questions: { body: Reply['body']; payload: Schema.JsonObject; route: string }[] = [
  products(relevance),
  {
    body: {
      categories: { state: 'disabled' },
      content: { state: 'disabled' },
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
  products([synonym, morphology, typo, exact, first, second], 'TITLE_ASC'),
  products([first, second, exact, typo, morphology, synonym], 'TITLE_DESC'),
  products(relevance),
];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
type Input = Omit<Parameters<typeof verifyDiscoveryRanking>[0], 'bearer' | 'd24BaseUrl'>;
export const runRanking = Effect.fnUntraced(function* runRanking(
  input: Input,
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
) {
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = seen.size;
      const question = questions[index];
      if (!question) {
        return yield* Effect.die('Repeated ranking question');
      }
      const { body, route } = question;
      expect(url.href).toBe(`https://storefront.invalid/storefront/v1/${route}`);
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe('Bearer offline-category-bearer');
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
  }).pipe(provide);
  expect(seen.size).toBe(questions.length);
  return proof;
});
