import { createHash } from 'node:crypto';

import { CatalogSourceProductPageResponseSchema } from '@app/catalog/api/catalog-source-product-page';
import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import {
  SymmyVariantSalesTermsRequestSchema,
  SymmyVariantSalesTermsResponseSchema,
} from '@app/symmy-integration/api/symmy-variant-sales-terms';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import {
  ApplyUpsertSourceProductCommandSchema,
  MerchandiseCommandSchema,
} from '@app/merchandise/contracts/apply-command';
import type { MerchandiseState } from '@app/merchandise/contracts/records';
import { evolveMerchandiseState, TEST_TAX } from '@app/merchandise/testing/state-evolution';
import { symmyProductVariantSalesTerms } from '@app/symmy-integration/testing/variant-sales-terms';
import { copySymmyProductsToMerchandise } from '../../api/symmy/merchandise-copy.ts';
import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

// The whole path of Abra's indivisible quantity: Symmy sends `packaging.orderMultiple` in POST /products/batch, the
// admission keeps it for the Catalog Variant the job writes, the copy into the shop reads it beside the owners' state,
// and the shop's cart check and order placement refuse 2 pieces and take 10. OBJ-2026-0016 (2 pieces of
// 10799700035025, sold only by 10 in Abra) is the kind of order this stops.

const tenantId = '11111111-1111-4111-8111-111111111111';
const productId = '33333333-3333-4333-8333-333333333333';
const at = '2026-12-18T01:00:00.000Z';
const revision = 'a'.repeat(64);
const sku = '10799700035025';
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

/** What Symmy sends for the Abra card whose main unit has x_indivisiblequantity 10. */
const body = {
  products: [
    {
      identifier: { type: 'erpId', value: 'OC60000101' },
      lifecycle: 'ACTIVE',
      name: 'Sold only by ten',
      seoTitle: 'Titulek z ABRY',
      variants: [
        {
          identifier: { type: 'variantId', value: 'OC60000101' },
          packaging: { discountsExcluded: false, lengthMm: '1000', orderMultiple: '10', weightGrams: '7.07' },
          sku,
        },
      ],
    },
  ],
};

/** The job store's own digest (SHA-256, hex), so the Variant id is the one the admission keeps the terms under. */
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));

/** The import Action's body as far as this test reads it: its source upsert command. */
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

/** The AKROS shop row of the item, as staff created it: no order rule of its own. */
const nativeShopRow: typeof MerchandiseCommandSchema.Encoded = {
  _tag: 'CreateProduct',
  active: true,
  category: 'Spojovací materiál',
  lowStockThreshold: 0,
  name: 'Shop title',
  priceMinor: 308,
  published: true,
  sku,
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
};
const storefrontOrder = (
  quantity: number,
  dryRun: boolean,
): Extract<typeof MerchandiseCommandSchema.Encoded, { _tag: 'PlaceStorefrontOrder' }> => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: `full-path-${String(quantity)}-${String(dryRun)}`,
  contact: { email: 'akros-e2e@example.com', name: 'AKROS-E2E full path' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  dryRun,
  lines: [{ expectedUnitPriceMinor: 308, productId: 'native', quantity }],
  shippingMethod: 'PPL',
});

it.effect('a variant sent with order multiple 10 is refused at 2 pieces and ordered at 10', () =>
  Effect.gen(function* fullPath() {
    // 1. POST /products/batch: the public body, decoded as the route decodes it, becomes the admission's rows.
    const request = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema, { onExcessProperty: 'error' })(
      body,
    );
    const admitted = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
      idempotencyKey: 'full-path-order-multiple',
      priceGroupFacts: [],
      products: yield* mapSymmyProductsBatchRequest(request),
      routeKey: 'productsBatch',
    });
    const rows = admitted.products;
    assert.isDefined(rows);
    // 2. The admission keeps the terms per Catalog Variant (symmy_integration.variant_sales_terms).
    const statedAt = DateTime.makeUnsafe('2026-12-31T05:00:00.000Z');
    const seoTitleStatedAt = DateTime.formatIso(statedAt);
    const kept = yield* symmyProductVariantSalesTerms({ digest, prices: Option.none(), rows, tenantId });
    const [term] = kept;
    assert.isDefined(term);
    expect(term.salesTerms).toEqual({
      discountsExcluded: false,
      lengthMm: '1000',
      orderMultiple: '10',
      seoTitle: 'Titulek z ABRY',
      weightGrams: '7.07',
    });
    const { variantId } = term;

    // 3. The copy into the shop reads Catalog's product and the kept terms, and writes the shop row it links by SKU.
    const created = yield* apply({ movements: [], orders: [], products: [] }, nativeShopRow, 'native');
    const stocked = yield* apply(
      created.state,
      { _tag: 'RecordStockMovement', delta: 500, productId: 'native', reason: 'RECEIPT' },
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
              name: 'Sold only by ten',
              productRef,
              revision: 1,
              updatedAt: at,
              variants: [{ lifecycle: 'ACTIVE', productRef, variantId, variantRef }],
            },
            source: { ...correlation, recordId: 'product:erpId:OC60000101' },
            variantId,
            variantSources: [{ sku, source: { ...correlation, recordId: 'variant:variantId:OC60000101' }, variantId }],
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
              asked.variantIds.some((id) => id === entry.variantId)
                ? [{ ...entry, salesTerms: { ...entry.salesTerms, seoTitleStatedAt }, statedAt }]
                : [],
            ),
          }),
        );
      }
      if (path.endsWith('/merchandise/actions/import-source-catalog')) {
        // The owner applies the write after the copy run, below, exactly as sent.
        writes.push(await call.json());
        return Response.json({
          entityIds: ['native'],
          revision: 1,
          sourceUpsert: { outcome: 'UPDATED', productId: 'native' },
        });
      }
      return Response.json({ detail: `Unexpected full-path request ${path}` }, { status: 500 });
    };
    const copied = yield* copySymmyProductsToMerchandise(admission, new Set(['OC60000101'])).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );
    expect(copied).toEqual({ outcomes: { CREATED: 0, REFUSED: 0, UNCHANGED: 0, UPDATED: 1 } });
    expect(writes).toHaveLength(1);
    // The write is the source upsert the import Action takes; decoding it as that command proves the kind.
    const command = yield* Schema.encodeEffect(ApplyUpsertSourceProductCommandSchema)(
      (yield* Schema.decodeUnknownEffect(UpsertWriteSchema)(writes[0])).command,
    );
    expect(command.variants).toEqual([
      {
        catalogVariantId: variantId,
        discountsExcluded: false,
        lengthMm: 1000,
        orderMultiple: 10,
        seoTitle: { statedAt: seoTitleStatedAt, text: 'Titulek z ABRY' },
        sku,
        termsStatedAt: DateTime.formatIso(statedAt),
        weightGrams: 7.07,
      },
    ]);
    const written = yield* apply(before, command, 'copy');
    expect(written.sourceUpsert?.outcome).toBe('UPDATED');
    const shop = written.state;
    expect(shop.products[0]).toMatchObject({
      discountsExcluded: false,
      id: 'native',
      lengthMm: Option.some(1000),
      minimumQuantity: 10,
      orderQuantityMode: 'MINIMUM_MULTIPLE',
      seoTitle: 'Titulek z ABRY',
      sourceOrderMultiple: 10,
      weightGrams: Option.some(7.07),
    });

    // 4. The storefront: the cart check (dry run) and the order itself refuse 2 pieces and take 10.
    const buyer = storefrontOrder(10, false);
    const discounted = yield* apply(
      shop,
      {
        ...buyer,
        customerAccountId: 'customer-1',
        lines: buyer.lines.map((line) => ({ ...line, dealerDiscountBps: 1000, expectedUnitPriceMinor: 277 })),
      },
      'buyer-10',
    );
    expect(discounted.state.orders[0]?.lines[0]?.dealerDiscount).toEqual({ baseNetMinor: 308, bps: 1000 });
    const cartTwo = yield* apply(shop, storefrontOrder(2, true), 'cart-2');
    expect(cartTwo.storefrontOrder?.outcome).toBe('REJECTED');
    expect(cartTwo.storefrontOrder?.issues.map(({ code }) => code)).toEqual(['MINIMUM_QUANTITY']);
    const orderTwo = yield* apply(shop, storefrontOrder(2, false), 'order-2');
    expect(orderTwo.storefrontOrder?.outcome).toBe('REJECTED');
    expect(orderTwo.state.orders).toEqual([]);
    const cartTen = yield* apply(shop, storefrontOrder(10, true), 'cart-10');
    expect(cartTen.storefrontOrder?.issues).toEqual([]);
    expect(cartTen.storefrontOrder?.outcome).toBe('VALID');
    const orderTen = yield* apply(shop, storefrontOrder(10, false), 'order-10');
    expect(orderTen.storefrontOrder?.outcome).toBe('PLACED');
    expect(orderTen.state.orders[0]?.lines[0]).toMatchObject({ quantity: 10, sku });
  }),
);
