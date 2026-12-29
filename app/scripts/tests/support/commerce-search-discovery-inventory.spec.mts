import { randomUUID } from 'node:crypto';

import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { PgClient } from '@effect/sql-pg';
import { Effect, Match, Redacted, Schema, Stream } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { Statement } from 'effect/sql';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { startDiscoveryInventory } from '../../integration/support/commerce-search-discovery-inventory.mts';
import { rankingProductIds, groupFixture } from './commerce-search-discovery-groups.spec.mts';

import { catalog, offlineLink } from './commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';

export const inventoryFaults = [
  'same source epoch',
  'same inventory epoch',
  'keyed impacts',
  'missing impacts',
  'missing inventory epoch',
  'changed paused fence',
  'changed recovered fence',
  'wrong recovered basis',
  'switched lane',
  'unadvanced seal',
  'before seal flip',
  'paused seal flip',
  'recovered seal flip',
  'known product reused',
  'limit product reused',
  'known variant reused',
  'old still searchable',
  'new prematurely empty',
] as const;
const [knownProductId] = rankingProductIds;
const { bearer, d24BaseUrl, limitProductIds } = groupFixture;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const empty = { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 0 };
const hit = (productId: string, variantId: string, name: string) => ({
  ...empty,
  items: [
    {
      exactTarget: { kind: 'variant', variantId },
      link: offlineLink,
      matches: [{ code: 'SKU', historical: false, kind: 'code' }],
      name,
      productId,
    },
  ],
  total: 1,
});
const unexpected = () => Effect.die('Unexpected inventory statement');
const sealReader = (read: () => boolean) =>
  Statement.make(
    Effect.succeed({
      execute: () => Effect.sync(() => [{ verified: read() }]),
      executeRaw: unexpected,
      executeStream: () => Stream.die('Unexpected stream'),
      executeUnprepared: unexpected,
      executeValues: unexpected,
      executeValuesUnprepared: unexpected,
    }),
    PgClient.makeCompiler(),
    [],
    (rows) => rows,
  );

export const runInventory = Effect.fnUntraced(function* runInventory(
  initialProjectionRevision: string,
  fault?: (typeof inventoryFaults)[number],
) {
  const [lane] = initialProjectionRevision.split(':');
  const inventoryStartRevision = `${lane}:1:2:0`;
  const tenantId = randomUUID();
  const knownVariantId = randomUUID();
  const productId = randomUUID();
  const variantId = randomUUID();
  const initial = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
    incarnation: randomUUID(),
    inventoryEpoch: '7',
    locale: 'cs-CZ',
    schemaVersion: '1',
    sourceEpoch: '9007199254740992',
    tenantId,
  });
  const changed = {
    ...initial,
    inventoryEpoch: fault === 'same inventory epoch' ? '7' : '8',
    sourceEpoch: fault === 'same source epoch' ? initial.sourceEpoch : '9007199254740993',
  };
  const events: string[] = [];
  let requests = 0;
  let seals = 0;
  let fences = 0;
  let owner = initial;
  const admin = sealReader(() => {
    const index = seals;
    seals += 1;
    events.push('seal');
    return !(
      (index === 1 && fault === 'before seal flip') ||
      (index === 3 && fault === 'paused seal flip') ||
      (index === 5 && fault === 'recovered seal flip')
    );
  });
  const observeFence = (epoch: string, id: string): Effect.Effect<Schema.Json, Error> =>
    Effect.sync(() => {
      const index = fences;
      fences += 1;
      events.push('fence');
      expect(id).toBe(knownProductId);
      expect(epoch).toBe(index < 4 ? initial.sourceEpoch : changed.sourceEpoch);
      const drift =
        (index === 3 && fault === 'changed paused fence') || (index >= 4 && fault === 'changed recovered fence');
      const mutation = index === 2 ? fault : undefined;
      const impacts = mutation === 'keyed impacts' ? { oldestImpactAt: 1_798_000_000_000, productIds: [id] } : null;
      const row = {
        fence: { assignments: drift ? 3 : 2, hierarchy: 1 },
        incarnation: owner.incarnation,
        nextBoundary: null,
        sourceEpoch: owner.sourceEpoch,
      };
      if (mutation === 'missing inventory epoch') {
        return { ...row, impacts };
      }
      const current = { ...row, inventoryEpoch: owner.inventoryEpoch };
      return mutation === 'missing impacts' ? current : { ...current, impacts };
    });
  const old = hit(knownProductId, knownVariantId, 'Potah stolu');
  const fresh = hit(productId, variantId, 'Čajník z litiny');
  const answers = [
    old,
    empty,
    fault === 'old still searchable' ? old : null,
    fault === 'new prematurely empty' ? empty : null,
    empty,
    fresh,
  ];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = requests;
      requests += 1;
      const answer = answers[index];
      if (answer === undefined) {
        return yield* Effect.die('Unexpected inventory request');
      }
      events.push(index % 2 === 0 ? 'old' : 'new');
      expect(url.href).toBe(`${d24BaseUrl}/storefront/v1/product-searches`);
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe(`Bearer ${Redacted.value(bearer)}`);
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const payload = Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => decode(new TextDecoder().decode(encoded.body))),
        Match.orElse(() => null),
      );
      expect(payload).toStrictEqual({ locale: 'cs-CZ', query: index % 2 === 0 ? 'QUARTZ-OLD-804' : 'QUARTZ-NEW-962' });
      const correlation = randomUUID();
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': correlation });
      if (answer === null) {
        headers.set('content-type', 'application/problem+json; charset=utf-8');
      }
      const body = answer ?? (yield* makeStorefrontProblem({ code: 'SEARCH_UNAVAILABLE' }, correlation));
      return HttpClientResponse.fromWeb(request, Response.json(body, { headers, status: answer === null ? 503 : 200 }));
    }),
  );
  const finish = yield* startDiscoveryInventory({
    admin,
    bearer,
    catalog,
    createInventoryProduct: Effect.sync(() => {
      events.push('create');
      owner = changed;
      if (fault === 'known product reused') {
        return { productId: knownProductId, variantId };
      }
      if (fault === 'limit product reused') {
        return { productId: limitProductIds[0], variantId };
      }
      return { productId, variantId: fault === 'known variant reused' ? knownVariantId : variantId };
    }),
    d24BaseUrl,
    expectedCatalogBasis: initial,
    knownVariantId,
    languageTag: 'cs-CZ',
    legalEntityId: randomUUID(),
    limitProductIds,
    marketId: randomUUID(),
    observeFence,
    projectionRevision: inventoryStartRevision,
    rankingProductIds,
    revokeKnownLookup: Effect.sync(() => {
      events.push('revoke');
    }),
    storefrontAppId: randomUUID(),
    tenantId,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  events.push('reconcile');
  let projectionRevision = initialProjectionRevision;
  if (fault === 'switched lane') {
    projectionRevision = `${randomUUID()}:2:4:0`;
  }
  if (fault === 'unadvanced seal') {
    projectionRevision = `${lane}:1:4:0`;
  }
  const result = yield* finish({
    expectedCatalogBasis: fault === 'wrong recovered basis' ? initial : changed,
    projectionRevision,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  const window = ['seal', 'fence', 'old', 'new', 'seal', 'fence'];
  expect(events).toEqual([...window, 'revoke', 'create', ...window, 'reconcile', ...window]);
  expect(result.inventoryProductId).toBe(productId);
  expect(result.inventoryVariantId).toBe(variantId);
  return { ...result, inventoryStartRevision, knownVariantId };
});
