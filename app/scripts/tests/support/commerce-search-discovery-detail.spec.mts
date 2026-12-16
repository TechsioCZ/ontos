import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { STOREFRONT_OWNER_CAPABILITIES } from '../../../packages/commerce-storefront-api-contracts/src/provenance.ts';
import { runDiscoveryDetail } from '../../integration/support/commerce-search-discovery-detail.mts';
import { discoveryExpectedFacts } from '../../integration/support/commerce-search-discovery-expected.mts';
import { catalog, exactSku, page, privateCatalogIds, title } from './commerce-search-discovery-retail.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const decodeSearch = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const marketId = randomUUID();
const d24BaseUrl = 'https://edge.invalid/edge-api';
const hiddenCategory = randomUUID();
const hiddenContent = { contentId: randomUUID(), revisionId: randomUUID(), variantId: randomUUID() };
export const restricted = [
  hiddenCategory,
  ...Object.values(hiddenContent),
  ...Object.values(privateCatalogIds),
  // Package definition
  randomUUID(),
  // Storefront principal
  randomUUID(),
  'offline-machine-secret',
];
export const token = 'offline-detail-83921';
const { product, visibility } = STOREFRONT_OWNER_CAPABILITIES;
export const visible = {
  channel: 'B2C',
  locale: 'cs-CZ',
  name: title.name,
  notices: [],
  productId: catalog.permitted,
  provenance: { product, visibility },
  variants: [{ unitId: randomUUID(), unitLabel: 'Kus', variantId: catalog.permittedVariant }] as const,
  visibilityContext: 'PUBLIC',
};
export const detailJourney = (
  projectionRevision: string,
  change: (stage: string, reply: Reply) => Reply = (_, reply) => reply,
  revokeError?: Error,
) => {
  const events: string[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const { headers } = request;
      expect(headers['authorization']).toBe(`Bearer ${token}`);
      expect(headers['ontos-channel']).toBe('B2C');
      expect(headers['cookie']).toBeUndefined();
      expect(headers['ontos-customer-session']).toBeUndefined();
      const send = (stage: string, reply: Reply) => {
        events.push(stage);
        const result = change(stage, reply);
        return HttpClientResponse.fromWeb(request, Response.json(result.body, result));
      };
      const received = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
      if (request.method === 'POST') {
        expect(url.href).toBe(`${d24BaseUrl}/storefront/v1/product-searches`);
        const text = Match.value(request.body).pipe(
          Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
          Match.orElse(() => ''),
        );
        const payload = decodeSearch(text);
        const sku = payload['query'] === facts.exactSku.query;
        expect(events).toStrictEqual(sku ? [] : ['sku']);
        // Guest Search has no retail market selection; marketId belongs on both detail GETs.
        expect(payload).toStrictEqual({
          locale: facts.intent.languageTag,
          query: sku ? facts.exactSku.query : facts.title.query,
        });
        return send(sku ? 'sku' : 'title', { body: page(sku ? exactSku : title), headers: received, status: 200 });
      }
      expect(request.method).toBe('GET');
      expect(url.href).toBe(
        `${d24BaseUrl}/storefront/v1/products/${catalog.permitted}?locale=cs-CZ&marketId=${marketId}`,
      );
      const id = headers['x-correlation-id'];
      if (id === undefined) {
        return yield* Effect.die('missing correlation');
      }
      received.set('x-correlation-id', id);
      if (!events.includes('revoke')) {
        return send('visible', { body: visible, headers: received, status: 200 });
      }
      received.set('content-type', 'application/problem+json; charset=utf-8');
      const body = yield* makeStorefrontProblem({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' }, id);
      return send('hidden', { body, headers: received, status: 404 });
    }),
  );
  const revokeVisibility = Effect.suspend(() => {
    events.push('revoke');
    return revokeError === undefined ? Effect.void : Effect.fail(revokeError);
  });
  const run = runDiscoveryDetail({
    bearer: Redacted.make(token),
    catalog,
    d24BaseUrl,
    marketId,
    projectionRevision,
    restricted: Redacted.make(restricted),
    revokeVisibility,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  return { events, run };
};
