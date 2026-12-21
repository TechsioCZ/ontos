import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';
import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { startDiscoveryCompatibility } from '../../integration/support/commerce-search-discovery-compatibility.mts';
import type { DiscoveryConfigurationProof } from '../../integration/support/commerce-search-discovery-configuration.mts';
import type { DiscoveryAxis } from '../../integration/support/commerce-search-discovery-expected.mts';
import { offlineLink } from './commerce-search-discovery-retail.spec.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

export const axis: DiscoveryAxis = {
  attributeId: randomUUID(),
  blueId: randomUUID(),
  blueVariantId: randomUUID(),
  capacityAttributeId: randomUUID(),
  foreignUnitId: randomUUID(),
  largeId: randomUUID(),
  productId: groupFixture.limitProductIds[5],
  redId: randomUUID(),
  redVariantId: randomUUID(),
  sizeAttributeId: randomUUID(),
  smallId: randomUUID(),
  unitId: randomUUID(),
};
const question = (valueId: string) => ({
  filters: { attributes: [{ attributeId: axis.attributeId, values: [{ kind: 'controlled', valueId }] }] },
  locale: 'cs-CZ',
});
const query = 'GLAZE-RED-671';
const questions = [question(axis.blueId), { ...question(axis.redId), query }, { ...question(axis.blueId), query }];
export const browse = { link: offlineLink, matches: [], name: 'Kameninová sada červená', productId: axis.productId };
export const broad = { ...browse, matches: [{ code: 'SKU', historical: false, kind: 'code' }] };
export const red = { ...broad, exactTarget: { kind: 'variant', variantId: axis.redVariantId } };
const controlled = (valueId: string) => ({ kind: 'controlled', valueId });
const filter = (attributeId: string, ids: string[]) => ({ attributeId, values: ids.map(controlled) });
export const group = (attributeId: string, ...ids: string[]) => ({
  key: { attributeId, kind: 'attribute' },
  kind: 'values',
  values: ids.map((id) => ({ count: 1, value: controlled(id) })),
});
const { attributeId, blueId, largeId, redId, sizeAttributeId, smallId } = axis;
const { capacityAttributeId, foreignUnitId, unitId } = axis;
const key = { attributeId: capacityAttributeId, kind: 'attribute' };
const measurement = (amount: string) => ({ amount, kind: 'measurement', unitId });
export const terms = (...amounts: string[]) => ({
  key,
  kind: 'values',
  values: amounts.map((amount) => ({ count: 1, value: measurement(amount) })),
});
export const bounds = (min: string, max: string) => ({ key, kind: 'range', max, min, unitId });
const range = (min: string, max: string, unit: string = unitId) => ({
  attributeId: capacityAttributeId,
  range: { max, min, unitId: unit },
});
const both = filter(attributeId, [redId, blueId]);
const onlyRed = filter(attributeId, [redId]);
const large = filter(sizeAttributeId, [largeId]);
const colors = group(attributeId, redId, blueId);
const sizes = group(sizeAttributeId, smallId, largeId);
const blue = group(attributeId, blueId);
const redGroup = group(attributeId, redId);
const small = group(sizeAttributeId, smallId);
const largeGroup = group(sizeAttributeId, largeId);
const full = bounds('250', '350');
const lower = bounds('250', '250');
const upper = bounds('350', '350');
const high = range('300', '350');
const faceted = (attributes: Schema.Json[], items: (typeof browse)[], groups: Schema.Json[]) => ({
  extra: { facets: { items: groups, state: 'ready' } },
  items,
  payload: { facets: true, filters: { attributes }, locale: 'cs-CZ' },
});
const phase = (crossVariant: (typeof broad)[]) => [
  ...[[browse], [red], crossVariant].map((items, index) => ({ extra: {}, items, payload: questions[index] })),
  faceted([both], [browse], [colors, sizes, terms('250', '350'), full]),
  faceted([onlyRed, filter(sizeAttributeId, [smallId])], [browse], [redGroup, small, terms('250'), lower]),
  faceted([filter(attributeId, [blueId]), large], [browse], [blue, largeGroup, terms('350'), upper]),
  faceted([onlyRed, large], [], [blue, small]),
  faceted([both, large], [browse], [blue, sizes, terms('350'), upper]),
  faceted([high], [browse], [blue, largeGroup, terms('350'), full]),
  faceted([onlyRed, high], [], [blue, lower]),
  faceted(
    [{ attributeId: capacityAttributeId, values: [measurement('250')] }],
    [browse],
    [redGroup, small, terms('250', '350'), lower],
  ),
  faceted([range('400', '500')], [], [full]),
  {
    payload: { facets: true, filters: { attributes: [range('300', '350', foreignUnitId)] }, locale: 'cs-CZ' },
    unavailable: true,
  },
];
const answers = [...phase([]), ...phase([broad])];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
type Input = Omit<Parameters<typeof startDiscoveryCompatibility>[0], 'bearer' | 'd24BaseUrl'> & {
  readonly configurationProof: DiscoveryConfigurationProof;
};
export const runCompatibility = Effect.fnUntraced(function* runCompatibility(
  input: Input,
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
) {
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      expect(url.href).toBe('https://storefront.invalid/storefront/v1/product-searches');
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe('Bearer offline-category-bearer');
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const id = request.headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      const index = seen.size;
      seen.add(id);
      const payload = yield* Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => Effect.succeed(decode(new TextDecoder().decode(encoded.body)))),
        Match.orElse(() => Effect.die('Expected JSON compatibility question')),
      );
      const answer = answers[index];
      if (answer === undefined) {
        return yield* Effect.die('Repeated compatibility question');
      }
      expect(payload).toStrictEqual(answer.payload);
      const correlation = randomUUID();
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': correlation });
      if ('unavailable' in answer) {
        headers.set('content-type', 'application/problem+json; charset=utf-8');
      }
      const reply = change(
        index,
        'unavailable' in answer
          ? { body: yield* makeStorefrontProblem({ code: 'SEARCH_UNAVAILABLE' }, correlation), headers, status: 503 }
          : {
              body: {
                ...answer.extra,
                items: answer.items,
                sort: 'RELEVANCE',
                sorts: discoveryOfferedSorts,
                state: 'results',
                total: answer.items.length,
              },
              headers,
              status: 200,
            },
      );
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  const provide = Effect.provideService(HttpClient.HttpClient, client);
  const { configurationProof, ...start } = input;
  const finish = yield* startDiscoveryCompatibility({
    ...start,
    bearer: groupFixture.bearer,
    d24BaseUrl: groupFixture.d24BaseUrl,
  }).pipe(provide);
  expect(seen.size).toBe(13);
  const proof = yield* finish(configurationProof).pipe(provide);
  expect(seen.size).toBe(26);
  return proof;
});
