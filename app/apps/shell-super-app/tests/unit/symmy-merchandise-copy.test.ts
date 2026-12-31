import { SymmyCopyRecoveryRequestSchema } from '@app/symmy-integration/api/symmy-copy-recovery';
import type { SymmyCopyRecoveryResponseSchema } from '@app/symmy-integration/api/symmy-copy-recovery';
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
import type { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { SymmyJobStatusRequestSchema } from '@app/symmy-integration/api/symmy-job-status';
import { Console, Deferred, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';
import { LiveChangeHub } from '../../api/live-changes/hub.ts';
import type { LiveChangeSink } from '../../api/live-changes/listener.ts';
import {
  copySymmyJobOnCompleted,
  copySymmyProductsOnCommit,
  copySymmyProductsToMerchandise,
  copySymmyStockToMerchandise,
  makeSymmyCopyProcess,
  recoverSymmyCopies,
  renewSymmyCopyCredentials,
  scheduleSymmyMerchandiseCopy,
  SymmyCopyProcess,
  SymmyMerchandiseCopyLive,
  symmyNetPricesOf,
  symmyStockObservations,
  symmyUpsertSourceProductCommand,
} from '../../api/symmy/merchandise-copy.ts';
import {
  SymmyInternalProductsProjectionSchema,
  SymmyQualifiedReadIdSchema,
} from '../../api/symmy/read-projection-contracts.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';
import { symmyUnavailableProblem } from '../../api/symmy/contract.ts';
import { projectSymmySourceProducts } from '../../api/symmy/source-read-projections.ts';
import { mapSymmyProductsProjection } from '../../api/symmy/products-public-contract.ts';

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

it('passes an independent unit minimum, order step and physical pack without rounding or conflating them', () => {
  const command = symmyUpsertSourceProductCommand(
    sourceItem(),
    new Map([[variantId, { minimumQuantity: '30', orderMultiple: '20', packageQuantity: '250' }]]),
  );
  expect(command?.variants[0]).toMatchObject({ minimumQuantity: 30, orderMultiple: 20, packageQuantity: 250 });
  const cleared = symmyUpsertSourceProductCommand(sourceItem(), new Map([[variantId, { minimumQuantity: null }]]));
  expect(cleared?.variants[0]).toMatchObject({ minimumQuantity: null });
  expect(cleared?.variants[0]).not.toHaveProperty('orderMultiple');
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

it('never copies a piece balance under a metre label', () => {
  const figures = new Map([[variantId, { stockOnHand: '12', stockUnit: 'ks', unit: 'm' }]]);
  expect(symmyUpsertSourceProductCommand(sourceItem(), figures)).toBeUndefined();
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

const catalogSkuPage = (
  sku?: string,
  localizedNames: ReturnType<typeof sourceItem>['localizedNames'] = [],
  sourceContinuation?: ReturnType<typeof sourceItem>['variantSources'][number]['sourceContinuation'],
) => {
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
  if (sourceContinuation !== undefined) {
    Object.assign(variantSource, { sourceContinuation });
  }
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

it.effect('passes a confirmed predecessor to the shop only, with figures keyed by the new Variant', () =>
  Effect.gen(function* confirmedSourceItem() {
    const previousProductId = '55555555-5555-4555-8555-555555555555';
    const sourceContinuation = {
      previousProductId,
      previousSku: 'ACTUAL-SKU',
      previousVariantId: '66666666-6666-4666-8666-666666666666',
      rootProductId: previousProductId,
    };
    const current = fixture(false, false, () => catalogSkuPage('ACTUAL-SKU', [], sourceContinuation));
    const result = yield* projectSymmySourceProducts(
      route,
      { limit: 100, offset: 0 },
      current.admission('continued'),
      Effect.succeed('continuation-read'),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
    const [item] = result.products;
    assert.isOk(item);
    const figures = new Map([
      [sourceContinuation.previousVariantId, { priceNetMinor: 111, stockOnHand: '17' }],
      [variantId, { priceNetMinor: 222, stockOnHand: '9' }],
    ]);
    const command = symmyUpsertSourceProductCommand(item, figures);
    expect(yield* Schema.decodeUnknownEffect(ApplyUpsertSourceProductCommandSchema)(command)).toMatchObject({
      catalogProductId: productId,
      sourceContinuation,
      variants: [{ catalogVariantId: variantId, priceNetMinor: 222, sku: 'ACTUAL-SKU', stockOnHand: 9 }],
    });
    expect(mapSymmyProductsProjection(result).products[0]?.variantSources[0]).not.toHaveProperty('sourceContinuation');
    const [variant] = item.variantSources;
    assert.isOk(variant);
    expect(
      symmyUpsertSourceProductCommand(
        {
          ...item,
          variantSources: [variant, { ...variant, sku: 'OTHER', variantId: sourceContinuation.previousVariantId }],
        },
        figures,
      ),
    ).toBeUndefined();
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

it.effect('requires a new read after a day and never schedules a delayed full sweep', () => {
  const current = fixture();
  return Effect.gen(function* gateSweeps() {
    yield* scheduleSymmyMerchandiseCopy(current.admission('first'));
    yield* TestClock.adjust('24 hours');
    expect(current.pages()).toBe(0);
    yield* scheduleSymmyMerchandiseCopy(current.admission('eligible'));
    yield* TestClock.adjust('1 second');
    expect(current.pages()).toBe(1);
    yield* scheduleSymmyMerchandiseCopy(current.admission('early'));
    yield* TestClock.adjust('24 hours');
    expect(current.pages()).toBe(1);
    yield* scheduleSymmyMerchandiseCopy(current.admission('next'));
    yield* TestClock.adjust('1 second');
    expect(current.pages()).toBe(2);
  }).pipe(
    Effect.provideService(SymmyCopyProcess, makeSymmyCopyProcess()),
    Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
  );
});

it.effect('drops reads during a sweep and keeps the daily limit after owner failure', () => {
  const current = fixture(true, true);
  return Effect.gen(function* failedSweep() {
    yield* scheduleSymmyMerchandiseCopy(current.admission('first'));
    yield* TestClock.adjust('24 hours');
    yield* scheduleSymmyMerchandiseCopy(current.admission('refused'));
    yield* Effect.promise(() => current.entered.promise);
    yield* scheduleSymmyMerchandiseCopy(current.admission('during'));
    current.release();
    yield* TestClock.adjust('1 minute');
    yield* scheduleSymmyMerchandiseCopy(current.admission('early'));
    yield* TestClock.adjust('1439 minutes');
    expect(current.pages()).toBe(1);
    yield* scheduleSymmyMerchandiseCopy(current.admission('retry'));
    yield* TestClock.adjust('1 second');
    expect(current.pages()).toBe(2);
  }).pipe(
    Effect.provideService(SymmyCopyProcess, makeSymmyCopyProcess()),
    Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
  );
});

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
  sourceContinuation?: ReturnType<typeof sourceItem>['variantSources'][number]['sourceContinuation'];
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

/** What a test makes of the owners' calls. */
interface OwnerHooks {
  /** Runs before each call to an owner (its audience). */
  asked: (audience: string) => Effect.Effect<unknown>;
  recovery: (request: typeof SymmyCopyRecoveryRequestSchema.Type) => typeof SymmyCopyRecoveryResponseSchema.Encoded;
  /** The answer of a refused read or write. */
  refusal: () => Response;
  /** Whether the owner refuses a read (the last segment of its path) or the write of a product. */
  refusesRead: (name: string) => boolean;
  refusesWrite: (code: string) => boolean;
  statusOf: (jobId: string) => typeof SymmyJobStatusResponseSchema.Encoded;
}

/**
 * Catalog, Pricing, Inventory and the shop over one set of products, counting what a copy asks Catalog for. Each
 * `catalogue` has its own product ids: a sweep leaves a product to the targeted copy of it this process made meanwhile.
 */
const ownersOf = (
  products: readonly OwnedProduct[],
  catalogue: number,
  legalEntityId: string | undefined = route.legalEntityId,
) => {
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
    legalEntityId,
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
  /** Requests per read or write, by the last segment of its path. */
  const calls = new Map<string, number>();
  const called = (name: string) => calls.get(name) ?? 0;
  const hooks: OwnerHooks = {
    asked: Effect.succeed,
    recovery: () => ({ items: [] }),
    refusal: () => Response.json({ detail: 'Refused by the test' }, { status: 503 }),
    refusesRead: () => false,
    refusesWrite: () => false,
    statusOf: (jobId) => ({ jobId, phase: 'admitted' }),
  };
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
      items: page.map(([index, { code, sku, sourceContinuation }]) => {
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
            {
              sku,
              source: { ...correlation, recordId: `variant:variantId:${code}-V1` },
              sourceContinuation,
              variantId: id,
            },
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
    const name = pathname.slice(pathname.lastIndexOf('/') + 1);
    calls.set(name, called(name) + 1);
    const body: unknown = await request.json();
    if (hooks.refusesRead(name)) {
      return null;
    }
    if (pathname.endsWith('/reads/catalog-source-product-page')) {
      return catalogPage(Schema.decodeUnknownSync(CatalogSourceProductPageRequestSchema)(body));
    }
    if (pathname.endsWith('/reads/external-price-source-scopes')) {
      const scope = { channelId: 'B2C', currencyCode: 'CZK', marketId: 'cz' };
      return { scopes: [{ ...scope, unitId: unitRef.resourceId, unitQuantity: '1' }] };
    }
    if (pathname.endsWith('/reads/catalog-page-prices')) {
      return pricePage(Schema.decodeUnknownSync(CatalogPagePricesRequestSchema)(body));
    }
    if (pathname.endsWith('/reads/catalog-variant-on-hand-page')) {
      return onHandPage(Schema.decodeUnknownSync(CatalogVariantOnHandPageRequestSchema)(body));
    }
    if (pathname.endsWith('/reads/symmy-variant-sales-terms')) {
      return { items: [] };
    }
    if (pathname.endsWith('/reads/symmy-copy-recovery')) {
      return hooks.recovery(Schema.decodeUnknownSync(SymmyCopyRecoveryRequestSchema)(body));
    }
    if (pathname.endsWith('/reads/symmy-job-status')) {
      return hooks.statusOf(Schema.decodeUnknownSync(SymmyJobStatusRequestSchema)(body).jobId);
    }
    const { command } = Schema.decodeUnknownSync(UpsertWriteSchema)(body);
    const [variant] = command.variants;
    assert.isOk(variant);
    if (hooks.refusesWrite(command.erpCode)) {
      return null;
    }
    writes.push({
      code: command.erpCode,
      price: variant.priceNetMinor,
      sku: variant.sku,
      stock: variant.stockOnHand,
    });
    return { entityIds: ['native'], revision: 1 };
  };
  const fakeFetch: typeof fetch = (input, init) =>
    answer(new Request(input, init)).then((body) => (body === null ? hooks.refusal() : Response.json(body)));
  let identifiers = 0;
  const admission: SymmyIngressAdmission = {
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: ({ audience }) =>
      Effect.suspend(() => hooks.asked(audience)).pipe(Effect.as(assertion(audience))),
    acquireRouteAssertion: () => {
      calls.set('route', called('route') + 1);
      return Effect.succeed({ ...assertion('symmy-integration'), route: enrolled });
    },
    newRequestIdentifier: Effect.sync(() => {
      identifiers += 1;
      return `owners-${String(identifiers)}`;
    }),
  };
  const copy = (codes?: readonly string[]) =>
    copySymmyProductsToMerchandise(admission, codes === undefined ? undefined : new Set(codes)).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );
  return { admission, called, catalogReads, copy, fakeFetch, hooks, writes };
};

it.effect('waits for complete sales terms before continuing an ERP record without blocking independent products', () =>
  Effect.gen(function* waitForHandover() {
    const products = ownedProducts(2);
    const [changed] = products;
    assert.isOk(changed);
    changed.sourceContinuation = {
      previousProductId: uuidOf(3, 5),
      previousSku: changed.sku,
      previousVariantId: uuidOf(4, 5),
      rootProductId: uuidOf(3, 5),
    };
    const owners = ownersOf(products, 90);
    owners.hooks.refusesRead = (name) => name === 'symmy-variant-sales-terms';
    const result = yield* owners.copy();
    expect(result).toMatchObject({ outcomes: { SKIPPED: 1 } });
    expect(owners.writes.map(({ code }) => code)).toEqual(['P-0001']);
    owners.hooks.refusesRead = () => false;
    yield* owners.copy([changed.code]);
    expect(owners.writes.map(({ code }) => code)).toEqual(['P-0001', 'P-0000']);
  }),
);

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

/** Lets everything that waits for no clock run: requests, their answers and the fibers they wake. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 12 }), Effect.asVoid);
const advance = (millis: number) => TestClock.adjust(millis).pipe(Effect.andThen(settle));
/** Moves the clock second by second, with what each second starts run to its end. */
const seconds = (count: number, each: Effect.Effect<void> = Effect.void) =>
  each.pipe(Effect.andThen(advance(1000)), Effect.repeat({ times: count - 1 }));
/** Runs what is under way until the condition holds, without moving the clock. */
const until = (condition: () => boolean) => settle.pipe(Effect.repeat({ times: 5000, until: condition }));
const codesOf = (written: readonly { readonly code: string }[]) => written.map(({ code }) => code);

/** One Shell process: its own copies, the commits a test publishes to it, and what it logs as an error. */
const shellProcess = Effect.fn('test.SymmyCopy.process')(function* shellProcess(
  owners: ReturnType<typeof ownersOf>,
  test: (shell: { readonly commit: Effect.Effect<void>; readonly errors: readonly string[] }) => Effect.Effect<void>,
) {
  const errors: string[] = [];
  const quiet: Console.Console = Object.assign(Object.create(yield* Console.Console), {
    error: (line: string) => {
      errors.push(line);
    },
    log: () => null,
  });
  const sinks: LiveChangeSink[] = [];
  const hub = Layer.mock(LiveChangeHub, {
    follow: (sink) => Effect.sync(() => sinks.push(sink)).pipe(Effect.andThen(Effect.never)),
  });
  const commit = Effect.suspend(() =>
    Effect.forEach(
      sinks,
      ({ publish }) =>
        publish({ legalEntityId: route.legalEntityId ?? null, moduleKeys: ['commerce.catalog'], tenantId }),
      { concurrency: 1, discard: true },
    ),
  );
  yield* Effect.gen(function* runProcess() {
    yield* Layer.build(SymmyMerchandiseCopyLive.pipe(Layer.provide(hub)));
    yield* settle;
    yield* test({ commit, errors });
  }).pipe(
    Effect.scoped,
    Effect.provideService(SymmyCopyProcess, makeSymmyCopyProcess()),
    Effect.provideService(FetchHttpClient.Fetch, owners.fakeFetch),
    Effect.provideService(Console.Console, quiet),
  );
});

/** What a call takes in the counted imports, by owner (ms); the copies' speed is measured against it. */
const CALL_MS = new Map([
  ['catalog', 200],
  ['inventory', 100],
  ['merchandise', 60],
  ['pricing', 100],
  ['symmy-integration', 50],
]);
const PER_JOB = 4;
const EFFECTS = ['commerce.catalog', 'commerce.pricing', 'commerce.inventory'] as const;
const JOB_MS = 16_000;
const STEP_MS = 100;
/** The jobs run four at a time, each for JOB_MS, and commit their effects wave after wave. */
const startOf = (job: number) => Math.floor(job / 4) * JOB_MS + (job % 4) * 300;
const settledAt = (product: number, effect: number) =>
  startOf(Math.floor(product / PER_JOB)) +
  ((effect * PER_JOB + (product % PER_JOB) + 1) / (EFFECTS.length * PER_JOB)) * JOB_MS;
/** What a job's status says of one product `now`: an effect shows as settled 100 ms after its owner's commit. */
const itemOf = (product: number, now: number) => {
  const effectOf = (effect: number) => ({
    effectId: uuidOf(2, product * EFFECTS.length + effect),
    owner: EFFECTS[effect] ?? EFFECTS[0],
    status: settledAt(product, effect) <= now - 100 ? ('accepted_change' as const) : ('waiting' as const),
  });
  return { effects: [effectOf(0), effectOf(1), effectOf(2)] as const, itemId: uuidOf(1, product) };
};

const statusesOf = ({ effects }: ReturnType<typeof itemOf>) => effects.map(({ status }) => status);

/**
 * One request of `jobs` products jobs, all registered at once. The status of its first job is the whole request's, as
 * the integration answers it. `lags` is how long after its last effect each product held its imported price and stock.
 */
const countImport = Effect.fn('test.SymmyCopy.countImport')(function* countImport(jobs: number, catalogue: number) {
  const products = ownedProducts(jobs * PER_JOB);
  const owners = ownersOf(products, catalogue);
  owners.hooks.asked = (audience) => Effect.sleep(CALL_MS.get(audience) ?? 0);
  let now = 0;
  owners.hooks.statusOf = (jobId) => {
    const job = Number(jobId.slice(-12));
    const first = job * PER_JOB;
    const items = Array.from({ length: job === 0 ? products.length : PER_JOB }, (_, index) =>
      itemOf(first + index, now),
    );
    const statuses = new Set(items.flatMap(statusesOf));
    if (!statuses.has('accepted_change')) {
      return { items, jobId, phase: 'admitted' };
    }
    return { items, jobId, phase: statuses.has('waiting') ? 'running' : 'completed_all' };
  };
  /** Commits what the owners settled in the last step; whether they settled anything. */
  const settleEffects = () => {
    let committed = false;
    for (const [index, product] of products.entries()) {
      for (const effect of EFFECTS.keys()) {
        const settled = settledAt(index, effect);
        if (settled > now - STEP_MS && settled <= now) {
          committed = true;
          product.price = effect === 1 ? '20' : product.price;
          product.stock = effect === 2 ? '5' : product.stock;
        }
      }
    }
    return committed;
  };
  const register = (job: number) =>
    copySymmyProductsOnCommit(
      owners.admission,
      uuidOf(8, job),
      products.slice(job * PER_JOB, (job + 1) * PER_JOB).map(({ code, sku }) => [code, `${code}-V1`, sku]),
    );
  const lags = new Map<string, number>();
  let noted = 0;
  const noteWrites = () => {
    for (const { code, price, stock } of owners.writes.slice(noted)) {
      if (price === 2000 && stock === 5 && !lags.has(code)) {
        lags.set(code, now - settledAt(Number(code.slice(2)), 2));
      }
    }
    noted = owners.writes.length;
  };
  yield* shellProcess(owners, ({ commit, errors }) =>
    Effect.gen(function* importProducts() {
      yield* Effect.forEach(
        Array.from({ length: jobs }, (_, job) => job),
        register,
        { concurrency: 6, discard: true },
      );
      yield* Effect.gen(function* stepImport() {
        now += STEP_MS;
        yield* advance(STEP_MS);
        noteWrites();
        if (settleEffects()) {
          yield* commit;
        }
      }).pipe(Effect.repeat({ times: (startOf(jobs - 1) + JOB_MS + 15_000) / STEP_MS }));
      expect(errors).toEqual([]);
    }),
  );
  return { called: owners.called, lags: [...lags.values()], writes: owners.writes };
});

/** These tests step through minutes or hours of the test clock, or write thousands of products. */
const LONG_TEST_MS = 60_000;

it.effect(
  'copies the products of 20 watched jobs once each, however many commits arrive',
  () =>
    Effect.gen(function* countSmallImport() {
      const { called, lags, writes } = yield* countImport(20, 6);
      // Before, measured with this same import: 1,040 writes, 337 status reads and 36 runs.
      expect(writes).toHaveLength(80);
      expect(new Set(codesOf(writes)).size).toBe(80);
      expect(writes.every(({ price, stock }) => price === 2000 && stock === 5)).toBe(true);
      expect(called('symmy-job-status')).toBeLessThanOrEqual(240);
      expect(called('external-price-source-scopes')).toBeLessThanOrEqual(20);
      expect(Math.max(...lags)).toBeLessThan(6000);
    }),
  LONG_TEST_MS,
);

it.effect(
  'keeps up with 150 watched jobs whose owners commit for ten minutes',
  () =>
    Effect.gen(function* countLargeImport() {
      const { called, lags, writes } = yield* countImport(150, 7);
      // Before, measured with this same import: every run took all open jobs, 5 runs made 2,296 writes and 484 status
      // reads, then every watch expired after two minutes and 472 of the 600 products never got their price and stock.
      expect(lags).toHaveLength(600);
      expect(Math.max(...lags)).toBeLessThan(6000);
      expect(writes).toHaveLength(600);
      // At most every 5 seconds the jobs under way and the next four in the queue: about seven reads per job.
      expect(called('symmy-job-status')).toBeLessThanOrEqual(1150);
      // One Catalog, price, stock and sales terms page per run, and nothing of a job that has not settled.
      const runs = called('external-price-source-scopes');
      expect(runs).toBeLessThanOrEqual(90);
      for (const read of [
        'catalog-source-product-page',
        'catalog-page-prices',
        'catalog-variant-on-hand-page',
        'symmy-variant-sales-terms',
      ]) {
        expect(called(read), read).toBe(runs);
      }
      // Three route selections per run, and for the request at most one per unit admitted at once, not one per job.
      expect(called('route') - 3 * runs).toBeLessThanOrEqual(6);
    }),
  LONG_TEST_MS,
);

const statusOf = (
  jobId: string,
  phase: 'admitted' | 'completed_all' | 'running',
  ...products: readonly (readonly ['accepted_change' | 'waiting', 'accepted_change' | 'waiting'])[]
): typeof SymmyJobStatusResponseSchema.Encoded => ({
  items: products.map(([first, second], index) => ({
    effects: [
      { effectId: uuidOf(2, 2 * index), owner: 'commerce.catalog', status: first },
      { effectId: uuidOf(2, 2 * index + 1), owner: 'commerce.pricing', status: second },
    ],
    itemId: uuidOf(1, index),
  })),
  jobId,
  phase,
});
const queued = (jobId: string) => statusOf(jobId, 'admitted', ['waiting', 'waiting']);
const completed = (jobId: string) => statusOf(jobId, 'completed_all', ['accepted_change', 'accepted_change']);
const JOB = uuidOf(8, 1);

it.effect(
  'recovers only interrupted imports and stock across processes, retrying and paging without a sweep',
  () => {
    const owners = ownersOf(ownedProducts(203), 19);
    owners.hooks.refusesRead = (name) => name === 'symmy-copy-recovery' && owners.called(name) === 1;
    owners.hooks.recovery = ({ after }) => {
      if (after === undefined) {
        return {
          items: ownedProducts(200).map(({ code }, index) => ({
            codes: [code],
            id: JOB,
            index,
            route: 'productsBatch',
            settledAt: at,
          })),
        };
      }
      expect(after.index).toBe(199);
      return {
        items: [
          { codes: ['P-0200'], id: uuidOf(8, 2), index: 0, route: 'inventoryStockBatch', settledAt: at },
          { codes: ['P-0201'], id: uuidOf(8, 3), index: 0, route: 'productsBatch', settledAt: null },
        ],
      };
    };
    return Effect.gen(function* restart() {
      owners.hooks.statusOf = queued;
      yield* shellProcess(owners, () =>
        copySymmyProductsOnCommit(owners.admission, JOB, [['P-0000']]).pipe(Effect.andThen(settle)),
      );
      for (const count of [3, 5]) {
        owners.hooks.statusOf = queued;
        yield* shellProcess(owners, ({ commit }) =>
          Effect.gen(function* firstRequest() {
            yield* recoverSymmyCopies(owners.admission);
            yield* recoverSymmyCopies(owners.admission);
            yield* seconds(10);
            expect(owners.called('symmy-copy-recovery')).toBe(count);
            // What settled is copied at once; P-0201 is still being imported, so it is copied once, when it settles.
            expect(codesOf(owners.writes).toSorted()).toEqual(ownedProducts(201).map(({ code }) => code));
            owners.hooks.statusOf = (jobId) => (jobId === uuidOf(8, 3) ? completed(jobId) : queued(jobId));
            yield* commit;
            yield* seconds(61);
            expect(codesOf(owners.writes).toSorted()).toEqual(ownedProducts(202).map(({ code }) => code));
            expect(owners.catalogReads.every((read) => read.named > 0)).toBe(true);
            owners.writes.length = 0;
          }),
        );
      }
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'starts the catch-up again with the next request when the owner stayed busy after the restart',
  () => {
    const owners = ownersOf(ownedProducts(1), 20);
    let busy = true;
    owners.hooks.refusesRead = (name) => busy && name === 'symmy-copy-recovery';
    owners.hooks.recovery = () => ({
      items: [{ codes: ['P-0000'], id: JOB, index: 0, route: 'productsBatch', settledAt: at }],
    });
    return shellProcess(owners, () =>
      Effect.gen(function* busyAfterRestart() {
        yield* recoverSymmyCopies(owners.admission);
        yield* advance(60_000).pipe(Effect.repeat({ times: 10 }));
        expect(owners.writes).toEqual([]);
        busy = false;
        yield* recoverSymmyCopies(owners.admission);
        yield* seconds(10);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'still copies the products of a job that waited 25 hours in the queue, and gives up aloud after 26',
  () => {
    const owners = ownersOf(ownedProducts(2), 8);
    owners.hooks.statusOf = queued;
    return shellProcess(owners, ({ commit, errors }) =>
      Effect.gen(function* waitInQueue() {
        yield* copySymmyProductsOnCommit(owners.admission, JOB, [['P-0000']]);
        yield* copySymmyProductsOnCommit(owners.admission, uuidOf(8, 2), [['P-0001']]);
        yield* advance(60_000).pipe(Effect.repeat({ times: 25 * 60 }));
        expect(owners.writes).toEqual([]);
        owners.hooks.statusOf = (jobId) => (jobId === JOB ? completed(jobId) : queued(jobId));
        yield* commit;
        yield* seconds(61);
        // Before: every watch ended after two minutes, and neither product was ever copied.
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
        expect(errors).toEqual([]);
        yield* advance(60_000).pipe(Effect.repeat({ times: 60 }));
        expect(errors).toEqual([expect.stringContaining(`job ${uuidOf(8, 2)} did not settle while it was watched`)]);
        // A job that never moves costs one status read a minute.
        expect(owners.called('symmy-job-status')).toBeLessThanOrEqual(2 * 26 * 60);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'copies the settled products of a running job at once and the changed ones of a job that stands still',
  () => {
    const owners = ownersOf(ownedProducts(3), 9);
    owners.hooks.statusOf = (jobId) =>
      statusOf(
        jobId,
        'running',
        ['accepted_change', 'accepted_change'],
        ['accepted_change', 'waiting'],
        ['waiting', 'waiting'],
      );
    return shellProcess(owners, ({ commit }) =>
      Effect.gen(function* standStill() {
        yield* copySymmyProductsOnCommit(owners.admission, JOB, [['P-0000'], ['P-0001'], ['P-0002']]);
        yield* seconds(10);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
        yield* seconds(600, commit);
        // Ten minutes with a commit every second: the half-settled product once, nothing twice, few status reads.
        expect(codesOf(owners.writes)).toEqual(['P-0000', 'P-0001']);
        expect(owners.called('symmy-job-status')).toBeLessThanOrEqual(35);
        owners.hooks.statusOf = completed;
        // The poll of another part of the request: the watch looks at every job after its pause, not in a minute.
        yield* copySymmyJobOnCompleted(uuidOf(8, 99));
        yield* seconds(2);
        expect(codesOf(owners.writes)).toEqual(['P-0000', 'P-0001', 'P-0001', 'P-0002']);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'copies the products of a job a poll found completed without asking for its status',
  () => {
    const owners = ownersOf(ownedProducts(2), 10);
    owners.hooks.statusOf = queued;
    return shellProcess(owners, () =>
      Effect.gen(function* completeByPoll() {
        yield* copySymmyProductsOnCommit(owners.admission, JOB, [['P-0000'], ['P-0001']]);
        yield* until(() => owners.called('symmy-job-status') === 1);
        yield* copySymmyJobOnCompleted(JOB);
        yield* until(() => owners.writes.length === 2);
        yield* seconds(60);
        expect(owners.writes).toHaveLength(2);
        expect(owners.called('symmy-job-status')).toBe(1);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'asks past jobs that are stuck at the head of the queue',
  () => {
    const owners = ownersOf(ownedProducts(1), 11);
    owners.hooks.statusOf = (jobId) => (jobId === JOB ? completed(jobId) : queued(jobId));
    return shellProcess(owners, ({ commit }) =>
      Effect.gen(function* passStuckJobs() {
        yield* Effect.forEach(
          [2, 3, 4, 5, 6],
          (stuck) => copySymmyProductsOnCommit(owners.admission, uuidOf(8, stuck), [[`STUCK-${String(stuck)}`]]),
          { concurrency: 1, discard: true },
        );
        yield* copySymmyProductsOnCommit(owners.admission, JOB, [['P-0000']]);
        yield* seconds(30, commit);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'holds the products of a job back while its status cannot be read, and copies them once when it can',
  () => {
    const owners = ownersOf(ownedProducts(1), 12);
    owners.hooks.refusesRead = (name) => name === 'symmy-job-status';
    owners.hooks.statusOf = completed;
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* waitForStatus() {
        yield* copySymmyProductsOnCommit(owners.admission, JOB, [['P-0000']]);
        yield* advance(60_000).pipe(Effect.repeat({ times: 60 }));
        // Before: copied half done each time the status was asked in vain, and then asked once an hour only.
        expect(owners.writes).toEqual([]);
        expect(errors.at(-1)).toContain('its 1 products wait');
        owners.hooks.refusesRead = () => false;
        yield* seconds(66);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
        yield* seconds(120);
        expect(owners.writes).toHaveLength(1);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'cuts a stock import of 2,000 items into runs that read 100 products and write them before the next',
  () => {
    const products = ownedProducts(2000);
    const owners = ownersOf(products, 13);
    let readsBeforeFirstWrite = 0;
    owners.hooks.refusesWrite = () => {
      if (readsBeforeFirstWrite === 0) {
        readsBeforeFirstWrite = [
          'catalog-source-product-page',
          'external-price-source-scopes',
          'catalog-page-prices',
          'catalog-variant-on-hand-page',
          'symmy-variant-sales-terms',
        ].reduce((count, read) => count + owners.called(read), 0);
      }
      return false;
    };
    return shellProcess(owners, () =>
      Effect.gen(function* copyLargeStock() {
        yield* copySymmyStockToMerchandise(
          owners.admission,
          products.map(({ code }) => `${code}-V1`),
        );
        yield* until(() => owners.writes.length >= 150);
        // An item named again after its run is copied again, behind everything that waited before it.
        const [first] = products;
        assert.isOk(first);
        first.stock = '9';
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0000-V1']);
        yield* until(() => owners.writes.length === 2001);
        // Before: one run read all 2,000 products and their figures, 81 reads, before it wrote the first one.
        expect(readsBeforeFirstWrite).toBe(5);
        expect(owners.catalogReads).toEqual([
          ...Array.from({ length: 20 }, () => ({ named: 600, products: 100 })),
          { named: 6, products: 1 },
        ]);
        expect(owners.writes).toHaveLength(2001);
        expect(new Set(codesOf(owners.writes)).size).toBe(2000);
        expect(owners.writes.at(-1)).toEqual({ code: 'P-0000', price: 1000, sku: 'SKU-0000', stock: 9 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'copies again a product whose stock changes while a run is reading it',
  () => {
    const products = ownedProducts(3);
    const owners = ownersOf(products, 14);
    return shellProcess(owners, () =>
      Effect.gen(function* copyLateStock() {
        const released = yield* Deferred.make<true>();
        owners.hooks.asked = (audience) => (audience === 'inventory' ? Deferred.await(released) : Effect.void);
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0001-V1']);
        yield* until(() => owners.called('catalog-page-prices') === 1);
        for (const product of products) {
          product.stock = '8';
        }
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0001-V1', 'P-0002-V1']);
        yield* settle;
        // The run under way is not started over: a company that imports all the time gets each run to its end.
        expect(owners.catalogReads).toEqual([{ named: 6, products: 1 }]);
        yield* Deferred.succeed(released, true);
        yield* until(() => owners.writes.length === 3);
        expect(owners.catalogReads).toEqual([
          { named: 6, products: 1 },
          { named: 12, products: 2 },
        ]);
        expect(owners.writes.slice(1)).toEqual([
          { code: 'P-0001', price: 1000, sku: 'SKU-0001', stock: 8 },
          { code: 'P-0002', price: 1000, sku: 'SKU-0002', stock: 8 },
        ]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'takes companies in turn, so a large import of one does not hold back another',
  () => {
    const products = ownedProducts(500);
    const large = ownersOf(products, 15);
    const small = ownersOf(products, 16, '33333333-2222-4222-8222-222222222222');
    let largeWrites = 0;
    small.hooks.refusesWrite = () => {
      largeWrites = large.writes.length;
      return false;
    };
    return shellProcess(large, () =>
      Effect.gen(function* copyTwoCompanies() {
        const released = yield* Deferred.make<true>();
        large.hooks.asked = () => Deferred.await(released);
        yield* copySymmyStockToMerchandise(
          large.admission,
          products.map(({ code }) => code),
        );
        yield* settle;
        yield* copySymmyStockToMerchandise(small.admission, ['P-0001']).pipe(
          Effect.provideService(FetchHttpClient.Fetch, small.fakeFetch),
        );
        yield* settle;
        yield* Deferred.succeed(released, true);
        yield* until(() => large.writes.length === 500);
        expect(large.writes).toHaveLength(500);
        expect(small.writes).toHaveLength(1);
        expect(largeWrites).toBe(100);
      }),
    );
  },
  LONG_TEST_MS,
);

const refusing = (owners: ReturnType<typeof ownersOf>): SymmyIngressAdmission => ({
  ...owners.admission,
  acquireOwnerAssertion: () => Effect.fail(symmyUnavailableProblem),
});

it.effect(
  'keeps the products of a copy whose credentials stopped working until a newer request brings others',
  () => {
    const codes = codesOf(ownedProducts(300));
    const owners = ownersOf(ownedProducts(300), 17);
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* renewCredentials() {
        yield* copySymmyStockToMerchandise(refusing(owners), codes);
        yield* until(() => errors.length > 0);
        expect(errors.at(-1)).toContain('failed 1 times in a row, 300 products stay queued');
        // One try after 5, 10, 20, 40, 80 and 160 seconds, not one per queued product.
        yield* seconds(320);
        expect(errors.at(-1)).toContain('failed 7 times in a row, 300 products stay queued');
        expect(owners.writes).toEqual([]);
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0000']);
        yield* until(() => owners.writes.length === 300);
        expect(codesOf(owners.writes).toSorted()).toEqual(codes);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'continues a failing copy with the credentials of a request that only read',
  () => {
    const owners = ownersOf(ownedProducts(2), 18);
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* renewByRead() {
        yield* copySymmyStockToMerchandise(refusing(owners), ['P-0000', 'P-0001']);
        yield* until(() => errors.length > 0);
        yield* renewSymmyCopyCredentials(owners.admission);
        yield* until(() => owners.writes.length === 2);
        expect(owners.writes).toHaveLength(2);
        yield* settle;
        // While copies work, a read changes nothing and selects no route.
        const routes = owners.called('route');
        yield* renewSymmyCopyCredentials(refusing(owners));
        yield* settle;
        expect(owners.called('route')).toBe(routes);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'copies again the one product Merchandise failed, and names it after the last try',
  () => {
    const owners = ownersOf(ownedProducts(3), 19);
    owners.hooks.refusesWrite = (code) => code === 'P-0001';
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* retryOneProduct() {
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0000', 'P-0001', 'P-0002']);
        yield* seconds(700);
        expect(codesOf(owners.writes).toSorted()).toEqual(['P-0000', 'P-0002']);
        expect(owners.called('import-source-catalog')).toBe(2 + 8);
        expect(errors.at(-1)).toContain(
          'not copied whole after 8 tries, left to the next import or full sweep: [P-0001]',
        );
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'gives up on products Merchandise refuses for good even when they run alone, without holding back the others',
  () => {
    const owners = ownersOf(ownedProducts(3), 21);
    owners.hooks.refusesWrite = (code) => code !== 'P-0002';
    owners.hooks.refusal = () =>
      Response.json(
        {
          _tag: 'ImportSourceCatalogActionIneligibleProblem',
          code: 'merchandise_reference_ineligible',
          detail: 'Refused by the test',
          status: 422,
          title: 'Refused',
          type: 'https://ontos.dev/problems/test',
        },
        { headers: { 'content-type': 'application/problem+json' }, status: 422 },
      );
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* abandonRefusedPair() {
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0000', 'P-0001']);
        yield* seconds(200);
        expect(errors.some((line) => line.includes('in a row'))).toBe(false);
        // The refused products are between two of their tries; another product of the company does not wait for them.
        yield* copySymmyStockToMerchandise(owners.admission, ['P-0002']);
        yield* settle;
        expect(codesOf(owners.writes)).toEqual(['P-0002']);
        yield* seconds(500);
        expect(owners.called('import-source-catalog')).toBe(1 + 2 * 8);
        expect(errors.at(-1)).toContain(
          'not copied whole after 8 tries, left to the next import or full sweep: [P-0000, P-0001]',
        );
        yield* seconds(1200);
        expect(owners.called('import-source-catalog')).toBe(1 + 2 * 8);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'keeps every product queued while Merchandise takes none, and copies again without a stock answer',
  () => {
    const codes = codesOf(ownedProducts(200));
    const owners = ownersOf(ownedProducts(200), 20);
    owners.hooks.refusesWrite = () => true;
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* outliveOutage() {
        yield* copySymmyStockToMerchandise(owners.admission, codes);
        yield* seconds(1200);
        expect(errors.some((line) => line.includes('left to the next import'))).toBe(false);
        owners.hooks.refusesWrite = () => false;
        owners.hooks.refusesRead = (name) => name === 'catalog-variant-on-hand-page';
        yield* seconds(301);
        expect(new Set(codesOf(owners.writes)).size).toBe(200);
        expect(owners.writes.every(({ stock }) => stock === undefined)).toBe(true);
        owners.hooks.refusesRead = () => false;
        yield* seconds(301);
        expect(codesOf(owners.writes.filter(({ stock }) => stock === 1)).toSorted()).toEqual(codes);
      }),
    );
  },
  LONG_TEST_MS,
);
