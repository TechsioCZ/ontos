import { loadModule, parseSync } from 'libpg-query';
import {
  extractVerticalRuntimeSafeDescriptors,
  OntosMcpTextSchema,
  OperationContextDenied,
  ReadHandlerUnavailable,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { demoOrderExportReadApiLive } from '../../api/demo-order-export-read-server.ts';
import { executeDemoOrderExportWithAuthorization } from '../../src/api/demo-order-export-client.ts';
import { demoOrderExportRead } from '../../src/api/demo-order-export.read.ts';
import { merchandiseBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { SYMMY_DEMO_ORDER_EXPORT_WORKLOAD, demoOrderExportOperation } from '../../shared/apis/demo-order-export.ts';
import { ImportSourceCatalogPayloadSchema } from '../../shared/actions/import-source-catalog.ts';
import { merchandiseApi } from '../../shared/api.ts';
import { SYMMY_DEMO_CATALOG_IMPORT_WORKLOAD } from '../../shared/apis/demo-catalog-revision.ts';
import { importSourceCatalogAction } from '../../src/actions/import-source-catalog.action.ts';
import { demoCatalogRevisionRead } from '../../src/api/demo-catalog-revision.read.ts';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { merchandiseRegistration } from '../../vertical.registration.ts';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { recordsRead } from '../../src/api/records.read.ts';
import { expect, it } from 'effect-rstest';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { RecordsRequestSchema } from '../../shared/apis/records.ts';
import { StorefrontCatalogQuerySchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { merchandiseMcpContribution } from '../../shared/mcp/contribution.ts';

import { MinorAmountSchema } from '@app/merchandise-storefront-contracts/merchandise-model';

type StorefrontCatalogQueryInput = typeof StorefrontCatalogQuerySchema.Encoded;

const isPayload = Schema.is(MerchandiseCommandPayloadSchema);

it('accepts a CreateOrder command with a caller-supplied order id', () => {
  expect(
    isPayload({
      command: {
        _tag: 'CreateOrder',
        id: 'order-1',
        lines: [{ productId: 'product-1', quantity: 2 }],
        partyId: 'party-1',
      },
      expectedRevision: 0,
    }),
  ).toBe(true);
});

it('rejects a VAT rate outside 0, 10, 12, 21', () => {
  expect(
    isPayload({
      command: {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        lowStockThreshold: 2,
        name: 'Kabel',
        priceMinor: 19_900,
        sku: 'KAB-1',
        unit: 'ks',
        // A rate instead of a classification: Tax holds rates, products only name their classification.
        vatRate: 21,
      },
      expectedRevision: 0,
    }),
  ).toBe(false);
});

it('keeps ORDER out of manual stock movement reasons', () => {
  expect(
    isPayload({
      command: { _tag: 'RecordStockMovement', delta: -1, productId: 'product-1', reason: 'ORDER' },
      expectedRevision: 0,
    }),
  ).toBe(false);
});

it('rejects fractional money amounts', () => {
  expect(Schema.is(MinorAmountSchema)(199.5)).toBe(false);
  expect(Schema.is(MinorAmountSchema)(19_950)).toBe(true);
});

it('tells agents that a records page without summary is cut by the variant budget and says so', () => {
  const { description } = merchandiseMcpContribution.reads.records;
  expect(Schema.is(OntosMcpTextSchema)(description)).toBe(true);
  expect(description.en).toContain(
    'a page holds up to view.limit products within a variant budget (productsTruncatedByBudget: continue from productsNextOffset). Lists: view.summary: true',
  );
  expect(description.cs).toContain(
    'stránka obsahuje až view.limit produktů v rozpočtu variant (productsTruncatedByBudget: pokračujte od productsNextOffset). Seznamy: view.summary: true',
  );
});

it('accepts a records request with no view and with a view filter', () => {
  expect(Schema.is(RecordsRequestSchema)({})).toBe(true);
  expect(Schema.is(RecordsRequestSchema)({ view: { lowStockOnly: true, orderStatus: 'NEW' } })).toBe(true);
});

const catalogScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '11111111-1111-4111-8111-111111111111',
    authContextRef: 'better-auth-session:catalog-contract',
    authMethod: 'session',
    legalEntityId: '44444444-4444-4444-8444-444444444444',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
  }),
  correlationId: 'catalog-contract',
};
const operationTime = new Date('2026-10-24T12:00:00.000Z');
// Deliberately not sorted by id/name: the owner must preserve catalog ordinal order.
const catalogCategoryRow = (id: string, parentId: string | null, published = true) => ({
  description: null,
  formerSlugs: null,
  hasChildren: false,
  heading: null,
  history: null,
  id,
  imageAlt: null,
  imageSrc: null,
  localized: null,
  longDescription: null,
  name: id,
  parentId,
  position: 0,
  published,
  seoDescription: null,
  seoTitle: null,
  slug: id,
});
const catalogCategoryRows = [
  catalogCategoryRow('z-root', null),
  catalogCategoryRow('b-child', 'z-root'),
  catalogCategoryRow('hidden', null, false),
  catalogCategoryRow('hidden-child', 'hidden'),
  catalogCategoryRow('a-root', null),
  catalogCategoryRow('unstocked', null),
];
const stockedCategoryPaths = [
  { categoryId: 'b-child', path: null },
  { categoryId: null, path: ['a-root'] },
  { categoryId: 'hidden-child', path: null },
];
const catalogSelect = (sql: string) => {
  const statement = parseSync(sql).stmts?.[0]?.stmt;
  expect(statement).toHaveProperty('SelectStmt');
  return statement && 'SelectStmt' in statement ? statement.SelectStmt : undefined;
};
const catalogSource = (sql: string) => {
  const from = catalogSelect(sql)?.fromClause?.[0];
  // The category tree is cross joined with the one row naming its active category.
  const source = from && 'JoinExpr' in from && from.JoinExpr.jointype === 'JOIN_INNER' ? from.JoinExpr.larg : from;
  return source && 'RangeVar' in source ? source.RangeVar.relname : undefined;
};
const isStockedPathsQuery = (sql: string) =>
  catalogSource(sql) === 'products' && catalogSelect(sql)?.groupClause?.length === 2;
const catalogInvocation = (query: StorefrontCatalogQueryInput) => ({
  input: { view: { storefront: true, storefrontCatalog: Schema.decodeSync(StorefrontCatalogQuerySchema)(query) } },
  principal: catalogScope,
  registration: recordsRead,
  transport: { correlationId: catalogScope.correlationId },
});

it('accepts explicit category-only and product modes through the public catalog contract', () => {
  for (const mode of ['categories', 'products']) {
    expect(Schema.is(RecordsRequestSchema)({ view: { storefront: true, storefrontCatalog: { mode } } })).toBe(true);
  }
  expect(Schema.is(RecordsRequestSchema)({ view: { storefront: true, storefrontCatalog: { mode: 'unknown' } } })).toBe(
    false,
  );
});

it.layer(NodeCrypto.layer)('Merchandise governed catalog reads', (suite) => {
  suite.effect('category-only reads return published stocked paths in order without paging products', () =>
    Effect.gen(function* categoryOnlyRead() {
      const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
      yield* Effect.promise(() => loadModule());
      const harness = yield* makeReadTestHarness({
        accessDecision: gate.bound,
        executeOwnerQuery: ({ params, scope, sql }) => {
          expect(scope).toEqual({ legalEntityId: catalogScope.legalEntityId, tenantId: catalogScope.tenantId });
          expect(params).toContain(catalogScope.tenantId);
          expect(params).toContain(catalogScope.legalEntityId);
          if (isStockedPathsQuery(sql)) {
            return Effect.succeed(stockedCategoryPaths);
          }
          if (catalogSource(sql) === 'catalog_heads') {
            return Effect.succeed([
              {
                aiChanges: null,
                bootstrapCheckpoint: null,
                homepageFeaturedProductIds: ['private-product-id'],
                revision: 7,
                storefrontCatalogSettings: {},
                taxRates: null,
              },
            ]);
          }
          if (catalogSource(sql) === 'categories') {
            expect(catalogSelect(sql)?.sortClause?.[0]).toMatchObject({
              SortBy: {
                node: { ColumnRef: { fields: expect.arrayContaining([{ String: { sval: 'ordinal' } }]) } },
                sortby_dir: 'SORTBY_ASC',
              },
            });
            return Effect.succeed(catalogCategoryRows);
          }
          return Effect.die(`Unexpected owner SQL: ${sql}`);
        },
        operationTime,
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: merchandiseRegistration,
        scope: catalogScope,
      });
      const readServices = yield* Layer.build(harness.layer).pipe(
        Effect.provideService(AccessDecisionGate, gate.accessDecision),
      );
      const result = yield* harness.runtime
        .runRead(catalogInvocation({ includeCategories: true, mode: 'categories' }))
        .pipe(Effect.provideContext(readServices));
      expect(result.products).toEqual([]);
      expect(result.orders).toEqual([]);
      expect(result.movements).toEqual([]);
      expect(result.revision).toBe(7);
      expect(result.categories?.map((category) => category.id)).toEqual(['z-root', 'b-child', 'a-root']);
      expect(result.categories?.every((category) => !('history' in category))).toBe(true);
      expect(result.indicators?.productCount).toBe(0);
      for (const key of ['page', 'pageSize', 'total', 'totalProducts', 'homepageFeaturedProductIds']) {
        expect(result).not.toHaveProperty(key);
      }
      const { evidenceWrites, ownerQueries, stages } = harness.snapshot();
      expect(ownerQueries).toHaveLength(3);
      expect(ownerQueries.filter(({ sql }) => isStockedPathsQuery(sql))).toHaveLength(1);
      expect(
        ownerQueries
          .map(({ sql }) => catalogSource(sql))
          .toSorted((left, right) => (left ?? '').localeCompare(right ?? '')),
      ).toEqual(['catalog_heads', 'categories', 'products']);
      expect(evidenceWrites).toBe(1);
      expect(stages).toContain('result_decoded');
    }),
  );

  suite.effect('ordinary catalog modes still count/page products and return the identical visible category tree', () =>
    Effect.gen(function* ordinaryCatalogRead() {
      const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
      yield* Effect.promise(() => loadModule());
      const harness = yield* makeReadTestHarness({
        accessDecision: gate.bound,
        executeOwnerQuery: ({ sql }) => {
          if (isStockedPathsQuery(sql)) {
            return Effect.succeed(stockedCategoryPaths);
          }
          const source = catalogSelect(sql)?.fromClause?.[0];
          if (source && 'JoinExpr' in source && source.JoinExpr.jointype === 'JOIN_LEFT') {
            // The filtered products are matched once and limited before the page's own rows are read by their key.
            expect(source.JoinExpr.rarg).toMatchObject({
              RangeVar: { relname: 'products', schemaname: 'demo_merchandise' },
            });
            expect(source.JoinExpr.larg).toMatchObject({
              RangeSubselect: {
                subquery: {
                  SelectStmt: {
                    fromClause: [
                      {
                        JoinExpr: {
                          rarg: {
                            RangeSubselect: {
                              subquery: {
                                SelectStmt: {
                                  fromClause: [{ RangeVar: { relname: 'matching' } }],
                                  limitCount: expect.anything(),
                                },
                              },
                            },
                          },
                        },
                      },
                    ],
                    withClause: {
                      ctes: [
                        {
                          CommonTableExpr: {
                            ctename: 'matching',
                            ctequery: {
                              SelectStmt: {
                                fromClause: [{ RangeVar: { relname: 'products', schemaname: 'demo_merchandise' } }],
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            });
            // The left-joined page is empty; Drizzle still maps its head and total.
            return Effect.succeed([
              [
                { homepageFeaturedProductIds: ['featured-id'], revision: 7 },
                // The matched id, thirteen product columns, then company tax rates and total. No product matched, so its
                // relation arrays are empty, not null, as PostgreSQL aggregates them.
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                [],
                null,
                null,
                [],
                null,
                null,
                0,
              ],
            ]);
          }
          if (catalogSource(sql) === 'categories') {
            return Effect.succeed(catalogCategoryRows);
          }
          return Effect.die(`Unexpected owner SQL: ${sql}`);
        },
        operationTime,
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: merchandiseRegistration,
        scope: catalogScope,
      });
      const readServices = yield* Layer.build(harness.layer).pipe(
        Effect.provideService(AccessDecisionGate, gate.accessDecision),
      );
      const queries: readonly StorefrontCatalogQueryInput[] = [
        { fields: 'card', includeCategories: true },
        { fields: 'card', includeCategories: true, mode: 'products' },
      ];
      for (const query of queries) {
        const result = yield* harness.runtime
          .runRead(catalogInvocation(query))
          .pipe(Effect.provideContext(readServices));
        expect(result).toMatchObject({
          homepageFeaturedProductIds: ['featured-id'],
          page: 1,
          pageSize: 24,
          products: [],
          revision: 7,
          total: 0,
          totalProducts: 0,
        });
        expect(result.categories?.map((category) => category.id)).toEqual(['z-root', 'b-child', 'a-root']);
      }
      expect(harness.snapshot().ownerQueries).toHaveLength(6);
    }),
  );

  suite.effect('category-only reads reject a cross-tenant principal before owner SQL', () =>
    Effect.gen(function* crossTenantCategories() {
      const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
      yield* Effect.promise(() => loadModule());
      const harness = yield* makeReadTestHarness({
        accessDecision: gate.bound,
        executeOwnerQuery: () => Effect.die('Cross-tenant owner SQL must not run'),
        operationTime,
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: merchandiseRegistration,
        scope: catalogScope,
      });
      const readServices = yield* Layer.build(harness.layer).pipe(
        Effect.provideService(AccessDecisionGate, gate.accessDecision),
      );
      const failure = yield* harness.runtime
        .runRead({
          ...catalogInvocation({ mode: 'categories' }),
          principal: { ...catalogScope, tenantId: '55555555-5555-4555-8555-555555555555' },
        })
        .pipe(Effect.provideContext(readServices), Effect.flip);
      expect(Schema.is(OperationContextDenied)(failure)).toBe(true);
      expect(harness.snapshot().ownerQueries).toEqual([]);
    }),
  );

  suite.effect('category-only reads of a company without a catalog head answer an empty tree at revision 0', () =>
    Effect.gen(function* missingCategoryHead() {
      const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
      const tables: string[] = [];
      yield* Effect.promise(() => loadModule());
      const harness = yield* makeReadTestHarness({
        accessDecision: gate.bound,
        executeOwnerQuery: ({ sql }) => {
          tables.push(catalogSource(sql) ?? 'other');
          return Effect.succeed([]);
        },
        operationTime,
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: merchandiseRegistration,
        scope: catalogScope,
      });
      const readServices = yield* Layer.build(harness.layer).pipe(
        Effect.provideService(AccessDecisionGate, gate.accessDecision),
      );
      const result = yield* harness.runtime
        .runRead(catalogInvocation({ mode: 'categories' }))
        .pipe(Effect.provideContext(readServices));
      expect(result).toMatchObject({ products: [], revision: 0 });
      // The head is read, never written: a read creates no catalog row.
      expect(tables[0]).toBe('catalog_heads');
    }),
  );
  suite.effect('unfinished bootstrap rejects category reads before any partial category data escapes', () =>
    Effect.gen(function* unfinishedBootstrap() {
      const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
      yield* Effect.promise(() => loadModule());
      const harness = yield* makeReadTestHarness({
        accessDecision: gate.bound,
        executeOwnerQuery: ({ sql }) => {
          expect(catalogSource(sql)).toBe('catalog_heads');
          return Effect.succeed([
            {
              aiChanges: null,
              bootstrapCheckpoint: { status: 'IMPORTING' },
              homepageFeaturedProductIds: [],
              revision: 0,
            },
          ]);
        },
        operationTime,
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: merchandiseRegistration,
        scope: catalogScope,
      });
      const readServices = yield* Layer.build(harness.layer).pipe(
        Effect.provideService(AccessDecisionGate, gate.accessDecision),
      );
      const failure = yield* harness.runtime
        .runRead(catalogInvocation({ mode: 'categories' }))
        .pipe(Effect.provideContext(readServices), Effect.flip);
      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      expect(harness.snapshot().ownerQueries).toHaveLength(1);
      expect(harness.snapshot().evidenceWrites).toBe(0);
    }),
  );
});

it('publishes the company-bound source catalog contracts and their exact receipt identity', () => {
  expect(merchandiseApi.groups.importSourceCatalogAction).toBeDefined();
  expect(merchandiseApi.groups.demoCatalogRevision).toBeDefined();
  expect(merchandiseApi.groups.demoOrderExport).toBeDefined();
  expect(importSourceCatalogAction.descriptor).toMatchObject({
    actionKey: 'demo.merchandise.import-source-catalog',
    legalEntityScope: 'required',
    owningModuleKey: 'demo.merchandise',
    schemaVersion: '1',
  });
  expect(importSourceCatalogAction.descriptor.payloadSchema).toBe(ImportSourceCatalogPayloadSchema);
  expect(demoCatalogRevisionRead.descriptor.legalEntityScope).toBe('required');
  expect(importSourceCatalogAction.descriptor.accessWorkload?.workloads).toEqual([SYMMY_DEMO_CATALOG_IMPORT_WORKLOAD]);
  expect(demoCatalogRevisionRead.descriptor.accessWorkload?.workloads).toEqual([SYMMY_DEMO_CATALOG_IMPORT_WORKLOAD]);
  expect(SYMMY_DEMO_CATALOG_IMPORT_WORKLOAD).toBe('demo.merchandise.symmy-catalog-import');
});

it('publishes the mounted owner endpoint and its exact company-scoped workload operation', () => {
  const descriptors = extractVerticalRuntimeSafeDescriptors(merchandiseBackendRegistration);
  const contract = descriptors.operationContracts.find(
    ({ operationKey }) => operationKey === 'demoOrderExport.execute',
  );
  expect(contract).toMatchObject({
    apiKey: 'demo.merchandise.demo-order-export',
    entrypoint: { authorization: { kind: 'protected' }, entrypointKey: demoOrderExportOperation.entrypointKey },
    schemaVersion: '1',
    workloadCarrier: {
      declarationKey: demoOrderExportOperation.declarationKey,
      workloads: [SYMMY_DEMO_ORDER_EXPORT_WORKLOAD],
    },
  });
  expect(SYMMY_DEMO_ORDER_EXPORT_WORKLOAD).toBe('demo.merchandise.symmy-order-export');
  expect(demoOrderExportRead.descriptor.legalEntityScope).toBe('required');
  expect(merchandiseApi.groups.demoOrderExport.endpoints.execute.path).toBe('/reads/demo-order-export');
  expect(merchandiseApi.groups.demoOrderExport.endpoints.execute.method).toBe('POST');
  expect(Layer.isLayer(demoOrderExportReadApiLive)).toBe(true);
  expect(executeDemoOrderExportWithAuthorization).toEqual(expect.any(Function));
});
