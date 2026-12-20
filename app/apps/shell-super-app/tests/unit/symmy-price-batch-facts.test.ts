import {
  CatalogSourceProductsRequestSchema,
  CatalogSourceProductsResponseSchema,
} from '@app/catalog/api/catalog-source-products';
import { PriceGroupSourceAssociationsRequestSchema } from '@app/price-group-catalog/apis/price-group-source-associations';
import { CurrentPricesByIdentityRequestSchema } from '@app/pricing/apis/current-prices-by-identity';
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
const currentPrices = read('commerce.pricing', 'commerce.pricing.api.current-prices-by-identity');
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
};
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: '88888888-8888-4888-8888-888888888888',
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
};
const priceDefaults = { commercialScope: { channelId: 'B2B', marketId: 'cz' }, unitBasis: { quantity: '1', unitRef } };
const route = (
  allowedOwnerOperations: readonly (typeof catalogRead)[],
  replayIdempotencyDigest?: string,
  extra: Readonly<Record<string, typeof Schema.Json.Type>> = {},
) => {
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
    ...extra,
  };
  return Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)(
    replayIdempotencyDigest === undefined ? context : { ...context, replayIdempotencyDigest },
  );
};
const enrolled = route([associations, catalogRead]);
const pricing = route([associations, catalogRead, currentPrices], undefined, { legalEntityId, priceDefaults });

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

const definition = (displayName: string, effectiveFrom: string, effectiveTo: string | null) => ({
  acceptedCatalogRevision: 1,
  classificationPurpose: 'Held purpose',
  compatibilityContracts: [{ contractId: 'internal.c14-price-group', version: 1 }],
  created: { actionInvocationId: jobId, actorPrincipalId: jobId, reason: 'Held list', trustedAt: effectiveFrom },
  definitionRevisionId: '99999999-9999-4999-8999-000000000001',
  description: 'Held description',
  displayName,
  effectivePeriod: { effectiveFrom, effectiveTo },
  meaningFingerprint: 'c'.repeat(64),
  previousDefinitionRevisionId: null,
  priceGroupRef,
  revisionNumber: 1,
  semanticContinuity: null,
});
/** A list this route's source created, with a definition already scheduled to replace the one in force. */
const heldAssociation = {
  group: {
    businessCode: 'HELD',
    catalogRevision: 4,
    definition: definition('In force', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'),
    lifecycle: { activeFrom: '2026-01-01T00:00:00.000Z', retiredAt: null, state: 'ACTIVE' },
    meaningFingerprint: 'c'.repeat(64),
    upcoming: {
      ...definition('Scheduled', '2027-01-01T00:00:00.000Z', null),
      definitionRevisionId: '99999999-9999-4999-8999-000000000002',
      previousDefinitionRevisionId: '99999999-9999-4999-8999-000000000001',
      revisionNumber: 2,
      semanticContinuity: {
        comparedDefinitionRevisionId: '99999999-9999-4999-8999-000000000001',
        decision: 'SAME_MEANING',
        provenance: {
          actionInvocationId: jobId,
          actorPrincipalId: jobId,
          reason: 'Held list',
          trustedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    },
  },
  priceGroupRef,
  sourceCorrelation: {
    issuer: 'erp',
    mappingVersion: 'v1',
    namespace: 'erp-source',
    recordKey: 'held',
    routeId: sourceRouteId,
  },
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
      const held = asked.recordKey === 'held' ? [heldAssociation] : [];
      return Response.json({ associations: held, count: held.length, limit: asked.limit, offset: asked.offset });
    }
    if (request.url.endsWith('/reads/current-prices-by-identity')) {
      const asked = await Schema.decodeUnknownPromise(CurrentPricesByIdentityRequestSchema)(
        await request.clone().json(),
      );
      return Response.json({ results: asked.keys.map((identityKey) => ({ identityKey, outcome: 'ABSENT' })) });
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
  const prices = (priceListCode = 'unknown') =>
    makeSymmyGovernedDispatch(Effect.succeed('transport-id'))
      .submit({
        admission,
        request: {
          idempotencyKey,
          priceBatch: Schema.decodeUnknownSync(SymmyPriceListPricesBatchRequestSchema)({
            priceListCode,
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

  it.effect('reads an existing list from its association and the price of each row by its identity', () =>
    Effect.gen(function* held() {
      const h = harness(pricing);
      yield* h.prices('held');
      expect(h.paths()).toEqual([
        'price-group-source-associations',
        'catalog-source-products',
        'current-prices-by-identity',
        'admit-symmy-job',
      ]);
      expect((yield* h.admitted()).priceFacts).toMatchObject({
        lists: [
          {
            currentEvidence: { catalogRevision: 4, definitionRevisionId: '99999999-9999-4999-8999-000000000001' },
            effectiveFrom: '2027-01-01T00:00:00.000Z',
            latestDefinitionRevisionId: '99999999-9999-4999-8999-000000000002',
            name: 'Scheduled',
            retiring: false,
          },
        ],
        prices: [],
      });
    }),
  );

  it.effect('refuses the prices of an existing list on a route without the current price read', () =>
    Effect.gen(function* refuses() {
      const h = harness(route([associations, catalogRead], undefined, { legalEntityId, priceDefaults }));
      expect(Result.isFailure(yield* Effect.result(h.prices('held')))).toBe(true);
      expect(h.paths()).toEqual(['price-group-source-associations', 'catalog-source-products']);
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
