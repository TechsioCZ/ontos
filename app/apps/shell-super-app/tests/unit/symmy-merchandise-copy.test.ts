import {
  CatalogSourceProductPageRequestSchema,
  CatalogSourceProductPageResponseSchema,
  CatalogSourceProductPageForbiddenProblemSchema,
} from '@app/catalog/api/catalog-source-product-page';
import {
  CatalogVariantOnHandPageRequestSchema,
  CatalogVariantStockPositionSchema,
} from '@app/inventory/api/catalog-variant-on-hand-page';
import { ApplyUpsertSourceProductCommandSchema } from '@app/merchandise/contracts/apply-command';
import { CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import { exactHundredthsOf } from '@app/pricing-contracts/domain/exact-decimal';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';
import {
  copySymmyProductsToMerchandise,
  copySymmyStockToMerchandise,
  scheduleSymmyMerchandiseCopy,
  symmyNetPricesOf,
  symmyStockObservations,
  symmyUpsertSourceProductCommand,
} from '../../api/symmy/merchandise-copy.ts';
import {
  SymmyInternalProductsProjectionSchema,
  SymmyQualifiedReadIdSchema,
} from '../../api/symmy/read-projection-contracts.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';
import { projectSymmySourceProducts } from '../../api/symmy/source-read-projections.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productId = '33333333-3333-4333-8333-333333333333';
const variantId = '44444444-4444-4444-8444-444444444444';
const at = '2026-11-20T10:00:00.000Z';
const revision = 'a'.repeat(64);
const route = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  allowedOwnerOperations: [
    { entrypointKey: 'demo.merchandise.import-source-catalog', moduleId: 'demo.merchandise', schemaVersion: '1' },
    {
      entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
      moduleId: 'commerce.catalog',
      schemaVersion: '1',
    },
  ],
  issuerId: 'copy-fixture',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  mappingVersion: 'mapping-1',
  routeId: '77777777-7777-4777-8777-777777777777',
  routeRevision: 'route-1',
  sourceMappingVersion: 'mapping-1',
  sourceNamespace: 'copy-fixture',
  sourceRouteId: '88888888-8888-4888-8888-888888888888',
  sourceRouteRevision: 'route-1',
  tenantId,
});
const sourceItem = () => {
  const productRef = {
    moduleId: 'commerce.catalog',
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  };
  const projection = Schema.decodeUnknownSync(SymmyInternalProductsProjectionSchema)({
    contractVersion: 'INTERNAL_C14',
    count: 1,
    limit: 100,
    offset: 0,
    products: [
      {
        id: `~c14r1.${'a'.repeat(43)}`,
        localizedDescriptions: [],
        localizedNames: [],
        product: {
          catalogReady: false,
          createdAt: at,
          description: ' Source description ',
          lifecycle: 'DRAFT',
          name: ' Source title ',
          productRef,
          revision: 1,
          updatedAt: at,
          variants: [
            {
              lifecycle: 'WORK_IN_PROGRESS',
              productRef,
              variantId,
              variantRef: {
                moduleId: 'commerce.catalog',
                resourceId: variantId,
                resourceType: 'commerce.catalog.variant',
                tenantId,
              },
            },
          ],
        },
        source_record_id: 'product:erpId:ERP-1',
        variantSources: [
          {
            id: `~c14r1.${'b'.repeat(43)}`,
            sku: 'ERP-V1',
            source_record_id: 'variant:variantId:opaque-realization-1',
            variantId,
          },
        ],
      },
    ],
    projection: 'products',
    unsupported_fields: ['tax', 'assortment', 'prices', 'stock'],
  });
  const [item] = projection.products;
  assert.isOk(item);
  return item;
};

it('maps accepted source figures and keeps the source timestamp in its wire format', () => {
  const command = symmyUpsertSourceProductCommand(
    sourceItem(),
    new Map([[variantId, { priceNetMinor: 1234, stockOnHand: '5' }]]),
  );
  expect(command).toMatchObject({
    catalogProductId: productId,
    description: 'Source description',
    erpCode: 'ERP-1',
    lifecycle: 'DRAFT',
    name: 'Source title',
    sourceUpdatedAt: at,
    variants: [{ catalogVariantId: variantId, priceNetMinor: 1234, sku: 'ERP-V1', stockOnHand: 5 }],
  });
});

it('carries the ERP order multiple the integration kept: a number, null for none, nothing when never stated', () => {
  const item = sourceItem();
  const variantsOf = (orderMultiple?: string | null) =>
    symmyUpsertSourceProductCommand(
      item,
      new Map([
        [variantId, orderMultiple === undefined ? { priceNetMinor: 1234 } : { orderMultiple, priceNetMinor: 1234 }],
      ]),
    )?.variants;
  expect(variantsOf('10')).toEqual([
    { catalogVariantId: variantId, orderMultiple: 10, priceNetMinor: 1234, sku: 'ERP-V1' },
  ]);
  expect(variantsOf('0.25')?.[0]?.orderMultiple).toBe(0.25);
  expect(variantsOf(null)?.[0]?.orderMultiple).toBeNull();
  expect(variantsOf()?.[0]).not.toHaveProperty('orderMultiple');
  const packed = symmyUpsertSourceProductCommand(
    item,
    new Map([[variantId, { packageQuantity: '100', priceNetMinor: 1234 }]]),
  )?.variants[0];
  expect(packed).toMatchObject({ packageQuantity: 100 });
  expect(packed).not.toHaveProperty('orderMultiple');
});

it('carries ERP quantity tiers in exact haléře, and takes an imprecise tier off sale instead of rounding it', () => {
  const item = sourceItem();
  const exact = symmyUpsertSourceProductCommand(
    item,
    new Map([
      [
        variantId,
        {
          priceNetMinor: 100,
          priceTiers: [
            { minimumQuantity: '100', priceNetMinor: 50 },
            { minimumQuantity: '500', priceNetMinor: 20 },
          ],
        },
      ],
    ]),
  );
  expect(exact?.variants[0]).toEqual({
    catalogVariantId: variantId,
    priceNetMinor: 100,
    priceTiers: [
      { minimumQuantity: 100, priceNetMinor: 50 },
      { minimumQuantity: 500, priceNetMinor: 20 },
    ],
    sku: 'ERP-V1',
  });
  const imprecise = symmyUpsertSourceProductCommand(
    item,
    new Map([
      [
        variantId,
        {
          priceNetMinor: 100,
          priceTiers: [{ minimumQuantity: '100' }],
        },
      ],
    ]),
  );
  expect(imprecise?.variants[0]).toEqual({
    catalogVariantId: variantId,
    priceNetMinor: null,
    priceTiers: [],
    sku: 'ERP-V1',
  });
  const noTiers = symmyUpsertSourceProductCommand(item, new Map([[variantId, { priceNetMinor: 100, priceTiers: [] }]]));
  expect(noTiers?.variants[0]).toEqual({
    catalogVariantId: variantId,
    priceNetMinor: 100,
    priceTiers: [],
    sku: 'ERP-V1',
  });
});

it('carries the shop unit the ERP unit code maps to, and nothing when the integration kept none', () => {
  const item = sourceItem();
  const unitOf = (unit?: string) =>
    symmyUpsertSourceProductCommand(
      item,
      new Map([[variantId, unit === undefined ? { priceNetMinor: 1234 } : { priceNetMinor: 1234, unit }]]),
    )?.variants[0];
  expect(unitOf('kg')).toEqual({ catalogVariantId: variantId, priceNetMinor: 1234, sku: 'ERP-V1', unit: 'kg' });
  expect(unitOf()).not.toHaveProperty('unit');
});

it('carries Inventory observation times by position, not receipt time, Catalog time or display order', () => {
  const ref = (kind: string, resourceId: string) => ({
    moduleId: 'commerce.inventory',
    resourceId,
    resourceType: `commerce.inventory.${kind}`,
    tenantId,
  });
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: productId,
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  } as const;
  const position = (id: string, onHand: (typeof CatalogVariantStockPositionSchema.Encoded)['onHand']) =>
    Schema.decodeUnknownSync(CatalogVariantStockPositionSchema)({
      onHand,
      positionRef: ref('stock-position', id),
      stockLocation: { displayName: 'Stock', ref: ref('stock-location', id) },
    });
  const first = '55555555-5555-4555-8555-555555555555';
  const second = '66666666-6666-4666-8666-666666666666';
  const sourceObservedAt = '2026-11-18T10:00:00.000Z';
  const observedAt = '2026-11-19T10:00:00.000Z';
  const external = position(first, {
    _tag: 'SOURCE_REPORTED',
    assertionId: first,
    quantity: { amount: '570', unitRef },
    receivedAt: at,
    sourceObservedAt,
  });
  const owner = position(second, { _tag: 'OWNER_RECORDED', observedAt, quantity: { amount: '7', unitRef } });
  const stockObservations = symmyStockObservations([external, owner]);
  expect(symmyStockObservations([owner, external])).toEqual(stockObservations);
  const command = symmyUpsertSourceProductCommand(
    sourceItem(),
    new Map([[variantId, { stockObservations, stockOnHand: '577' }]]),
  );
  expect(command?.variants[0]).toMatchObject({
    stockObservations: { [first]: sourceObservedAt, [second]: observedAt },
    stockOnHand: 577,
  });
});

it('requires current product localized facts and uses the creation display default only without a Czech name', () => {
  const item = sourceItem();
  const { localizedNames: _localizedNames, ...missingFacts } = item;
  expect(Schema.is(SymmyInternalProductsProjectionSchema.fields.products.value)(missingFacts)).toBe(false);
  expect(Schema.is(SymmyInternalProductsProjectionSchema.fields.products.value)(item)).toBe(true);
  expect(symmyUpsertSourceProductCommand(item)?.name).toBe('Source title');
  const english = symmyUpsertSourceProductCommand({
    ...item,
    localizedNames: [{ locale: 'en', name: 'English display name' }],
  });
  expect(english?.name).toBe('Source title');
  expect(english?.localized).toEqual({ en: { name: 'English display name' } });
});

it('copies Czech product rename and replay without changing creation name or variant facts', () => {
  const item = sourceItem();
  const figures = new Map([[variantId, { priceNetMinor: 1234, stockOnHand: '5' }]]);
  for (const locale of ['cs', 'cs-CZ', 'CS', 'cS-cZ']) {
    const initial = {
      ...item,
      localizedNames: [
        { locale: 'en', name: 'Countersunk wood screw DIN 7997 A2' },
        { locale, name: 'Vrut DIN 7997 A2' },
      ],
    };
    const withEnglish = symmyUpsertSourceProductCommand(initial, figures);
    assert.isOk(withEnglish);
    expect(withEnglish.name).toBe('Vrut DIN 7997 A2');
    // A language the source no longer names is not sent, so the shop drops it.
    const { localized, ...before } = withEnglish;
    expect(localized).toEqual({ en: { name: 'Countersunk wood screw DIN 7997 A2' } });
    const renamed = {
      ...initial,
      localizedNames: [{ locale, name: 'Vrut zápustný DIN 7997 A2' }],
    };
    const after = symmyUpsertSourceProductCommand(renamed, figures);
    expect(after).toEqual({ ...before, name: 'Vrut zápustný DIN 7997 A2' });
    expect(symmyUpsertSourceProductCommand(renamed, figures)).toEqual(after);
    expect(renamed.product).toBe(item.product);
    expect(renamed.product.name).toBe('Source title');
    expect(after?.variants).toEqual([
      { catalogVariantId: variantId, priceNetMinor: 1234, sku: 'ERP-V1', stockOnHand: 5 },
    ]);
  }
});

it('copies each DIN2642 price by its own canonical Variant id, not its source-key suffix or container price', () => {
  const variants = [
    { priceNetMinor: 48_047, sku: '3f264228050000054', variantId: '940add05-af5e-5093-8b7a-ad4ea25feac6' },
    { priceNetMinor: 49_108, sku: '3f264228050000603', variantId: '4baf36c6-c454-55de-bdf6-696f01aa32cd' },
    { priceNetMinor: 55_936, sku: '3f264228065000761', variantId: 'b402674d-78f8-5dc9-95a5-a9f209c5bd54' },
    { priceNetMinor: 66_657, sku: '3f264228080000889', variantId: '09b3d0cc-21b0-53f9-8e75-63177c1ae8ab' },
  ];
  const item = sourceItem();
  const command = symmyUpsertSourceProductCommand(
    {
      ...item,
      source_record_id: 'product:erpId:3f264228',
      variantSources: variants.map(({ sku, variantId: nativeId }) => ({
        id: SymmyQualifiedReadIdSchema.make(`~c14r1.${'c'.repeat(43)}`),
        sku,
        source_record_id: `variant:variantId:${sku}-V1`,
        variantId: nativeId,
      })),
    },
    new Map(variants.map(({ priceNetMinor, variantId: nativeId }) => [nativeId, { priceNetMinor }])),
  );
  expect(command?.variants).toEqual(
    variants.map(({ variantId: catalogVariantId, ...fields }) => ({ ...fields, catalogVariantId })),
  );
  expect(command?.erpCode).toBe('3f264228');
  expect(command).not.toHaveProperty('priceNetMinor');
});

it('copies the Czech localized description as the ERP-owned shop text: a change, a clear, and no text kept', () => {
  const item = sourceItem();
  const figures = new Map([[variantId, { priceNetMinor: 1234 }]]);
  const withCzech = (description?: string, locale = 'cs-CZ') =>
    symmyUpsertSourceProductCommand(
      { ...item, localizedDescriptions: [description === undefined ? { locale } : { description, locale }] },
      figures,
    );
  // The current Czech description wins over Catalog's creation text, and a change is sent as it is.
  expect(withCzech(' Popis z ABRA ')?.description).toBe('Popis z ABRA');
  expect(withCzech('Změněný popis z ABRA', 'cs')?.description).toBe('Změněný popis z ABRA');
  // A Czech locale without a description clears the shop text.
  expect(withCzech()?.description).toBe('');
  // Another language's description is not the shop description: Catalog's creation text stays the fallback.
  expect(withCzech('English text', 'en')?.description).toBe('Source description');
  // No description anywhere: the field is left out, so a shop row keeps its own text.
  const bare = symmyUpsertSourceProductCommand(
    { ...item, localizedDescriptions: [], product: { ...item.product, description: '  ' } },
    figures,
  );
  expect(bare).not.toHaveProperty('description');
  const { description: _description, ...withoutCreationText } = item.product;
  expect(symmyUpsertSourceProductCommand({ ...item, product: withoutCreationText }, figures)).not.toHaveProperty(
    'description',
  );
});

it('converts ERP prices to exact haléře and never rounds a price with more decimals', () => {
  for (const [amount, minor] of [
    ['17.09', 1709],
    ['0.36', 36],
    ['7.30', 730],
    ['12', 1200],
    ['0.364', undefined],
    ['1.005', undefined],
    ['1.554', undefined],
    ['-1', undefined],
    ['', undefined],
  ] as const) {
    expect(exactHundredthsOf(amount), amount).toBe(minor);
  }
});

it('reports a Pricing price with more than two decimals as not sellable instead of a rounded price', () => {
  const second = '55555555-5555-4555-8555-555555555555';
  const third = '66666666-6666-4666-8666-666666666666';
  const prices = symmyNetPricesOf(
    [
      { amount: '0.364', currencyCode: 'CZK', variantId },
      { amount: '17.09', currencyCode: 'CZK', variantId: second },
      { amount: '5', currencyCode: 'EUR', variantId: third },
    ],
    'CZK',
  );
  expect([...prices]).toEqual([
    [variantId, null],
    [second, 1709],
  ]);
  const command = symmyUpsertSourceProductCommand(sourceItem(), new Map([[variantId, { priceNetMinor: null }]]));
  expect(command?.variants[0]).toEqual({ catalogVariantId: variantId, priceNetMinor: null, sku: 'ERP-V1' });
});

it('omits unknown price and stock rather than inventing zeroes', () => {
  const command = symmyUpsertSourceProductCommand(sourceItem());
  expect(command?.variants[0]).toEqual({ catalogVariantId: variantId, sku: 'ERP-V1' });
});

const named = (id: string, code: string, name: string) => ({
  id: SymmyQualifiedReadIdSchema.make(`~c14r1.${'c'.repeat(43)}`),
  localizedNames: [{ locale: 'cs', name }],
  sku: code,
  source_record_id: `variant:variantId:record-${id}`,
  variantId: id,
});

it('names each of several variants by its Czech source name without the product name, and a single variant not at all', () => {
  const item = sourceItem();
  const secondId = '55555555-5555-4555-8555-555555555555';
  const several = symmyUpsertSourceProductCommand({
    ...item,
    variantSources: [named(variantId, 'ERP-V1', 'Source title 4 x 40'), named(secondId, 'ERP-V2', '5 x 50')],
  });
  expect(several?.variants).toEqual([
    { catalogVariantId: variantId, name: '4 x 40', sku: 'ERP-V1' },
    { catalogVariantId: secondId, name: '5 x 50', sku: 'ERP-V2' },
  ]);
  const single = symmyUpsertSourceProductCommand({
    ...item,
    variantSources: [named(variantId, 'ERP-V1', 'Source title 4 x 40')],
  });
  expect(single?.variants).toEqual([{ catalogVariantId: variantId, sku: 'ERP-V1' }]);
});

it('uses the current localized product name to remove the repeated prefix from variant names', () => {
  const item = sourceItem();
  const secondId = '55555555-5555-4555-8555-555555555555';
  const command = symmyUpsertSourceProductCommand({
    ...item,
    localizedNames: [{ locale: 'cs-CZ', name: 'Vrut zápustný DIN 7997 A2' }],
    variantSources: [
      named(variantId, 'ERP-V1', 'Vrut zápustný DIN 7997 A2 4 × 20'),
      named(secondId, 'ERP-V2', 'Vrut zápustný DIN 7997 A2 5 × 50'),
    ],
  });
  expect(command?.name).toBe('Vrut zápustný DIN 7997 A2');
  expect(command?.variants).toEqual([
    { catalogVariantId: variantId, name: '4 × 20', sku: 'ERP-V1' },
    { catalogVariantId: secondId, name: '5 × 50', sku: 'ERP-V2' },
  ]);
});

it('copies the English and Slovak names Catalog holds, each variant without its product name', () => {
  const item = sourceItem();
  const secondId = '55555555-5555-4555-8555-555555555555';
  const variant = (id: string, code: string, cs: string, en: string) => ({
    ...named(id, code, cs),
    localizedNames: [
      { locale: 'cs', name: cs },
      { locale: 'en-GB', name: en },
    ],
  });
  const command = symmyUpsertSourceProductCommand({
    ...item,
    localizedNames: [
      { locale: 'cs', name: 'Matice šestihranné DIN 934 A2' },
      { locale: 'en', name: ' Hexagon nuts DIN 934 A2 ' },
      { locale: 'sk', name: 'Matice šesťhranné DIN 934 A2' },
      { locale: 'de', name: 'Sechskantmuttern DIN 934 A2' },
    ],
    variantSources: [
      variant(variantId, 'ERP-V1', 'Matice šestihranné DIN 934 A2 M6', 'Hexagon nuts DIN 934 A2 M6'),
      named(secondId, 'ERP-V2', 'Matice šestihranné DIN 934 A2 M8'),
    ],
  });
  expect(command?.localized).toEqual({
    en: { name: 'Hexagon nuts DIN 934 A2' },
    sk: { name: 'Matice šesťhranné DIN 934 A2' },
  });
  expect(command?.variants).toEqual([
    { catalogVariantId: variantId, localized: { en: { name: 'M6' } }, name: 'M6', sku: 'ERP-V1' },
    { catalogVariantId: secondId, name: 'M8', sku: 'ERP-V2' },
  ]);
  expect(symmyUpsertSourceProductCommand(item)).not.toHaveProperty('localized');
});

it('refuses a known owner balance that cannot reach Merchandise unchanged instead of copying a rounded or unknown balance', () => {
  const item = sourceItem();
  for (const stockOnHand of ['10000000000.000012', '1000000000.0000001', '11.0000001']) {
    expect(
      symmyUpsertSourceProductCommand(item, new Map([[variantId, { priceNetMinor: 1234, stockOnHand }]])),
    ).toBeUndefined();
  }
  expect(
    symmyUpsertSourceProductCommand(
      item,
      new Map([[variantId, { priceNetMinor: 1234, stockOnHand: '10000000000.000011' }]]),
    )?.variants,
  ).toEqual([{ catalogVariantId: variantId, priceNetMinor: 1234, sku: 'ERP-V1', stockOnHand: 10_000_000_000.000011 }]);
  expect(
    symmyUpsertSourceProductCommand(item, new Map([[variantId, { priceNetMinor: 1234, stockOnHand: '1.2300000' }]]))
      ?.variants,
  ).toEqual([{ catalogVariantId: variantId, priceNetMinor: 1234, sku: 'ERP-V1', stockOnHand: 1.23 }]);
});

it('does not copy an unnamed source product or fabricate, truncate or partially copy a missing variant SKU', () => {
  const item = sourceItem();
  expect(symmyUpsertSourceProductCommand({ ...item, product: { ...item.product, name: '' } })).toBeUndefined();
  expect(
    symmyUpsertSourceProductCommand({
      ...item,
      variantSources: item.variantSources.map((variant) => ({ ...variant, sku: '' })),
    }),
  ).toBeUndefined();
  const [first] = item.variantSources;
  assert.isOk(first);
  const { sku: _sku, ...withoutSku } = first;
  expect(symmyUpsertSourceProductCommand({ ...item, variantSources: [withoutSku] })).toBeUndefined();
  expect(
    symmyUpsertSourceProductCommand({ ...item, variantSources: [{ ...first, sku: 'x'.repeat(65) }] }),
  ).toBeUndefined();
  expect(
    symmyUpsertSourceProductCommand({ ...item, variantSources: [first, { ...withoutSku, variantId: 'missing-sku' }] }),
  ).toBeUndefined();
  expect(
    symmyUpsertSourceProductCommand({ ...item, variantSources: [first, { ...first, variantId: 'duplicate-sku' }] }),
  ).toBeUndefined();
});

const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/copy-test/${audience}-api`,
  assertion: Redacted.make('copy-fixture-assertion'),
  compositionRevision: revision,
});

const emptyCatalogPage = () =>
  Response.json(Schema.encodeSync(CatalogSourceProductPageResponseSchema)({ count: 0, items: [] }));
const deniedCatalogPage = () =>
  Response.json(
    CatalogSourceProductPageForbiddenProblemSchema.make({
      detail: 'Owner denied',
      status: 403,
      title: 'Forbidden',
      type: 'https://ontos.dev/problems/catalog-denied',
    }),
    { headers: { 'content-type': 'application/problem+json' }, status: 403 },
  );

const catalogSkuPage = (sku?: string, localizedNames: ReturnType<typeof sourceItem>['localizedNames'] = []) => {
  const item = sourceItem();
  const correlation = {
    issuerId: route.issuerId,
    mappingRevision: 'mapping-1',
    recordNamespace: route.sourceNamespace,
    routeScope: route.sourceRouteId ?? route.routeId,
  };
  const variantSource = {
    source: { ...correlation, recordId: 'variant:variantId:opaque-realization-1' },
    variantId,
  };
  return Response.json(
    Schema.encodeSync(CatalogSourceProductPageResponseSchema)({
      count: 1,
      items: [
        {
          entityKind: 'PRODUCT',
          localizedDescriptions: [],
          localizedNames,
          originalActionInvocationId: '99999999-9999-4999-8999-999999999999',
          product: item.product,
          source: { ...correlation, recordId: item.source_record_id },
          variantId,
          variantSources: [sku === undefined ? variantSource : { ...variantSource, sku }],
        },
      ],
    }),
  );
};

const fixture = (blockFirst = false, refuseFirst = false, catalogPage = emptyCatalogPage) => {
  const entered = Promise.withResolvers<null>();
  const released = Promise.withResolvers<Response>();
  const firstReply = refuseFirst ? deniedCatalogPage() : catalogPage();
  const release = () => released.resolve(firstReply);
  const identifiers = new Map<string, number>();
  const requests: string[] = [];
  let catalogPages = 0;
  const admission = (name: string): SymmyIngressAdmission => ({
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: ({ audience }) => Effect.succeed(assertion(audience)),
    acquireRouteAssertion: () => Effect.succeed({ ...assertion('symmy-integration'), route }),
    newRequestIdentifier: Effect.sync(() => {
      const count = (identifiers.get(name) ?? 0) + 1;
      identifiers.set(name, count);
      return `${name}-${String(count)}`;
    }),
  });
  const fakeFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path.endsWith('/reads/catalog-source-product-page')) {
      catalogPages += 1;
      entered.resolve(null);
      if (blockFirst && catalogPages === 1) {
        return released.promise;
      }
      return Promise.resolve(refuseFirst && catalogPages === 1 ? firstReply : catalogPage());
    }
    if (path.endsWith('/reads/external-price-source-scopes')) {
      return Promise.resolve(Response.json({ scopes: [] }));
    }
    if (path.endsWith('/reads/symmy-variant-sales-terms')) {
      return Promise.resolve(Response.json({ items: [] }));
    }
    return Promise.resolve(Response.json({ detail: 'Unexpected copy fixture request' }, { status: 500 }));
  };
  return { admission, entered, fakeFetch, identifiers, pages: () => catalogPages, release, requests };
};

it.effect(
  'carries the owner-assigned SKU through the qualified product projection without changing its source key',
  () =>
    Effect.gen(function* projectActualSku() {
      const current = fixture(false, false, () => catalogSkuPage('ACTUAL-SKU'));
      const result = yield* projectSymmySourceProducts(
        route,
        { limit: 100, offset: 0 },
        current.admission('sku'),
        Effect.succeed('sku-read'),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.products[0]?.variantSources[0]).toMatchObject({
        sku: 'ACTUAL-SKU',
        source_record_id: 'variant:variantId:opaque-realization-1',
        variantId,
      });
    }),
);

it.effect('preserves current product names, creation name and assigned SKU through owner projection', () =>
  Effect.gen(function* projectCurrentProductNames() {
    for (const localizedNames of [
      [],
      [{ locale: 'cs', name: 'Vrut DIN 7997 A2' }],
      [{ locale: 'cs-CZ', name: 'Vrut zápustný DIN 7997 A2' }],
    ]) {
      const current = fixture(false, false, () => catalogSkuPage('ACTUAL-SKU', localizedNames));
      const result = yield* projectSymmySourceProducts(
        route,
        { limit: 100, offset: 0 },
        current.admission('localized-product'),
        Effect.succeed('localized-product-read'),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      const [product] = result.products;
      assert.isOk(product);
      expect(product.localizedNames).toEqual(localizedNames);
      expect(product.product.name).toBe('Source title');
      expect(product.variantSources[0]).toMatchObject({
        sku: 'ACTUAL-SKU',
        source_record_id: 'variant:variantId:opaque-realization-1',
        variantId,
      });
      expect(symmyUpsertSourceProductCommand(product)?.name).toBe(localizedNames[0]?.name ?? 'Source title');
    }
  }),
);

it.effect(
  'returns an explicit SKU refusal without any merchandise write when canonical variant identity lacks a usable SKU',
  () =>
    Effect.gen(function* refuseMissingCanonicalSku() {
      for (const [sku, reason] of [
        [undefined, 'MISSING_VARIANT_SKU'],
        ['x'.repeat(65), 'VARIANT_SKU_NOT_REPRESENTABLE'],
      ] as const) {
        const current = fixture(false, false, () => catalogSkuPage(sku));
        const result = yield* copySymmyProductsToMerchandise(current.admission('refuse-sku')).pipe(
          Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
        );
        expect(result).toEqual({
          identityRefusals: [{ reason, sourceRecordId: 'product:erpId:ERP-1' }],
          outcomes: { CREATED: 0, REFUSED: 1, UNCHANGED: 0, UPDATED: 0 },
        });
        expect(current.requests.some((path) => path.includes('import-source-catalog'))).toBe(false);
      }
    }),
);

it.effect('uses admitted request identifiers and stops pagination on an empty owner page', () =>
  Effect.gen(function* copyEmptyCatalog() {
    const current = fixture();
    const result = yield* copySymmyProductsToMerchandise(current.admission('empty')).pipe(
      Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
    );
    expect(result).toEqual({ outcomes: { CREATED: 0, REFUSED: 0, UNCHANGED: 0, UPDATED: 0 } });
    expect(current.pages()).toBe(1);
    expect(current.identifiers.get('empty')).toBeGreaterThan(0);
    expect(
      current.requests.every(
        (path) =>
          path.endsWith('/reads/catalog-source-product-page') || path.endsWith('/reads/external-price-source-scopes'),
      ),
    ).toBe(true);
  }),
);

it.effect('does no owner work when the route is not enrolled for the import', () =>
  Effect.gen(function* skipUnenrolledCopy() {
    const current = fixture();
    const admission = {
      ...current.admission('unenrolled'),
      acquireRouteAssertion: () =>
        Effect.succeed({
          apiBaseUrl: 'https://copy-fixture.invalid/symmy-integration-api',
          assertion: Redacted.make('copy-fixture-assertion'),
          compositionRevision: revision,
          route: { ...route, allowedOwnerOperations: [] },
        }),
    };
    const result = yield* copySymmyProductsToMerchandise(admission).pipe(
      Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
    );
    expect(result).toEqual({ skipped: 'not_enrolled' });
    expect(current.requests).toEqual([]);
    expect(current.identifiers.size).toBe(0);
  }),
);

const checkCoalescing = Effect.fn('test.SymmyCopy.coalescing')(function* checkCoalescing(refuseFirst: boolean) {
  const current = fixture(true, refuseFirst);
  const program = Effect.gen(function* notifications() {
    yield* scheduleSymmyMerchandiseCopy(current.admission('first'));
    yield* Effect.promise(() => current.entered.promise);
    yield* scheduleSymmyMerchandiseCopy(current.admission('middle'));
    yield* scheduleSymmyMerchandiseCopy(current.admission('latest'));
    current.release();
    yield* TestClock.adjust('59 seconds');
    expect(current.pages()).toBe(1);
    yield* TestClock.adjust('1 second');
    expect(current.pages()).toBe(2);
    expect(current.identifiers.has('first')).toBe(true);
    expect(current.identifiers.has('middle')).toBe(false);
    expect(current.identifiers.has('latest')).toBe(true);
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* drainFixtureQueue() {
        current.release();
        yield* TestClock.adjust('60 seconds');
      }),
    ),
  );
  yield* program.pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
});

it.effect('coalesces notifications received during a full copy into the latest pending admission', () =>
  checkCoalescing(false),
);
it.effect('runs the pending admission even after the current owner read fails', () => checkCoalescing(true));

it.effect('fails closed before sending owner requests when runtime identifiers are unavailable', () =>
  Effect.gen(function* requireRuntimeIdentifiers() {
    const current = fixture();
    const { newRequestIdentifier: _omitted, ...admission } = current.admission('missing');
    const failure = yield* copySymmyProductsToMerchandise(admission).pipe(
      Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
      Effect.flip,
    );
    expect(failure.status).toBe(503);
    expect(current.requests).toEqual([]);
  }),
);

const UpsertWriteSchema = Schema.Struct({ command: ApplyUpsertSourceProductCommandSchema });
interface OwnedProduct {
  readonly code: string;
  price: string;
  sku: string;
  stock: string;
}
const uuidOf = (kind: number, index: number) =>
  `${String(kind).repeat(8)}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const ownedProducts = (count: number): OwnedProduct[] =>
  Array.from({ length: count }, (_, index) => ({
    code: `P-${String(index).padStart(4, '0')}`,
    price: '10',
    sku: `SKU-${String(index).padStart(4, '0')}`,
    stock: '1',
  }));

/**
 * Catalog, Pricing, Inventory and the shop over one set of products, counting what a copy asks Catalog for. Each
 * `catalogue` has its own product ids: a sweep leaves a product to the targeted copy of it this process made meanwhile.
 */
const ownersOf = (products: readonly OwnedProduct[], catalogue: number) => {
  const productIdOf = (index: number) => uuidOf(3, catalogue * 10_000 + index);
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: uuidOf(5, 1),
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  };
  const inventoryRef = (kind: string, index: number) => ({
    moduleId: 'commerce.inventory',
    resourceId: uuidOf(6, index),
    resourceType: `commerce.inventory.${kind}`,
    tenantId,
  });
  const enrolled = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
    ...Schema.encodeSync(SymmyRouteContextResponseSchema)(route),
    inventorySource: {
      customerConfigurationId: 'copy-configuration',
      externalScope: 'copy-scope',
      issuer: { backendId: 'copy-backend', backendKind: 'external_business_system' },
      locations: [{ locationKey: 'main', stockLocationRef: inventoryRef('stock-location', 1) }],
      namespace: 'copy-inventory',
      policyRef: inventoryRef('source-provisioning-policy', 1),
      unitRef,
    },
  });
  const correlation = {
    issuerId: route.issuerId,
    mappingRevision: 'mapping-1',
    recordNamespace: route.sourceNamespace,
    routeScope: route.sourceRouteId ?? route.routeId,
  };
  /** Per Catalog request: the source records it names (0: it asks for every product) and the products answered. */
  const catalogReads: { readonly named: number; readonly products: number }[] = [];
  const writes: { readonly code: string; readonly price: unknown; readonly sku: string; readonly stock: unknown }[] =
    [];
  const twoWritten = Promise.withResolvers<null>();
  const held = { entered: Promise.withResolvers<null>(), prices: false };
  const at0 = (variant: string) => products[Number(variant.slice(-12))];

  const catalogPage = (input: typeof CatalogSourceProductPageRequestSchema.Type) => {
    const records = new Set<string>(input.sourceRecordIds);
    const matching = [...products.entries()].filter(
      ([, { code }]) =>
        input.sourceRecordIds === undefined ||
        records.has(`product:erpId:${code}`) ||
        records.has(`variant:variantId:${code}-V1`),
    );
    const page = matching.slice(input.offset, input.offset + input.limit);
    catalogReads.push({ named: records.size, products: page.length });
    return {
      count: matching.length,
      items: page.map(([index, { code, sku }]) => {
        const productRef = {
          moduleId: 'commerce.catalog',
          resourceId: productIdOf(index),
          resourceType: 'commerce.catalog.product',
          tenantId,
        };
        const id = uuidOf(4, index);
        return {
          entityKind: 'PRODUCT',
          localizedDescriptions: [],
          localizedNames: [],
          originalActionInvocationId: uuidOf(9, index),
          product: {
            catalogReady: true,
            createdAt: at,
            lifecycle: 'ACTIVE',
            name: code,
            productRef,
            revision: 1,
            updatedAt: at,
            variants: [
              {
                lifecycle: 'ACTIVE',
                productRef,
                variantId: id,
                variantRef: { ...productRef, resourceId: id, resourceType: 'commerce.catalog.variant' },
              },
            ],
          },
          source: { ...correlation, recordId: `product:erpId:${code}` },
          variantId: id,
          variantSources: [
            { sku, source: { ...correlation, recordId: `variant:variantId:${code}-V1` }, variantId: id },
          ],
        };
      }),
    };
  };
  const pricePage = (input: typeof CatalogPagePricesRequestSchema.Type) => ({
    _tag: 'CATALOG_PAGE_PRICED',
    effectiveAt: at,
    prices: input.items.map((item) => ({
      ...item,
      _tag: 'PRICE_FOUND',
      channelId: 'B2C',
      priceGroupSelector: { kind: 'NO_GROUP' },
      priceRef: {
        moduleId: 'commerce.pricing',
        resourceId: uuidOf(7, 1),
        resourceType: 'commerce.pricing.price',
        tenantId,
      },
      priceRevision: {
        effectiveFrom: at,
        monetaryAmount: { amount: at0(item.catalogSelection.variantRef.resourceId)?.price, currencyCode: 'CZK' },
        monetaryBoundary: 'PRE_TAX',
        revision: 1,
        revisionId: uuidOf(7, 2),
      },
      quantityTiers: { _tag: 'QUANTITY_TIERS_CURRENT', tiers: [] },
    })),
  });
  const onHandPage = (input: typeof CatalogVariantOnHandPageRequestSchema.Type) => ({
    backend: { backendId: 'copy-backend', kind: 'external_business_system' },
    customerConfigurationId: input.customerConfigurationId,
    items: input.variantRefs.map((variantRef) => {
      const quantity = { amount: at0(variantRef.resourceId)?.stock, unitRef };
      return {
        outcome: 'ON_HAND',
        positions: [
          {
            onHand: { _tag: 'OWNER_RECORDED', observedAt: at, quantity },
            positionRef: inventoryRef('stock-position', 1),
            stockLocation: { displayName: 'Main', ref: inventoryRef('stock-location', 1) },
          },
        ],
        stockItem: {
          bindingRef: inventoryRef('catalog-to-stock-binding', 1),
          exactSelectionMeaning: { id: variantRef.resourceId, kind: 'PRODUCT_VARIANT' },
          stockItemRef: inventoryRef('stock-item', 1),
          unitRef,
        },
        total: quantity,
        variantRef,
      };
    }),
    purpose: 'INFORMATIONAL_DISPLAY',
    sharingEligibility: 'NOT_EVALUATED',
  });
  const answer = async (request: Request) => {
    const { pathname } = new URL(request.url);
    const body: unknown = await request.json();
    if (pathname.endsWith('/reads/catalog-source-product-page')) {
      return catalogPage(Schema.decodeUnknownSync(CatalogSourceProductPageRequestSchema)(body));
    }
    if (pathname.endsWith('/reads/external-price-source-scopes')) {
      const scope = { channelId: 'B2C', currencyCode: 'CZK', marketId: 'cz' };
      return { scopes: [{ ...scope, unitId: unitRef.resourceId, unitQuantity: '1' }] };
    }
    if (pathname.endsWith('/reads/catalog-page-prices')) {
      const page = pricePage(Schema.decodeUnknownSync(CatalogPagePricesRequestSchema)(body));
      if (held.prices) {
        held.prices = false;
        held.entered.resolve(null);
        return await Promise.withResolvers<null>().promise;
      }
      return page;
    }
    if (pathname.endsWith('/reads/catalog-variant-on-hand-page')) {
      return onHandPage(Schema.decodeUnknownSync(CatalogVariantOnHandPageRequestSchema)(body));
    }
    if (pathname.endsWith('/reads/symmy-variant-sales-terms')) {
      return { items: [] };
    }
    const { command } = Schema.decodeUnknownSync(UpsertWriteSchema)(body);
    const [variant] = command.variants;
    assert.isOk(variant);
    writes.push({
      code: command.erpCode,
      price: variant.priceNetMinor,
      sku: variant.sku,
      stock: variant.stockOnHand,
    });
    if (writes.length === 2) {
      twoWritten.resolve(null);
    }
    return { entityIds: ['native'], revision: 1 };
  };
  const fakeFetch: typeof fetch = (input, init) => answer(new Request(input, init)).then((body) => Response.json(body));
  let identifiers = 0;
  const admission: SymmyIngressAdmission = {
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: ({ audience }) => Effect.succeed(assertion(audience)),
    acquireRouteAssertion: () => Effect.succeed({ ...assertion('symmy-integration'), route: enrolled }),
    newRequestIdentifier: Effect.sync(() => {
      identifiers += 1;
      return `owners-${String(identifiers)}`;
    }),
  };
  const copy = (codes?: readonly string[]) =>
    copySymmyProductsToMerchandise(admission, codes === undefined ? undefined : new Set(codes)).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );
  return { admission, catalogReads, copy, fakeFetch, held, twoWritten, writes };
};

it.effect('reads only the named product of a large catalogue, always with its current SKU, price and stock', () =>
  Effect.gen(function* copyOneOfMany() {
    const products = ownedProducts(1200);
    const owners = ownersOf(products, 1);
    yield* owners.copy(['P-0700-V1']);
    const [changed] = products.slice(700);
    assert.isOk(changed);
    Object.assign(changed, { price: '12.5', sku: 'SKU-NEW', stock: '0' });
    yield* owners.copy(['P-0700', 'P-0700-V1', 'SKU-NEW']);
    // One request and one product each time; reading the whole catalogue takes twelve requests and 1,200 products.
    expect(owners.catalogReads).toEqual([
      { named: 6, products: 1 },
      { named: 18, products: 1 },
    ]);
    expect(owners.writes).toEqual([
      { code: 'P-0700', price: 1000, sku: 'SKU-0700', stock: 1 },
      { code: 'P-0700', price: 1250, sku: 'SKU-NEW', stock: 0 },
    ]);
  }),
);

it.effect('names at most 100 codes per Catalog read and copies a product named in two reads once', () =>
  Effect.gen(function* copyManyCodes() {
    const owners = ownersOf(ownedProducts(300), 2);
    const products = Array.from({ length: 100 }, (_, index) => `P-${String(index).padStart(4, '0')}`);
    yield* owners.copy([...products, 'P-0000-V1', 'P-0200-V1', 'UNKNOWN']);
    expect(owners.catalogReads).toEqual([
      { named: 600, products: 100 },
      { named: 18, products: 2 },
    ]);
    expect(owners.writes.map(({ code }) => code)).toEqual([...products, 'P-0200']);
  }),
);

it.effect('leaves out a code no source record id can hold instead of failing the copy of the others', () =>
  Effect.gen(function* copyBesideOverlongCode() {
    const owners = ownersOf(ownedProducts(3), 3);
    yield* owners.copy(['x'.repeat(300)]);
    expect(owners.catalogReads).toEqual([]);
    yield* owners.copy(['x'.repeat(300), 'P-0001']);
    expect(owners.catalogReads).toEqual([{ named: 6, products: 1 }]);
    expect(owners.writes.map(({ code }) => code)).toEqual(['P-0001']);
  }),
);

it.effect('still pages through every product in a full sweep', () =>
  Effect.gen(function* sweepAll() {
    const owners = ownersOf(ownedProducts(101), 4);
    yield* owners.copy();
    expect(owners.catalogReads).toEqual([
      { named: 0, products: 100 },
      { named: 0, products: 1 },
    ]);
    expect(owners.writes).toHaveLength(101);
  }),
);

it.effect('merges a stock import that lands while a copy is reading and writes only the newest stock', () => {
  const products = ownedProducts(1200);
  const owners = ownersOf(products, 5);
  return Effect.gen(function* copyLateStock() {
    owners.held.prices = true;
    yield* copySymmyStockToMerchandise(owners.admission, ['P-0001-V1']);
    yield* Effect.promise(() => owners.held.entered.promise);
    for (const product of products.slice(1, 3)) {
      product.stock = '8';
    }
    yield* copySymmyStockToMerchandise(owners.admission, ['P-0002-V1']);
    yield* Effect.promise(() => owners.twoWritten.promise);
    expect(owners.catalogReads).toEqual([
      { named: 6, products: 1 },
      { named: 12, products: 2 },
    ]);
    expect(owners.writes).toEqual([
      { code: 'P-0001', price: 1000, sku: 'SKU-0001', stock: 8 },
      { code: 'P-0002', price: 1000, sku: 'SKU-0002', stock: 8 },
    ]);
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, owners.fakeFetch));
});
