import type { Schema } from 'effect';

const catalogModule = 'commerce.catalog';

export const internalProductSource = {
  additionalVariantIdentifier: 'INTERNAL_C14_ADDITIONAL_VARIANT_A',
  initialVariantIdentifier: 'INTERNAL_C14_INITIAL_VARIANT_A',
  issuerId: 'INTERNAL_C14_NATIVE_ISSUER',
  mappingVersion: 'INTERNAL_C14_MAPPING_V1',
  namespace: 'INTERNAL_C14_PRODUCTS',
  productIdentifier: 'INTERNAL_C14_PRODUCT_A',
  routeRevision: 'INTERNAL_C14_ROUTE_V1',
} as const;

/** The source record ids the admission derives from the public SKUs. */
export const productRecordId = (sku: string) => `product:sku:${sku}`;
export const variantRecordId = (sku: string) => `variant:sku:${sku}`;

const operation = (moduleId: string, entrypointKey: string, schemaVersion: string) => ({
  entrypointKey,
  moduleId,
  schemaVersion,
});
export const createProductOperation = operation(catalogModule, 'commerce.catalog.create-product', '2');
const bindInitialVariantOperation = operation(catalogModule, 'commerce.catalog.bind-initial-variant-source', '1');
const correctProductOperation = operation(catalogModule, 'commerce.catalog.correct-product', '1');
export const createVariantOperation = operation(catalogModule, 'commerce.catalog.create-variant', '2');
export const updateProductOperation = operation(catalogModule, 'commerce.catalog.update-product', '1');
export const variantFactsOperation = operation(catalogModule, 'commerce.catalog.set-variant-localized-facts', '1');
export const confirmGtinOperation = operation(catalogModule, 'commerce.catalog.confirm-gtin', '1');
const catalogSourceProductsRead = operation(catalogModule, 'commerce.catalog.api.catalog-source-products', '1');
const productImportStateRead = operation(catalogModule, 'commerce.catalog.api.product-import-state', '1');
export const definePriceOperation = operation('commerce.pricing', 'commerce.pricing.define-price', '2');

const enrolled = (entityKind: string, ...operations: readonly ReturnType<typeof operation>[]) => ({
  effects: operations.map((enrolledOperation, index) => ({
    effectKey: `authority-${index}`,
    operation: enrolledOperation,
  })),
  itemKey: `enrolled-${entityKind.toLowerCase()}`,
  source: {
    entityKind,
    issuerId: internalProductSource.issuerId,
    sourceNamespace: internalProductSource.namespace,
    sourceRecordId: `enrollment-${entityKind.toLowerCase()}`,
  },
});

/** What the price assertions of the route name: the grant refs and the one default scope and unit basis. */
export const internalProductPriceSource = (input: {
  readonly marketId: string;
  readonly unitRef: typeof Schema.Json.Type;
}) => ({
  defaults: {
    commercialScope: { channelId: 'B2C', marketId: input.marketId },
    unitBasis: { quantity: '1', unitRef: input.unitRef },
  },
  mapping: {
    mappingContractRef: 'INTERNAL_C14_PRICE_MAPPING',
    mappingContractVersion: internalProductSource.mappingVersion,
  },
  sourceAuthority: { sourceAuthorityRef: 'INTERNAL_C14_PRICE_AUTHORITY', sourceAuthorityVersion: 'v1' },
});

/** The route enrolls operations and grant refs, never a product, a variant or a price: the admission builds the plan. */
export const makeInternalC14ProductRouteTemplate = (input: {
  readonly marketId: string;
  readonly sourceRouteId: string;
  readonly unitRef: typeof Schema.Json.Type;
}) => ({
  items: [
    enrolled(
      'PRODUCT',
      createProductOperation,
      bindInitialVariantOperation,
      correctProductOperation,
      updateProductOperation,
      catalogSourceProductsRead,
      // A batch naming a held product compares with and fences its writes on what Catalog holds.
      productImportStateRead,
    ),
    enrolled('VARIANT', createVariantOperation, variantFactsOperation, confirmGtinOperation),
    enrolled('PRICE', definePriceOperation),
  ],
  priceSource: internalProductPriceSource(input),
  pricingSourceSystem: { ownerModuleId: 'external.internal-c14', sourceSystemRef: 'INTERNAL_C14_PRICE_SOURCE_SYSTEM' },
  sourceMappingVersion: internalProductSource.mappingVersion,
  sourceRouteId: input.sourceRouteId,
  sourceRouteRevision: internalProductSource.routeRevision,
});

const internalProductName = 'INTERNAL_C14 native Product';

/**
 * The public body of the first job: a product with an initial variant (localized text and a price) and a further
 * variant, plus what no route writes: a localized Product text and a variant lifecycle.
 */
export const makeInternalC14ProductBody = (): Schema.Json => ({
  products: [
    {
      localized: [{ locale: 'en', name: internalProductName }],
      name: internalProductName,
      sku: internalProductSource.productIdentifier,
      variants: [
        {
          localized: [{ locale: 'en', name: 'INTERNAL_C14 initial Variant' }],
          prices: [{ amount: '25', currencyCode: 'CZK' }],
          sku: internalProductSource.initialVariantIdentifier,
        },
        {
          lifecycle: 'ACTIVE',
          sku: internalProductSource.additionalVariantIdentifier,
        },
      ],
    },
  ],
});

/** The same source product and variants, sent again under a new key: only what differs is written. */
export const makeInternalC14ReplayBody = (extraVariants: readonly (typeof Schema.Json.Type)[] = []) => ({
  products: [
    {
      name: internalProductName,
      sku: internalProductSource.productIdentifier,
      variants: [{ sku: internalProductSource.initialVariantIdentifier }, ...extraVariants],
    },
  ],
});
