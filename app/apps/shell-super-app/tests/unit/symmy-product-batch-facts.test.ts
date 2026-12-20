import {
  CatalogSourceProductsRequestSchema,
  CatalogSourceProductsResponseSchema,
  CatalogSourceProductsUnavailableProblemSchema,
} from '@app/catalog/api/catalog-source-products';
import type { CatalogSourceProductsRequest } from '@app/catalog/api/catalog-source-products';
import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, describe, expect, it } from 'effect-rstest';

import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const jobId = '99999999-9999-4999-8999-999999999999';
const productId = '33333333-3333-4333-8333-333333333333';
const variantId = '44444444-4444-5444-8444-444444444444';
const revision = 'a'.repeat(64);
const sourceKey = {
  issuerId: 'erp',
  recordNamespace: 'erp-products',
  routeScope: '77777777-7777-4777-8777-777777777777',
};
const catalogRead = {
  entrypointKey: 'commerce.catalog.api.catalog-source-products',
  moduleId: 'commerce.catalog',
  schemaVersion: '1',
};
const createProduct = {
  entrypointKey: 'commerce.catalog.create-product',
  moduleId: 'commerce.catalog',
  schemaVersion: '2',
};
const route = (allowedOwnerOperations: readonly (typeof catalogRead)[], replayIdempotencyDigest?: string) => {
  const context = {
    allowedOwnerOperations,
    issuerId: sourceKey.issuerId,
    mappingVersion: 'v1',
    routeId: '66666666-6666-4666-8666-666666666666',
    routeRevision: 'r1',
    sourceMappingVersion: 'v1',
    sourceNamespace: sourceKey.recordNamespace,
    sourceRouteId: sourceKey.routeScope,
    sourceRouteRevision: 'r1',
    tenantId,
  };
  return Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)(
    replayIdempotencyDigest === undefined ? context : { ...context, replayIdempotencyDigest },
  );
};
const enrolled = route([createProduct, catalogRead]);

const named = (value: string) => ({ name: value, sku: value, variants: [{ sku: `${value}-V` }] });
const pricedBy = (priceGroupCode: string) => ({
  name: 'Priced',
  sku: 'P-2',
  variants: [{ prices: [{ amount: '1', currencyCode: 'CZK', priceGroupCode }], sku: 'P-2-V' }],
});
const batch = (...products: readonly Schema.Json[]) =>
  Schema.decodeUnknownSync(SymmyProductsBatchRequestSchema)({ products }).products;

const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
};
/** Catalog's answer for a source record it holds: its Product and the source Variant it was created with. */
const held = (request: CatalogSourceProductsRequest, issuerId = sourceKey.issuerId) => {
  const recordId = request.operation === 'LOOKUP' ? request.recordId : '';
  const source = { ...sourceKey, issuerId, mappingRevision: 'v1', recordId };
  return {
    items: [
      {
        entityKind: 'PRODUCT',
        originalActionInvocationId: jobId,
        product: {
          catalogReady: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          lifecycle: 'DRAFT',
          productRef,
          revision: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
          variants: [
            {
              lifecycle: 'WORK_IN_PROGRESS',
              productRef,
              variantId,
              variantRef: {
                ...productRef,
                resourceId: variantId,
                resourceType: 'commerce.catalog.variant',
              },
            },
          ],
        },
        source,
        variantId,
        variantSources: [{ source: { ...source, recordId: 'variant:sku:V-1' }, variantId }],
      },
    ],
    outcome: 'FOUND',
  };
};

const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/release/${audience}-api`,
  assertion: Redacted.make('test-assertion'),
  compositionRevision: revision,
});
const harness = (
  options: {
    readonly answer?: 'foreign' | 'unavailable';
    /** Answers of the reads beside the Catalog source lookup, by the last path segment. */
    readonly reads?: ReadonlyMap<string, (body: string) => Schema.Json>;
    readonly route?: typeof enrolled;
  } = {},
) => {
  const requests: Request[] = [];
  const acquisitions: { readonly audience: string; readonly legalEntityId?: string }[] = [];
  const admission: SymmyIngressAdmission = {
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: (input) =>
      Effect.sync(() => {
        acquisitions.push(input);
        return assertion(input.audience);
      }),
    acquireRouteAssertion: () =>
      Effect.succeed({ ...assertion('symmy-integration'), route: options.route ?? enrolled }),
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const read = options.reads?.get(new URL(request.url).pathname.split('/').at(-1) ?? '');
    if (read !== undefined) {
      return Response.json(read(await request.clone().text()));
    }
    if (!request.url.endsWith('/reads/catalog-source-products')) {
      return Response.json({ jobId, phase: 'admitted' });
    }
    if (options.answer === 'unavailable') {
      const problem = CatalogSourceProductsUnavailableProblemSchema.make({
        detail: 'Owner cannot serve this read.',
        retryable: true,
        status: 503,
        title: 'Owner unavailable',
        type: 'https://ontos.dev/problems/owner-read',
      });
      return Response.json(problem, { headers: { 'content-type': 'application/problem+json' }, status: 503 });
    }
    const asked = await Schema.decodeUnknownPromise(CatalogSourceProductsRequestSchema)(await request.clone().json());
    const found = asked.operation === 'LOOKUP' && asked.recordId === 'product:sku:P-1';
    const body = found
      ? held(asked, options.answer === 'foreign' ? 'another-issuer' : sourceKey.issuerId)
      : { items: [], outcome: 'NOT_FOUND' };
    return Response.json(
      Schema.encodeSync(CatalogSourceProductsResponseSchema)(
        Schema.decodeUnknownSync(CatalogSourceProductsResponseSchema)(body),
      ),
    );
  };
  const submit = (products: ReturnType<typeof batch>) =>
    makeSymmyGovernedDispatch(Effect.succeed('transport-id'))
      .submit({
        admission,
        request: {
          idempotencyKey: Schema.decodeUnknownSync(SymmyClientIdempotencyKeySchema)('source-key'),
          products,
          route: 'productsBatch',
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
  return { acquisitions, admitted, paths, requests, submit };
};

describe('public Symmy products Catalog facts', () => {
  it.effect('asks Catalog once per product SKU and sends what it holds, revisions included', () =>
    Effect.gen(function* reads() {
      const h = harness();
      yield* h.submit(batch(named('P-1'), named('P-2')));
      expect(h.paths()).toEqual(['catalog-source-products', 'catalog-source-products', 'admit-symmy-job']);
      expect(h.acquisitions.filter(({ audience }) => audience === 'catalog')).toEqual([
        { audience: 'catalog' },
        { audience: 'catalog' },
      ]);
      const asked = yield* Effect.forEach(h.requests.slice(0, 2), (request) =>
        Effect.promise(() => request.clone().json()),
      );
      expect(asked).toEqual(
        ['P-1', 'P-2'].map((value) => ({
          ...sourceKey,
          entityKind: 'PRODUCT',
          operation: 'LOOKUP',
          recordId: `product:sku:${value}`,
        })),
      );
      expect((yield* h.admitted()).catalogFacts).toEqual({
        ...sourceKey,
        products: [
          {
            createInvocationId: jobId,
            initialVariantId: variantId,
            lifecycle: 'DRAFT',
            productRef,
            recordId: 'product:sku:P-1',
            revision: 1,
            variants: [{ lifecycle: 'WORK_IN_PROGRESS', recordId: 'variant:sku:V-1', variantId }],
          },
        ],
      });
    }),
  );

  it.effect('reads nothing from any owner for a key the route already admitted', () =>
    Effect.gen(function* replayed() {
      const retained = route([], 'a'.repeat(64));
      for (const options of [{ route: retained }, { answer: 'unavailable' as const, route: retained }]) {
        const h = harness(options);
        yield* h.submit(batch(named('P-1'), pricedBy('wholesale')));
        // The owner admission answers the saved job; nothing else is asked of Catalog or the price lists.
        expect(h.paths()).toEqual(['admit-symmy-job']);
        const admitted = yield* h.admitted();
        expect(admitted).not.toHaveProperty('catalogFacts');
        expect(admitted.priceGroupFacts).toEqual([]);
      }
    }),
  );

  it.effect('sends no facts for a route without the read, which the owner then admits nothing new on', () =>
    Effect.gen(function* notEnrolled() {
      const h = harness({ route: route([createProduct]) });
      yield* h.submit(batch(named('P-1')));
      expect(h.paths()).toEqual(['admit-symmy-job']);
      expect(yield* h.admitted()).not.toHaveProperty('catalogFacts');
    }),
  );

  it.effect('admits nothing while Catalog cannot answer or answers about another source', () =>
    Effect.gen(function* refused() {
      for (const answer of ['unavailable', 'foreign'] as const) {
        const h = harness({ answer });
        const failure = yield* Effect.flip(h.submit(batch(named('P-1'))));
        expect(failure).toMatchObject({ status: 503 });
        expect(h.paths()).toEqual(['catalog-source-products']);
      }
    }),
  );
});

const cardWithGtin = (sku: string, code: string) => ({
  name: sku,
  sku,
  variants: [{ gtin: { code, effectiveAt: '2026-01-01T00:00:00.000Z' }, sku: `${sku}-V` }],
});

describe('public Symmy products facts a re-import compares with', () => {
  const importStateRead = { ...catalogRead, entrypointKey: 'commerce.catalog.api.product-import-state' };
  const unitsRead = { ...catalogRead, entrypointKey: 'commerce.catalog.api.product-units-by-code' };
  const categoriesRead = { ...catalogRead, entrypointKey: 'commerce.catalog.api.catalog-category-source' };
  const categoryRef = {
    ...productRef,
    resourceId: '55555555-5555-4555-8555-555555555555',
    resourceType: 'commerce.catalog.product-category',
  };
  const unitRef = {
    ...productRef,
    resourceId: '55555555-5555-4555-8555-555555555556',
    resourceType: 'commerce.catalog.product-unit',
  };
  const state = {
    axisRevision: 0,
    hasLocalizedName: false,
    lifecycle: 'DRAFT',
    localized: [],
    productRef,
    productTypeAssigned: false,
    revision: 1,
    supplementaryFacts: { revision: 0 },
    untypedDecision: { expectedValueRevisionTokens: [], expectedVariantRevisionTokens: [], revision: 0 },
    variants: [],
  };
  const answers = {
    'catalog-category-source': (body) =>
      body.includes('ASSIGNMENTS')
        ? {
            assignmentRevision: 1,
            operation: 'ASSIGNMENTS',
            products: [{ categoryRefs: [categoryRef], productRef }],
          }
        : {
            categories: [
              {
                categoryRef,
                hidden: false,
                lifecycle: 'ACTIVE',
                name: 'Chairs',
                position: 0,
                recordId: 'category:10',
                revision: 1,
              },
            ],
            hierarchyRevision: 1,
            operation: 'LIST',
          },
    'product-import-state': () => state,
    'product-units-by-code': () => ({
      units: [{ code: 'ks', label: 'ks', lifecycle: 'ACTIVE', ruleRevision: 1, unitRef }],
    }),
  } satisfies Readonly<Record<string, (body: string) => Schema.Json>>;

  it.effect('reads the state, assignments, units and categories the route enrolls', () =>
    Effect.gen(function* completes() {
      const h = harness({
        reads: new Map<string, (body: string) => Schema.Json>(Object.entries(answers)),
        route: route([createProduct, catalogRead, importStateRead, unitsRead, categoriesRead]),
      });
      yield* h.submit(batch({ ...named('P-1'), categories: ['10', '11'], unit: 'ks' }));
      const facts = (yield* h.admitted()).catalogFacts;
      expect(facts?.units).toMatchObject([{ code: 'ks', unitRef }]);
      expect(facts?.categories).toEqual([{ categoryId: '10', categoryRef }]);
      expect(facts?.products[0]).toMatchObject({ categoryRefs: [categoryRef], importState: state });
    }),
  );

  it.effect('reads who holds each GTIN the rows state, also for a product Catalog does not hold', () =>
    Effect.gen(function* byCode() {
      const gtinRead = { ...catalogRead, entrypointKey: 'commerce.catalog.api.variant-gtin-assignments' };
      const assignment = {
        attributionEvidenceRef: 'earlier',
        code: '4006381333931',
        revision: 2,
        state: 'RETIRED',
        target: { kind: 'VARIANT', tenantId, variantId },
        variantRef: { ...productRef, resourceId: variantId, resourceType: 'commerce.catalog.variant' },
      };
      const asked: string[] = [];
      const h = harness({
        reads: new Map<string, (body: string) => Schema.Json>([
          [
            'variant-gtin-assignments',
            (body) => {
              asked.push(body);
              return { assignments: [assignment] };
            },
          ],
        ]),
        route: Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
          ...route([createProduct, catalogRead, gtinRead]),
          legalEntityId: '88888888-8888-4888-8888-888888888888',
        }),
      });
      yield* h.submit(batch(cardWithGtin('P-1', '4006381333931'), cardWithGtin('P-2', 'not-a-gtin')));
      expect(asked).toEqual([expect.stringContaining('"codes":["4006381333931"]')]);
      expect((yield* h.admitted()).catalogFacts?.gtinCodes).toEqual([assignment]);
    }),
  );
});
