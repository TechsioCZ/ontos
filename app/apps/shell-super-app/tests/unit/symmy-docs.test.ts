import { SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import { Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyCustomerGroupsBatchRequestSchema } from '../../api/symmy/customer-groups-batch-request-contract.ts';
import { SymmyCustomersBatchRequestSchema } from '../../api/symmy/customers-batch-request-contract.ts';
import {
  SymmyDemoCategoriesBatchRequestSchema,
  SymmyDemoMediaUploadRequestSchema,
  SymmyDemoProductsBatchRequestSchema,
  SymmyDemoProductUpdatesSchema,
} from '../../api/symmy/demo-catalog-contract.ts';
import { SymmyDemoOrderErpImportRequestSchema } from '../../api/symmy/demo-orders-contract.ts';
import {
  SymmyDemoOrderErpStateRequestSchema,
  SymmyDemoOrderErpStateResponseSchema,
} from '../../api/symmy/demo-order-erp-state-contract.ts';
import {
  SymmyDemoOrderErpDocumentRequestSchema,
  SymmyDemoOrderErpDocumentResponseSchema,
} from '../../api/symmy/demo-order-erp-documents-contract.ts';
import { SymmyFixtureJobStatusSchema } from '../../api/symmy/contract.ts';
import { symmyDocumentedRoutes, symmyOpenApiDocument } from '../../api/symmy/docs.ts';
import { SymmyGroupCustomersBatchRequestSchema } from '../../api/symmy/group-customers-batch-request-contract.ts';
import { SymmyPriceListsBatchRequestSchema } from '../../api/symmy/price-lists-batch-upsert-request-contract.ts';
import { SymmyPriceListPricesBatchRequestSchema } from '../../api/symmy/price-lists-prices-batch-request-contract.ts';
import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import { mapSymmyStockBatchRequest } from '../../api/symmy/stock-batch-public-contract.ts';
import { SymmyStockBatchRequestSchema } from '../../api/symmy/stock-batch-request-contract.ts';

// The HTTP layer decodes with excess properties rejected; a documented request must hold under the same options.
const accepted = <Request, Encoded>(schema: Schema.Codec<Request, Encoded>, body: typeof Schema.Json.Type) =>
  Result.isSuccess(Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(body));

const isObjectSchema = Schema.is(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)) }),
);
const isUnionSchema = Schema.is(Schema.Struct({ anyOf: Schema.Array(Schema.Unknown) }));

/** The documented schema of one field of a route's JSON body, whichever member of a body union holds it. */
const documentedBodyField = (path: string, field: string) => {
  const body: unknown = symmyOpenApiDocument.paths[path]?.post?.requestBody?.content['application/json']?.schema;
  return (isUnionSchema(body) ? body.anyOf : [body])
    .filter(isObjectSchema)
    .flatMap(({ properties }) => (properties[field] === undefined ? [] : [properties[field]]));
};

describe('Symmy API documentation', () => {
  it('documents requests the routes accept as they stand', () => {
    const { customerGroupsBatch, inventoryStockBatch, priceListPricesBatch, priceListsBatchUpsert, productsBatch } =
      symmyDocumentedRoutes;
    expect(accepted(SymmyProductsBatchRequestSchema, productsBatch.requestExamples.dimensions.value)).toBe(true);
    expect(accepted(SymmyProductsBatchRequestSchema, productsBatch.requestExamples.newProduct.value)).toBe(true);
    expect(accepted(SymmyProductsBatchRequestSchema, productsBatch.requestExamples.priceChange.value)).toBe(true);
    expect(accepted(SymmyProductsBatchRequestSchema, productsBatch.requestExamples.orderMultiple.value)).toBe(true);
    expect(accepted(SymmyProductsBatchRequestSchema, productsBatch.requestExamples.quantityTiers.value)).toBe(true);
    expect(accepted(SymmyProductsBatchRequestSchema, productsBatch.requestExamples.unitOfMeasure.value)).toBe(true);
    expect(accepted(SymmyStockBatchRequestSchema, inventoryStockBatch.requestExamples.stock.value)).toBe(true);
    expect(accepted(SymmyCustomerGroupsBatchRequestSchema, customerGroupsBatch.requestExamples.group.value)).toBe(true);
    expect(accepted(SymmyPriceListsBatchRequestSchema, priceListsBatchUpsert.requestExamples.list.value)).toBe(true);
    expect(accepted(SymmyPriceListPricesBatchRequestSchema, priceListPricesBatch.requestExamples.price.value)).toBe(
      true,
    );
    expect(
      accepted(
        SymmyCustomersBatchRequestSchema,
        symmyDocumentedRoutes.customersBatch.requestExamples.organization.value,
      ),
    ).toBe(true);
    expect(
      accepted(
        SymmyGroupCustomersBatchRequestSchema,
        symmyDocumentedRoutes.customerGroupCustomersBatch.requestExamples.members.value,
      ),
    ).toBe(true);
    expect(
      accepted(
        SymmyDemoCategoriesBatchRequestSchema,
        symmyDocumentedRoutes.demoCategories.requestExamples.category.value,
      ),
    ).toBe(true);
    expect(
      accepted(
        SymmyDemoProductsBatchRequestSchema,
        symmyDocumentedRoutes.demoCatalogProducts.requestExamples.product.value,
      ),
    ).toBe(true);
    expect(
      accepted(SymmyDemoProductUpdatesSchema, symmyDocumentedRoutes.demoCatalogUpdates.requestExamples.update.value),
    ).toBe(true);
    expect(
      accepted(SymmyDemoMediaUploadRequestSchema, symmyDocumentedRoutes.demoMedia.requestExamples.image.value),
    ).toBe(true);
    for (const example of Object.values(symmyDocumentedRoutes.demoOrderErpImport.requestExamples)) {
      expect(accepted(SymmyDemoOrderErpImportRequestSchema, example.value)).toBe(true);
    }
    const { demoOrderErpState } = symmyDocumentedRoutes;
    for (const example of Object.values(demoOrderErpState.requestExamples)) {
      expect(accepted(SymmyDemoOrderErpStateRequestSchema, example.value)).toBe(true);
    }
    expect(accepted(SymmyDemoOrderErpStateResponseSchema, demoOrderErpState.responseExample)).toBe(true);
    const { demoOrderErpDocument } = symmyDocumentedRoutes;
    expect(accepted(SymmyDemoOrderErpDocumentRequestSchema, demoOrderErpDocument.requestExamples.invoice.value)).toBe(
      true,
    );
    expect(accepted(SymmyDemoOrderErpDocumentResponseSchema, demoOrderErpDocument.responseExample)).toBe(true);
  });

  it('describes only the working routes, each behind the API key', () => {
    const spec = symmyOpenApiDocument;
    expect(Object.keys(spec.paths).toSorted()).toEqual(
      [
        SYMMY_ROUTES.adminCustomerExport.path,
        SYMMY_ROUTES.adminProducts.path,
        SYMMY_ROUTES.adminCustomers.path,
        SYMMY_ROUTES.customersBatch.path,
        SYMMY_ROUTES.customerGroupCustomersBatch.path,
        SYMMY_ROUTES.customerGroupsBatch.path,
        SYMMY_ROUTES.inventoryStockBatch.path,
        SYMMY_ROUTES.job.path,
        SYMMY_ROUTES.priceListPricesBatch.path,
        SYMMY_ROUTES.priceLists.path,
        SYMMY_ROUTES.priceListsBatchUpsert.path,
        SYMMY_ROUTES.productsBatch.path,
        '/api/symmy/v1/orders',
        '/api/symmy/v1/orders/{id}',
        '/api/symmy/v1/orders/{id}/erp-import',
        '/api/symmy/v1/orders/{id}/erp-state',
        '/api/symmy/v1/orders/{id}/erp-documents',
        '/api/symmy/v1/categories/batch',
        '/api/symmy/v1/catalog/products/batch',
        '/api/symmy/v1/catalog/products',
        '/api/symmy/v1/catalog/products/update-batch',
        '/api/symmy/v1/products/media',
        '/api/symmy/v1/catalog/revision',
      ].toSorted(),
    );
    expect(spec.security).toEqual([{ SymmyApiKey: [] }]);
    expect(spec.components.securitySchemes).toEqual({
      SymmyApiKey: { in: 'header', name: 'x-api-key', type: 'apiKey' },
    });
    expect(JSON.stringify(spec.paths[SYMMY_ROUTES.productsBatch.path])).not.toContain('"name":"x-api-key"');
  });

  it('keeps the native catalog schemas, bounded paging and company-scoped API-key security visible', () => {
    const spec = symmyOpenApiDocument;
    for (const item of Object.values(spec.paths)) {
      for (const operation of [item.get, item.post]) {
        if (operation !== undefined) {
          expect(operation.security).toEqual([{ SymmyApiKey: [] }]);
        }
      }
    }
    for (const path of ['/api/symmy/v1/categories/batch', '/api/symmy/v1/catalog/products/batch']) {
      expect(JSON.stringify(spec.paths[path]?.post?.requestBody)).toContain('expectedRevision');
      expect(JSON.stringify(spec.paths[path]?.post?.responses)).toContain('200');
    }
    expect(JSON.stringify(spec.paths['/api/symmy/v1/products/media']?.post?.requestBody)).toContain('productId');
    expect(JSON.stringify(spec.paths['/api/symmy/v1/orders']?.get?.parameters)).toContain('limit');
    expect(spec.paths['/api/symmy/v1/orders/{id}']?.get?.responses).toHaveProperty('404');
    expect(JSON.stringify(spec.paths['/api/symmy/v1/catalog/revision']?.get?.responses)).toContain('revision');
  });

  it('documents the pages of a finished job: the cursor to send, the one to look for and no page size', () => {
    const read = symmyOpenApiDocument.paths[SYMMY_ROUTES.job.path]?.get;
    expect(read?.parameters.map(({ in: place, name, required }) => ({ name, place, required }))).toEqual([
      { name: 'id', place: 'path', required: true },
      { name: 'cursor', place: 'query', required: false },
    ]);
    expect(JSON.stringify(read?.responses['200'])).toContain('nextCursor');
    expect(accepted(SymmyFixtureJobStatusSchema, symmyDocumentedRoutes.job.responseExample)).toBe(true);
    const guide = symmyOpenApiDocument.info.description ?? '';
    for (const told of ['?cursor=', '`nextCursor`', '`job.items`', '`job.itemCounts`', '`not_accepted`']) {
      expect(guide).toContain(told);
    }
  });

  it('maps personal pickup to ABRA by its branch and never defaults a missing one', () => {
    const guide = symmyOpenApiDocument.info.description ?? '';
    for (const [branch, transport, code] of [
      ['001', '2000000101', '01'],
      ['011', '2700000101', 'oo'],
      ['006', '9A00000101', 'ou'],
    ]) {
      expect(guide).toMatch(new RegExp(`\\| \`${branch}\` \\|[^|]+\\| \`${transport}\` \\| \`${code}\``, 'u'));
    }
    expect(guide).toContain('| missing | | none: report the order `rejected` | |');
  });

  it('documents every batch array without a limit on its rows', () => {
    const batchArrays = [
      [SYMMY_ROUTES.productsBatch.path, 'products'],
      [SYMMY_ROUTES.inventoryStockBatch.path, 'stock'],
      [SYMMY_ROUTES.customersBatch.path, 'customers'],
      [SYMMY_ROUTES.customerGroupsBatch.path, 'customerGroups'],
      [SYMMY_ROUTES.customerGroupCustomersBatch.path, 'customers'],
      [SYMMY_ROUTES.priceListsBatchUpsert.path, 'priceLists'],
      [SYMMY_ROUTES.priceListPricesBatch.path, 'prices'],
      ['/api/symmy/v1/categories/batch', 'categories'],
      ['/api/symmy/v1/catalog/products/batch', 'products'],
      ['/api/symmy/v1/catalog/products/update-batch', 'products'],
    ] as const;
    for (const [path, field] of batchArrays) {
      const arrays = documentedBodyField(path, field);
      expect(arrays, path).toHaveLength(1);
      expect(arrays[0], path).toMatchObject({ minItems: 1, type: 'array' });
      expect(arrays[0], path).not.toHaveProperty('maxItems');
    }
  });

  it('keeps the limits inside one row that the guide names', () => {
    const [products] = documentedBodyField('/api/symmy/v1/catalog/products/batch', 'products');
    expect(products).toMatchObject({
      items: { properties: { images: { maxItems: 20 }, variants: { maxItems: 1000 } } },
    });
    const [customers] = documentedBodyField(SYMMY_ROUTES.customersBatch.path, 'customers');
    const customer = {
      properties: {
        addresses: { maxItems: 10 },
        contacts: { maxItems: 10 },
        officialIdentifiers: { maxItems: 20 },
      },
    };
    expect(customers).toMatchObject({
      items: { anyOf: [customer, { properties: { ...customer.properties, vatPayer: { type: 'boolean' } } }] },
    });
  });

  it('publishes the three ERP quantity thresholds on one active variant', () => {
    expect(symmyDocumentedRoutes.productsBatch.requestExamples.quantityTiers.value).toMatchObject({
      products: [
        {
          lifecycle: 'ACTIVE',
          variants: [
            {
              prices: [
                { amount: '1.00', currencyCode: 'CZK', minimumQuantity: '1' },
                { amount: '0.50', currencyCode: 'CZK', minimumQuantity: '100' },
                { amount: '0.20', currencyCode: 'CZK', minimumQuantity: '500' },
              ],
              sku: 'SYMMY-TEST-TIERS',
            },
          ],
        },
      ],
    });
  });

  it.effect('pairs physical balances with the imported variants, not the parent keys or the pack sizes', () =>
    Effect.gen(function* matchBalances() {
      const { orderMultiple, quantityTiers } = symmyDocumentedRoutes.productsBatch.requestExamples;
      const request = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema)({
        products: [...quantityTiers.value.products, ...orderMultiple.value.products],
      });
      const products = yield* mapSymmyProductsBatchRequest(request);
      const stock = mapSymmyStockBatchRequest(
        yield* Schema.decodeUnknownEffect(SymmyStockBatchRequestSchema)(
          symmyDocumentedRoutes.inventoryStockBatch.requestExamples.stock.value,
        ),
      );
      const variants = products.flatMap((product) => product.variants);
      expect(stock).toHaveLength(variants.length);
      expect(
        variants.map(({ identifier, salesTerms, unitCode }) => ({
          amount: stock.find(({ itemKey }) => itemKey === identifier.value)?.quantity.amount,
          salesTerms,
          unitCode,
        })),
      ).toMatchObject([
        {
          amount: '5000',
          salesTerms: { minimumQuantity: '1', orderMultiple: '1', packageQuantity: '1000' },
          unitCode: 'ks',
        },
        {
          amount: '39',
          salesTerms: { minimumQuantity: '30', orderMultiple: '20', packageQuantity: null },
          unitCode: 'ks',
        },
      ]);
    }),
  );
});
