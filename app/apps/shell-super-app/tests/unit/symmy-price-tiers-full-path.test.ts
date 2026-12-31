import { createHash } from 'node:crypto';

import { CatalogSourceProductPageResponseSchema } from '@app/catalog/api/catalog-source-product-page';
import { DemoOrderExportOrderSchema } from '@app/merchandise/apis/demo-order-export';
import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import {
  SymmyVariantSalesTermsRequestSchema,
  SymmyVariantSalesTermsResponseSchema,
} from '@app/symmy-integration/api/symmy-variant-sales-terms';
import { OrderSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import {
  ApplyUpsertSourceProductCommandSchema,
  MerchandiseCommandSchema,
} from '@app/merchandise/contracts/apply-command';
import type { MerchandiseState } from '@app/merchandise/contracts/records';
import { evolveMerchandiseState, TEST_TAX } from '@app/merchandise/testing/state-evolution';
import {
  symmyProductVariantSalesTerms,
  symmyTestPriceContext,
} from '@app/symmy-integration/testing/variant-sales-terms';
import { copySymmyProductsToMerchandise } from '../../api/symmy/merchandise-copy.ts';
import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import { mapSymmyDemoOrder } from '../../api/symmy/demo-orders-contract.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

// The whole path of AKROS quantity discounts (UAT-AKROS-A): Symmy sends the base price and two breaks in
// `variants[].prices[]`, the admission keeps them for the Catalog Variant, the copy into the shop writes them with
// UpsertSourceProduct, and the cart, order, staff line and Symmy export all charge the tier of the whole line's
// quantity: 99 pieces at 1,00 Kč, 100 at 0,50 Kč and 500 at 0,20 Kč net.

const tenantId = '11111111-1111-4111-8111-111111111111';
const productId = '33333333-3333-4333-8333-333333333333';
const at = '2026-12-19T01:00:00.000Z';
const revision = 'a'.repeat(64);
const sku = 'UAT-AKROS-A';
const route = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  allowedOwnerOperations: [
    { entrypointKey: 'demo.merchandise.import-source-catalog', moduleId: 'demo.merchandise', schemaVersion: '1' },
    {
      entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
      moduleId: 'commerce.catalog',
      schemaVersion: '1',
    },
  ],
  issuerId: 'akros-abra',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  mappingVersion: 'mapping-1',
  routeId: '77777777-7777-4777-8777-777777777777',
  routeRevision: 'route-1',
  sourceMappingVersion: 'mapping-1',
  sourceNamespace: 'akros-abra',
  sourceRouteId: '88888888-8888-4888-8888-888888888888',
  sourceRouteRevision: 'route-1',
  tenantId,
});

/** What Symmy sends for UAT-AKROS-A: the three net prices of the base price table. */
const body = {
  products: [
    {
      identifier: { type: 'erpId', value: sku },
      lifecycle: 'ACTIVE',
      name: 'Quantity tiered fastener',
      variants: [
        {
          identifier: { type: 'variantId', value: sku },
          prices: [
            { amount: '1.00', currencyCode: 'CZK', minimumQuantity: '1' },
            { amount: '0.50', currencyCode: 'CZK', minimumQuantity: '100' },
            { amount: '0.20', currencyCode: 'CZK', minimumQuantity: '500' },
          ],
          sku,
        },
      ],
    },
  ],
};

/** The job store's own digest (SHA-256, hex), so the Variant id is the one the admission keeps the terms under. */
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const UpsertWriteSchema = Schema.Struct({ command: ApplyUpsertSourceProductCommandSchema });
const merchandiseActor = { principalId: '20000000-0000-4000-8000-000000000002', tenantId };
const apply = (state: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    actor: merchandiseActor,
    now: DateTime.makeUnsafe(at),
    resourceId,
    tax: TEST_TAX,
  });
const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/full-path/${audience}-api`,
  assertion: Redacted.make('full-path-assertion'),
  compositionRevision: revision,
});
const nativeShopRow: typeof MerchandiseCommandSchema.Encoded = {
  _tag: 'CreateProduct',
  active: true,
  category: 'Spojovací materiál',
  lowStockThreshold: 0,
  name: 'Tiered fastener',
  priceMinor: 100,
  published: true,
  sku,
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
};
const storefrontOrder = (
  quantity: number,
  expectedUnitPriceMinor: number,
  dryRun: boolean,
  clientRequestId: string,
): typeof MerchandiseCommandSchema.Encoded => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId,
  contact: { email: 'akros-e2e@example.com', name: 'AKROS-E2E full path' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  dryRun,
  lines: [{ expectedUnitPriceMinor, productId: 'native', quantity }],
  shippingMethod: 'PPL',
});

/** The Symmy export of a stored order keeps its unit net, and its line and shipping rows add up to its totals. */
const expectExportRowsAddUp = (order: typeof OrderSchema.Type) => {
  const exported = mapSymmyDemoOrder(
    Schema.decodeUnknownSync(DemoOrderExportOrderSchema)(Schema.encodeSync(OrderSchema)(order)),
  );
  const { shipping } = exported;
  const exportRows = [
    ...exported.lines.map((line) => ({
      netMinor: line.totalNetMinor,
      totalMinor: line.totalMinor,
      vatMinor: line.totalVatMinor,
    })),
    ...(shipping === undefined
      ? []
      : [
          {
            netMinor: shipping.netMinor,
            totalMinor: shipping.netMinor + (shipping.vatMinor ?? 0),
            vatMinor: shipping.vatMinor ?? 0,
          },
        ]),
  ];
  for (const row of exportRows) {
    expect(row.totalMinor).toBe(row.netMinor + row.vatMinor);
  }
  const sum = (pick: (row: (typeof exportRows)[number]) => number) =>
    exportRows.reduce((total, row) => total + pick(row), 0);
  expect(sum((row) => row.netMinor)).toBe(exported.totalNetMinor);
  expect(sum((row) => row.vatMinor)).toBe(exported.totalVatMinor);
  expect(sum((row) => row.totalMinor)).toBe(exported.totalMinor);
  expect((exported.vatSummary ?? []).reduce((total, row) => total + row.vatMinor, 0)).toBe(exported.totalVatMinor);
  expect(exported.lines[0]?.totalNetMinor ?? 0).toBe(
    (exported.lines[0]?.quantity ?? 0) * (exported.lines[0]?.unitPriceMinor ?? 0),
  );
};

it.effect(
  'a variant sent with quantity tiers charges 99 × 1,00, 100 × 0,50 and 500 × 0,20 Kč and exports adding rows',
  () =>
    Effect.gen(function* fullPath() {
      // 1. POST /products/batch: the public body becomes the admission's rows.
      const request = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema, { onExcessProperty: 'error' })(
        body,
      );
      const admitted = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'full-path-price-tiers',
        priceGroupFacts: [],
        products: yield* mapSymmyProductsBatchRequest(request),
        routeKey: 'productsBatch',
      });
      const rows = admitted.products;
      assert.isDefined(rows);
      // 2. The admission keeps the tiers per Catalog Variant (symmy_integration.variant_sales_terms).
      const statedAt = DateTime.makeUnsafe('2026-12-31T05:00:00.000Z');
      const kept = yield* symmyProductVariantSalesTerms({ digest, prices: symmyTestPriceContext, rows, tenantId });
      const [term] = kept;
      assert.isDefined(term);
      expect(term.salesTerms).toEqual({
        priceTiers: [
          { minimumQuantity: '100', priceNetMinor: 50 },
          { minimumQuantity: '500', priceNetMinor: 20 },
        ],
      });
      const { variantId } = term;

      // 3. The copy into the shop reads the kept terms and writes the tiers through UpsertSourceProduct.
      const created = yield* apply({ movements: [], orders: [], products: [] }, nativeShopRow, 'native');
      const stocked = yield* apply(
        created.state,
        { _tag: 'RecordStockMovement', delta: 1000, productId: 'native', reason: 'RECEIPT' },
        'receipt',
      );
      const before = stocked.state;
      const correlation = {
        issuerId: route.issuerId,
        mappingRevision: 'mapping-1',
        recordNamespace: route.sourceNamespace,
        routeScope: route.sourceRouteId ?? route.routeId,
      };
      const productRef = {
        moduleId: 'commerce.catalog',
        resourceId: productId,
        resourceType: 'commerce.catalog.product',
        tenantId,
      };
      const variantRef = {
        moduleId: 'commerce.catalog',
        resourceId: variantId,
        resourceType: 'commerce.catalog.variant',
        tenantId,
      };
      const catalogPage = yield* Schema.encodeEffect(CatalogSourceProductPageResponseSchema)(
        yield* Schema.decodeUnknownEffect(CatalogSourceProductPageResponseSchema)({
          count: 1,
          items: [
            {
              entityKind: 'PRODUCT',
              localizedDescriptions: [],
              localizedNames: [],
              originalActionInvocationId: '99999999-9999-4999-8999-999999999999',
              product: {
                catalogReady: true,
                createdAt: at,
                lifecycle: 'ACTIVE',
                name: 'Quantity tiered fastener',
                productRef,
                revision: 1,
                updatedAt: at,
                variants: [{ lifecycle: 'ACTIVE', productRef, variantId, variantRef }],
              },
              source: { ...correlation, recordId: `product:erpId:${sku}` },
              variantId,
              variantSources: [{ sku, source: { ...correlation, recordId: `variant:variantId:${sku}` }, variantId }],
            },
          ],
        }),
      );
      let requests = 0;
      const writes: unknown[] = [];
      const admission: SymmyIngressAdmission = {
        ...assertion('symmy-integration'),
        acquireOwnerAssertion: ({ audience }) => Effect.succeed(assertion(audience)),
        acquireRouteAssertion: () => Effect.succeed({ ...assertion('symmy-integration'), route }),
        newRequestIdentifier: Effect.sync(() => {
          requests += 1;
          return `full-path-${String(requests)}`;
        }),
      };
      const fakeFetch: typeof fetch = async (input, init) => {
        const call = new Request(input, init);
        const path = new URL(call.url).pathname;
        if (path.endsWith('/reads/catalog-source-product-page')) {
          return Response.json(catalogPage);
        }
        if (path.endsWith('/reads/external-price-source-scopes')) {
          return Response.json({ scopes: [] });
        }
        if (path.endsWith('/reads/symmy-variant-sales-terms')) {
          const asked = Schema.decodeUnknownSync(SymmyVariantSalesTermsRequestSchema)(await call.json());
          return Response.json(
            Schema.encodeSync(SymmyVariantSalesTermsResponseSchema)({
              items: kept.flatMap((entry) =>
                asked.variantIds.some((id) => id === entry.variantId) ? [{ ...entry, statedAt }] : [],
              ),
            }),
          );
        }
        if (path.endsWith('/merchandise/actions/import-source-catalog')) {
          writes.push(await call.json());
          return Response.json({
            entityIds: ['native'],
            revision: 1,
            sourceUpsert: { outcome: 'UPDATED', productId: 'native' },
          });
        }
        return Response.json({ detail: `Unexpected full-path request ${path}` }, { status: 500 });
      };
      const copied = yield* copySymmyProductsToMerchandise(admission, new Set([sku])).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      );
      expect(copied).toEqual({ outcomes: { CREATED: 0, REFUSED: 0, UNCHANGED: 0, UPDATED: 1 } });
      expect(writes).toHaveLength(1);
      const command = yield* Schema.encodeEffect(ApplyUpsertSourceProductCommandSchema)(
        (yield* Schema.decodeUnknownEffect(UpsertWriteSchema)(writes[0])).command,
      );
      expect(command.variants).toEqual([
        {
          catalogVariantId: variantId,
          priceTiers: [
            { minimumQuantity: 100, priceNetMinor: 50 },
            { minimumQuantity: 500, priceNetMinor: 20 },
          ],
          sku,
          termsStatedAt: DateTime.formatIso(statedAt),
        },
      ]);
      const written = yield* apply(before, command, 'copy');
      expect(written.sourceUpsert?.outcome).toBe('UPDATED');
      const shop = written.state;
      expect(shop.products[0]).toMatchObject({
        currentPriceMinor: 100,
        id: 'native',
        priceTiers: [
          { minimumQuantity: 100, priceExcludingVatMinor: 50, priceMinor: 61 },
          { minimumQuantity: 500, priceExcludingVatMinor: 20, priceMinor: 24 },
        ],
        sourcePriceTiers: true,
      });

      // 4. The storefront recap (dry run) and the placed order charge the whole line's tier price.
      const placedOrders = [];
      for (const [quantity, unitNet] of [
        [99, 100],
        [100, 50],
        [500, 20],
      ] as const) {
        const cart = yield* apply(
          shop,
          storefrontOrder(quantity, unitNet, true, `cart-line-${String(quantity)}`),
          `cart-line-${String(quantity)}`,
        );
        expect(cart.storefrontOrder?.outcome).toBe('VALID');
        expect(cart.storefrontOrder?.issues).toEqual([]);
        const placed = yield* apply(
          shop,
          storefrontOrder(quantity, unitNet, false, `order-line-${String(quantity)}`),
          `order-line-${String(quantity)}`,
        );
        expect(placed.storefrontOrder?.outcome).toBe('PLACED');
        const line = placed.state.orders.at(-1)?.lines[0];
        expect(line).toMatchObject({ quantity, sku, unitPriceMinor: unitNet });
        const order = placed.state.orders.at(-1);
        assert.isDefined(order);
        placedOrders.push(order);
      }
      const stale = yield* apply(shop, storefrontOrder(100, 100, true, 'stale-line-100'), 'stale-line-100');
      expect(stale.storefrontOrder?.issues[0]).toMatchObject({
        code: 'PRICE_CHANGED',
        currentUnitPriceMinor: 50,
        expectedUnitPriceMinor: 100,
      });

      // 5. The Symmy order export keeps the tier unit net and its rows add up to the order total.
      for (const order of placedOrders) {
        expectExportRowsAddUp(order);
      }
    }),
);
