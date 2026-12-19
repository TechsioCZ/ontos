import {
  CatalogSourceProductsRequestSchema,
  CatalogSourceProductsResponseSchema,
} from '@app/catalog/api/catalog-source-products';
import { PriceGroupSourceAssociationsRequestSchema } from '@app/price-group-catalog/apis/price-group-source-associations';
import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { Effect, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, describe, expect, it } from 'effect-rstest';

import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import { SymmyPriceListPricesBatchRequestSchema } from '../../api/symmy/price-lists-prices-batch-request-contract.ts';
import { SymmyPriceListsBatchRequestSchema } from '../../api/symmy/price-lists-batch-upsert-request-contract.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const jobId = '99999999-9999-4999-8999-999999999999';
const productId = '33333333-3333-4333-8333-333333333333';
const variantId = '44444444-4444-5444-8444-444444444444';
const sourceRouteId = '77777777-7777-4777-8777-777777777777';
const read = (moduleId: string, entrypointKey: string) => ({ entrypointKey, moduleId, schemaVersion: '1' });
const associations = read(
  'pricing.price-group-catalog',
  'pricing.price-group-catalog.api.price-group-source-associations',
);
const catalogRead = read('commerce.catalog', 'commerce.catalog.api.catalog-source-products');
const route = (allowedOwnerOperations: readonly (typeof catalogRead)[], replayIdempotencyDigest?: string) => {
  const context = {
    allowedOwnerOperations,
    issuerId: 'erp',
    mappingVersion: 'v1',
    routeId: '66666666-6666-4666-8666-666666666666',
    routeRevision: 'r1',
    sourceMappingVersion: 'v1',
    sourceNamespace: 'erp-source',
    sourceRouteId,
    sourceRouteRevision: 'r1',
    tenantId,
  };
  return Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)(
    replayIdempotencyDigest === undefined ? context : { ...context, replayIdempotencyDigest },
  );
};
const enrolled = route([associations, catalogRead]);

const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const variantRef = { ...productRef, resourceId: variantId, resourceType: 'commerce.catalog.variant' };
/** Catalog's answer for the variant of a stock card code it holds under the products source. */
const heldVariant = (recordId: string) => {
  const source = {
    issuerId: 'erp',
    mappingRevision: 'v1',
    recordId,
    recordNamespace: 'erp-source',
    routeScope: sourceRouteId,
  };
  return {
    items: [
      {
        entityKind: 'VARIANT',
        originalActionInvocationId: jobId,
        product: {
          catalogReady: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          lifecycle: 'ACTIVE',
          productRef,
          revision: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
          variants: [{ lifecycle: 'ACTIVE', productRef, variantId, variantRef }],
        },
        source,
        variantId,
        variantSources: [{ source, variantId }],
      },
    ],
    outcome: 'FOUND',
  };
};

const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/release/${audience}-api`,
  assertion: Redacted.make('test-assertion'),
  compositionRevision: 'a'.repeat(64),
});
const harness = (context = enrolled) => {
  const requests: Request[] = [];
  const admission: SymmyIngressAdmission = {
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: (input) => Effect.succeed(assertion(input.audience)),
    acquireRouteAssertion: () => Effect.succeed({ ...assertion('symmy-integration'), route: context }),
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url.endsWith('/reads/catalog-source-products')) {
      const asked = await Schema.decodeUnknownPromise(CatalogSourceProductsRequestSchema)(await request.clone().json());
      const recordId = asked.operation === 'LOOKUP' ? asked.recordId : '';
      const body = recordId === 'variant:sku:CARD-1' ? heldVariant(recordId) : { items: [], outcome: 'NOT_FOUND' };
      return Response.json(
        Schema.encodeSync(CatalogSourceProductsResponseSchema)(
          Schema.decodeUnknownSync(CatalogSourceProductsResponseSchema)(body),
        ),
      );
    }
    if (request.url.endsWith('/reads/price-group-source-associations')) {
      const asked = await Schema.decodeUnknownPromise(PriceGroupSourceAssociationsRequestSchema)(
        await request.clone().json(),
      );
      return Response.json({ associations: [], count: 0, limit: asked.limit, offset: asked.offset });
    }
    return Response.json({ jobId, phase: 'admitted' });
  };
  const idempotencyKey = Schema.decodeUnknownSync(SymmyClientIdempotencyKeySchema)('source-key');
  const lists = () =>
    makeSymmyGovernedDispatch(Effect.succeed('transport-id'))
      .submit({
        admission,
        request: {
          idempotencyKey,
          priceLists: Schema.decodeUnknownSync(SymmyPriceListsBatchRequestSchema)({
            priceLists: [
              {
                businessCode: 'WHOLESALE',
                code: 'wholesale',
                description: 'd',
                effectiveFrom: '2026-01-01T00:00:00Z',
                name: 'n',
                prices: [
                  { amount: '1', currencyCode: 'CZK', sku: 'CARD-1' },
                  { amount: '2', currencyCode: 'CZK', sku: 'MISSING' },
                ],
                purpose: 'p',
              },
            ],
          }).priceLists,
          route: 'priceListsBatchUpsert',
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  const prices = () =>
    makeSymmyGovernedDispatch(Effect.succeed('transport-id'))
      .submit({
        admission,
        request: {
          idempotencyKey,
          priceBatch: Schema.decodeUnknownSync(SymmyPriceListPricesBatchRequestSchema)({
            priceListCode: 'unknown',
            prices: [{ amount: '1', currencyCode: 'CZK', sku: 'CARD-1' }],
          }),
          route: 'priceListPricesBatch',
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  const paths = () => requests.map((request) => new URL(request.url).pathname.split('/').at(-1));
  const admitted = () => {
    const request = requests.at(-1);
    assert.isDefined(request);
    return Effect.promise(() => request.clone().json()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)),
    );
  };
  return { admitted, lists, paths, prices };
};

describe('public Symmy price facts', () => {
  it.effect('sends a new list with the variant of each stock card code Catalog holds', () =>
    Effect.gen(function* reads() {
      const h = harness();
      yield* h.lists();
      expect(h.paths()).toEqual([
        'price-group-source-associations',
        'catalog-source-products',
        'catalog-source-products',
        'admit-symmy-job',
      ]);
      expect((yield* h.admitted()).priceFacts).toEqual({
        lists: [],
        prices: [],
        variants: [{ productRef, sku: 'CARD-1', variantRef }],
      });
    }),
  );

  it.effect('refuses the prices of a list the source did not create before any other read', () =>
    Effect.gen(function* refuses() {
      const h = harness();
      const refused = yield* Effect.result(h.prices());
      expect(Result.isFailure(refused)).toBe(true);
      expect(h.paths()).toEqual(['price-group-source-associations']);
    }),
  );

  it.effect('reads nothing from any owner for a key the route already admitted', () =>
    Effect.gen(function* replays() {
      const h = harness(route([], 'a'.repeat(64)));
      yield* h.lists();
      expect(h.paths()).toEqual(['admit-symmy-job']);
    }),
  );

  it.effect('refuses a route that enrolls no association read', () =>
    Effect.gen(function* refuses() {
      const h = harness(route([catalogRead]));
      expect(Result.isFailure(yield* Effect.result(h.lists()))).toBe(true);
      expect(h.paths()).toEqual([]);
    }),
  );
});
