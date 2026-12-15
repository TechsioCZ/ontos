import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { startDiscoveryCompatibility } from '../../integration/support/commerce-search-discovery-compatibility.mts';
import type { DiscoveryConfigurationProof } from '../../integration/support/commerce-search-discovery-configuration.mts';
import type { DiscoveryAxis } from '../../integration/support/commerce-search-discovery-expected.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

export const axis: DiscoveryAxis = {
  attributeId: randomUUID(),
  blueId: randomUUID(),
  blueVariantId: randomUUID(),
  largeId: randomUUID(),
  productId: groupFixture.limitProductIds[5],
  redId: randomUUID(),
  redVariantId: randomUUID(),
  sizeAttributeId: randomUUID(),
  smallId: randomUUID(),
};
const question = (valueId: string) => ({
  filters: { attributes: [{ attributeId: axis.attributeId, values: [{ kind: 'controlled', valueId }] }] },
  locale: 'cs-CZ',
});
const query = 'GLAZE-RED-671';
const questions = [question(axis.blueId), { ...question(axis.redId), query }, { ...question(axis.blueId), query }];
export const browse = { matches: [], name: 'Kameninová sada červená', productId: axis.productId };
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
const matrix = [
  { colors: [redId, blueId], colorsOut: [redId, blueId], hits: [browse], sizes: [], sizesOut: [smallId, largeId] },
  { colors: [redId], colorsOut: [redId], hits: [browse], sizes: [smallId], sizesOut: [smallId] },
  { colors: [blueId], colorsOut: [blueId], hits: [browse], sizes: [largeId], sizesOut: [largeId] },
  { colors: [redId], colorsOut: [blueId], hits: [], sizes: [largeId], sizesOut: [smallId] },
  { colors: [redId, blueId], colorsOut: [blueId], hits: [browse], sizes: [largeId], sizesOut: [smallId, largeId] },
];
const phase = (crossVariant: (typeof broad)[]) => [
  ...[[browse], [red], crossVariant].map((items, index) => ({ extra: {}, items, payload: questions[index] })),
  ...matrix.map(({ colors, colorsOut, hits, sizes, sizesOut }) => ({
    extra: {
      facets: { items: [group(attributeId, ...colorsOut), group(sizeAttributeId, ...sizesOut)], state: 'ready' },
    },
    items: hits,
    payload: {
      facets: true,
      filters: { attributes: [filter(attributeId, colors), ...(sizes.length ? [filter(sizeAttributeId, sizes)] : [])] },
      locale: 'cs-CZ',
    },
  })),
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
      const { extra, items } = answer;
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
      const reply = change(index, {
        body: { ...extra, items, sort: 'RELEVANCE', state: 'results', total: items.length },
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
  const { configurationProof, ...start } = input;
  const finish = yield* startDiscoveryCompatibility({
    ...start,
    bearer: groupFixture.bearer,
    d24BaseUrl: groupFixture.d24BaseUrl,
  }).pipe(provide);
  expect(seen.size).toBe(8);
  const proof = yield* finish(configurationProof).pipe(provide);
  expect(seen.size).toBe(16);
  return proof;
});
