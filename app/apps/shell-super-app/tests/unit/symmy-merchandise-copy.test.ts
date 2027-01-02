import type { ImportSourceCatalogResultSchema } from '@app/merchandise/contracts/import-source-catalog';
import { createHash } from 'node:crypto';

import { END_UNKNOWN_REASON, IMPRECISE_REASON, UNPRICED_REASON } from '@app/symmy-integration/api/symmy-copy-recovery';
import {
  CatalogSourceProductPageRequestSchema,
  CatalogSourceProductPageResponseSchema,
  CatalogSourceProductPageForbiddenProblemSchema,
} from '@app/catalog/api/catalog-source-product-page';
import {
  CatalogVariantOnHandPageRequestSchema,
  CatalogVariantStockPositionSchema,
} from '@app/inventory/api/catalog-variant-on-hand-page';
import {
  ApplyUpsertSourceProductCommandSchema,
  ApplyUpsertSourceProductsCommandSchema,
  MerchandiseCommandSchema,
} from '@app/merchandise/contracts/apply-command';
import type { MerchandiseState } from '@app/merchandise/contracts/records';
import { evolveMerchandiseState, TEST_TAX } from '@app/merchandise/testing/state-evolution';
import type { TakenSourcePrice } from '@app/merchandise/testing/state-evolution';
import { CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPageBaseState } from '@app/pricing-contracts/catalog-page-prices';
import { exactHundredthsOf } from '@app/pricing-contracts/domain/exact-decimal';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import {
  RecordSymmyCopiesPayloadSchema,
  SymmyShopCopyIdSchema,
} from '@app/symmy-integration/api/record-symmy-copies-action';
import type { SymmySentCopy } from '@app/symmy-integration/api/record-symmy-copies-action';
import type { SymmyVariantSalesTermsResponse } from '@app/symmy-integration/api/symmy-variant-sales-terms';
import { SymmyVariantSalesTermsRequestSchema } from '@app/symmy-integration/api/symmy-variant-sales-terms';
import { Clock, Console, DateTime, Deferred, Effect, Latch, Layer, Match, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';
import { LiveChangeHub } from '../../api/live-changes/hub.ts';
import type { LiveChangeSink } from '../../api/live-changes/listener.ts';
import {
  copySymmyProductsOnCommit,
  copySymmyProductsToMerchandise,
  copySymmyStockOnAccepted,
  makeSymmyCopyProcess,
  recoverSymmyCopies,
  renewSymmyCopyCredentials,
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

it('carries ERP quantity tiers in exact haléře, and sends no tier and no price when one tier is imprecise', () => {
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

it('reports a Pricing price with more than two decimals as unreadable instead of a rounded price', () => {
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
        const result = yield* copySymmyProductsToMerchandise(current.admission('refuse-sku'), new Set(['ERP-1'])).pipe(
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
    const result = yield* copySymmyProductsToMerchandise(current.admission('empty'), new Set(['ERP-1'])).pipe(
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
    const result = yield* copySymmyProductsToMerchandise(admission, new Set(['ERP-1'])).pipe(
      Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
    );
    expect(result).toEqual({ skipped: 'not_enrolled' });
    expect(current.requests).toEqual([]);
    expect(current.identifiers.size).toBe(0);
  }),
);

it.effect('fails closed before sending owner requests when runtime identifiers are unavailable', () =>
  Effect.gen(function* requireRuntimeIdentifiers() {
    const current = fixture();
    const { newRequestIdentifier: _omitted, ...admission } = current.admission('missing');
    const failure = yield* copySymmyProductsToMerchandise(admission, new Set(['ERP-1'])).pipe(
      Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
      Effect.flip,
    );
    expect(failure.status).toBe(503);
    expect(current.requests).toEqual([]);
  }),
);

const UpsertWriteSchema = Schema.Struct({
  command: Schema.Union([ApplyUpsertSourceProductCommandSchema, ApplyUpsertSourceProductsCommandSchema]),
});
type WrittenProduct = typeof ApplyUpsertSourceProductCommandSchema.Type;
/** What the shop answers a write: of its one product, or of each of a group. */
type ShopReply = Pick<typeof ImportSourceCatalogResultSchema.Encoded, 'entityIds' | 'revision'> & {
  readonly sourceUpsert?: { readonly outcome: string; readonly productId?: string; readonly reason?: string };
  readonly sourceUpserts?: readonly { readonly outcome: string; readonly sourceRecordId: string }[];
};
interface OwnedProduct {
  readonly code: string;
  /** Inventory counts it in metres: in pieces, unless it says so. */
  countedIn?: 'm';
  /** The shop does not know that the price it stores is the one that ended. */
  endUnknown?: true;
  /** When Pricing has the price scheduled to change. */
  nextPriceChangeAt?: NonNullable<CatalogPageBaseState['nextChangeAt']>;
  /** What Pricing answers: an amount, that one ENDED, that the key NEVER had one, or that it is UNPROVEN. */
  price: string;
  /** The record id of a source value too long for one: its digest. */
  recordId?: string;
  /** Which statement of its figures the owners hold, each a minute after the one before: the first, unless it says so. */
  revision?: number;
  /** A second Variant of the product, whose price Pricing has scheduled to change then. */
  secondVariantChangesAt?: NonNullable<CatalogPageBaseState['nextChangeAt']>;
  sku: string;
  sourceContinuation?: ReturnType<typeof sourceItem>['variantSources'][number]['sourceContinuation'];
  stock: string;
  /** The ERP's sales terms of the product, and when it stated them. */
  terms?: SymmyVariantSalesTermsResponse['items'][number]['salesTerms'];
  /** How many Variants the product has: one, unless it says so. */
  variantCount?: number;
  /** Catalog holds no SKU of it. */
  withoutSku?: boolean;
}
/** When the owners stated the figures of a product. */
const figuresAt = (product: OwnedProduct | undefined) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(at), { minutes: (product?.revision ?? 1) - 1 }));
const uuidOf = (kind: number, index: number) =>
  `${String(kind).repeat(8)}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const ownedProducts = (count: number): OwnedProduct[] =>
  Array.from({ length: count }, (_, index) => ({
    code: `P-${String(index).padStart(4, '0')}`,
    price: '10',
    sku: `SKU-${String(index).padStart(4, '0')}`,
    stock: '1',
  }));

const isSecond = (variant: string) => variant.startsWith('2');

type NotApplied = NonNullable<
  NonNullable<(typeof ImportSourceCatalogResultSchema.Encoded)['sourceUpsert']>['notApplied']
>[number];
/** What a test makes of the owners' calls. */
interface OwnerHooks {
  /** Runs before each call to an owner (its audience). */
  asked: (audience: string) => Effect.Effect<unknown>;
  /** Why the shop saves nothing of one product of a group, whose neighbours it saves. */
  failsInGroup: (code: string) => string | null;
  /** What the shop leaves out of the write of a product. */
  leavesOut: (code: string) => readonly NotApplied[];
  /** Whether a person has to approve the shop writes now, as Core decides it: only who asks for a proposal gets one. */
  needsApproval: () => boolean;
  /** Whether Merchandise keeps the write of a product for approval, as Core does: 202, then a conflict. */
  parks: (code: string) => boolean;
  /** The answer of a refused read or write. */
  refusal: () => Response;
  /**
   * Whether the owner refuses a read (the last segment of its path; of the sales terms also the Variants asked for) or the
   * write of a product.
   */
  refusesRead: (name: string, variantIds: readonly string[]) => boolean;
  refusesWrite: (code: string) => boolean;
  /** What becomes of an answer the shop gave: null when it is lost on its way. */
  replies: (answer: ShopReply) => ShopReply | null;
  /** Sees each product the shop takes. */
  saved: (command: WrittenProduct) => void;
  /** Whether Inventory states the stock of any item. */
  stocks: () => boolean;
  /** Whether the shop stores the stock the write of a product states, and says so. */
  storesStock: (code: string) => boolean;
  /** Sees each variant the shop takes. */
  wrote: (variant: (typeof ApplyUpsertSourceProductCommandSchema.Type)['variants'][number]) => void;
}

type LedgerCopy = (typeof RecordSymmyCopiesPayloadSchema.Type)['copies'][number];
interface LedgerRow {
  readonly catalogProductId: string | null;
  readonly codes: readonly string[];
  readonly copyId: string;
  /** When its stock was held for a reason only its source can end, counted in calls. */
  readonly heldAt?: number;
  /** Recorded by a copy of every product: no change of it is known. */
  readonly listed: boolean;
  readonly reason?: string | undefined;
  readonly retryAt: number;
  readonly state: 'differs' | 'due' | 'failed';
  /** Only its stock changed. */
  readonly stock: boolean;
  readonly tries: number;
  /** Its import still works on the product, or Inventory has not answered for the stock. */
  readonly unfinished: boolean;
  readonly variants: number;
}
/** One of each in turn, then what is left of the longer. */
const byTurns = <Left, Right>(left: readonly Left[], right: readonly Right[]): readonly (Left | Right)[] =>
  Array.from({ length: Math.max(left.length, right.length) }, (_, index) => [
    ...left.slice(index, index + 1),
    ...right.slice(index, index + 1),
  ]).flat();
/** The integration's records of what the shop does not hold: they outlive every Shell process of a test. */
const ledgerOf = () => {
  let now = 0;
  let rows: readonly LedgerRow[] = [];
  /** The one standing write of each product; a new `sentId` each time it is kept. */
  const sent = new Map<string, SymmySentCopy>();
  /** Every product has a standing write of an earlier run that says the same. */
  let isKeptBefore = false;
  /** When the last write of each product was kept, counted in calls: answered or not. */
  const keptAt = new Map<string, number>();
  /** When a write nothing else asks for makes its product due by itself, and how often it did in a row. */
  const sentRetry = new Map<string, { readonly at: number; readonly tries: number }>();
  let calls = 0;
  let ids = 0;
  /** When a copy of every product is due, in the integration's own record; null: the company never had one. */
  let everyAt: number | null = Number.MAX_SAFE_INTEGER;
  /** What asked for it, and how many lists were finished. */
  let everyId = uuidOf(8, 0);
  let lists = 0;
  const add = (row: Partial<LedgerRow> & Pick<LedgerRow, 'codes'>) => {
    ids += 1;
    rows = [
      ...rows,
      {
        catalogProductId: null,
        copyId: uuidOf(8, ids),
        listed: false,
        retryAt: 0,
        state: 'due',
        stock: false,
        tries: 0,
        unfinished: false,
        variants: 1,
        ...row,
      },
    ];
  };
  const overlaps = (row: LedgerRow, codes: readonly string[]) => {
    const wanted = new Set(codes);
    return row.codes.some((code) => wanted.has(code));
  };
  /** As the integration names a record: by the product once Catalog was read, else by its codes. */
  const names = (row: LedgerRow, { catalogProductId, codes }: LedgerCopy) =>
    row.catalogProductId === null ? overlaps(row, codes) : row.catalogProductId === catalogProductId;
  const waits = (copy: LedgerCopy) =>
    rows.some((row) => row.state !== 'differs' && row.retryAt <= now && names(row, copy));
  const putOff = (copyIds: readonly string[]) => {
    const chosen = new Set(copyIds);
    rows = rows.map((row) => (chosen.has(row.copyId) ? { ...row, retryAt: now + 5 * 60_000 } : row));
  };
  const keep = (copyIds: readonly string[]) => {
    const chosen = new Set(copyIds);
    rows = rows.map((row) =>
      chosen.has(row.copyId)
        ? { ...row, retryAt: now + 5000 * 2 ** Math.min(row.tries + 1, 10), tries: row.tries + 1 }
        : row,
    );
  };
  /** Refused stock: kept, and not asked for again. */
  const hold = ({ copyIds, reason }: LedgerCopy) => {
    const chosen = new Set<string>(copyIds);
    rows = rows.map((row) => (chosen.has(row.copyId) ? { ...row, heldAt: calls, reason, state: 'differs' } : row));
  };
  /** Stock held before the run read the owners goes with a write the shop took it by. */
  const settleHeld = ({ stockCodes = [] }: LedgerCopy, readAt: number) => {
    rows = rows.filter((row) => row.heldAt === undefined || row.heldAt > readAt || !overlaps(row, stockCodes));
  };
  /** Whether the list answers for what asks for one now. */
  const finishList = (copyIds: readonly string[]) => {
    lists += 1;
    everyAt = copyIds.includes(everyId) ? now + 24 * 60 * 60_000 : everyAt;
  };
  const count = (state: LedgerRow['state'], listed = false) =>
    rows.reduce((sum, row) => sum + (row.state === state && row.listed === listed ? row.variants : 0), 0);
  const differingFor = (wanted: string) =>
    rows.reduce((sum, { reason, variants }) => sum + (reason === wanted ? variants : 0), 0);
  const kindOf = ({ listed, stock }: LedgerRow) => {
    if (stock) {
      return 'STOCK' as const;
    }
    return listed ? ('UNCHANGED' as const) : ('CHANGED' as const);
  };
  /** Keeps the write to send of a product: the standing one while it says the same. */
  const send = ({ attempt, catalogProductId }: LedgerCopy) => {
    assert.isOk(attempt);
    assert.isDefined(catalogProductId);
    const earlier = isKeptBefore ? { ...attempt, id: `earlier-${attempt.id}` } : undefined;
    const standing = sent.get(catalogProductId)?.attempt ?? earlier;
    ids += 1;
    const write = {
      attempt: standing?.digest === attempt.digest ? standing : attempt,
      catalogProductId,
      sentId: SymmyShopCopyIdSchema.make(uuidOf(9, ids)),
    };
    sent.set(catalogProductId, write);
    keptAt.set(catalogProductId, calls);
    const tries = write.attempt === standing ? (sentRetry.get(catalogProductId)?.tries ?? 0) : 0;
    sentRetry.set(catalogProductId, { at: now + 5 * 60_000, tries });
    return write;
  };
  const stands = ({ sentIds }: LedgerCopy) =>
    (sentIds ?? []).every((sentId) => [...sent.values()].some((write) => write.sentId === sentId));
  /** A copied, differing or failed product: one record in place of those the run read. */
  const leave = (given: LedgerCopy) => {
    const whole = given.copyIds.every((id) => rows.some((row) => row.copyId === id));
    if (!whole && given.outcome !== 'COPIED' && given.sentIds === undefined) {
      return;
    }
    // A write that stands is believed without the records it was read from, but not the codes it read there.
    const copy = whole || given.outcome === 'COPIED' ? given : { ...given, codes: [], copyIds: [] };
    const { codes, copyIds, differences, outcome, reason, variants = 0 } = copy;
    const state = outcome === 'FAILED' ? 'failed' : 'differs';
    const replaced = rows.filter(
      (row) => copyIds.some((id) => id === row.copyId) || (row.state === state && !row.stock && names(row, copy)),
    );
    rows = rows.filter((row) => !replaced.includes(row));
    if (outcome === 'COPIED') {
      return;
    }
    const tries = Math.max(0, ...replaced.map((row) => row.tries)) + 1;
    for (const difference of differences ?? [{ reason, variants }]) {
      add({
        catalogProductId: copy.catalogProductId ?? null,
        codes,
        reason: difference.reason,
        retryAt: now + 5000 * 2 ** Math.min(tries, 10),
        state,
        tries,
        variants: difference.variants,
      });
    }
  };
  /** An answered write goes; one that waits asks for its product again after a growing pause. */
  const endOrPause = ({ catalogProductId, endsWrite, outcome }: LedgerCopy) => {
    if (catalogProductId === undefined || !['COPIED', 'DIFFERS', 'FAILED', 'KEPT'].includes(outcome)) {
      return;
    }
    if (endsWrite === true) {
      sent.delete(catalogProductId);
    } else if (outcome !== 'COPIED' && sent.has(catalogProductId)) {
      const tries = (sentRetry.get(catalogProductId)?.tries ?? 0) + 1;
      const pause = outcome === 'DIFFERS' ? 24 * 60 * 60_000 : 5 * 60_000 + 5000 * 2 ** Math.min(tries, 10);
      sentRetry.set(catalogProductId, { at: now + pause, tries });
    }
  };
  /** The products only a write asks for that the shop has not answered. */
  const leftAlone = () =>
    [...sent.keys()].filter(
      (id) =>
        (sentRetry.get(id)?.at ?? 0) <= now &&
        !rows.some(
          (row) =>
            row.catalogProductId === id && (row.state === 'failed' || (row.state === 'due' && row.retryAt <= now)),
        ),
    );
  const note = (copy: LedgerCopy) => {
    const { catalogProductId = null, codes, copyIds, outcome, variants = 0 } = copy;
    if (outcome === 'LISTED') {
      finishList(copyIds);
    } else if (outcome === 'UNFINISHED') {
      putOff(copyIds);
    } else if (outcome === 'HELD') {
      hold(copy);
    } else if (outcome === 'KEPT') {
      keep(copyIds);
    } else if (outcome === 'DUE') {
      if (!waits(copy)) {
        add({ catalogProductId, codes, listed: true, variants });
      }
    } else if (outcome !== 'SENT') {
      leave(copy);
    }
  };
  return {
    counts: () => ({ differing: count('differs'), due: count('due'), failed: count('failed') }),
    /** An import changed the product: its record is written with the change. */
    due: (...codes: readonly string[]) => add({ codes }),
    /** A stock import was admitted: each item has its record; `answered` once Inventory took it. */
    stock: (codes: readonly string[], answered = true) => {
      for (const code of codes) {
        add({ codes: [code], stock: true, unfinished: !answered, variants: 0 });
      }
    },
    /** An import accepted the first step of the product and still works on it. */
    begun: (...codes: readonly string[]) => add({ codes, unfinished: true }),
    /** The last step of the product settled: its record is due at once, under a new id. */
    finished: (...codes: readonly string[]) => {
      rows = rows.filter((row) => !(row.unfinished && overlaps(row, codes)));
      add({ codes });
    },
    /** A copy of every product is due at this time, or at once when the company has no record of one. */
    everyProductAt: (time: number | null) => {
      everyAt = time;
      ids += 1;
      everyId = uuidOf(8, ids);
    },
    /** Every record is gone, as when another run settled it; the writes stand. */
    forget: () => {
      rows = [];
    },
    lists: () => lists,
    names: () => rows.map(({ catalogProductId, codes }) => ({ catalogProductId, codes })),
    now: () => now,
    /** Staff changed the price in Pricing: its message names the Catalog product and no source code. */
    priced: (catalogProductId: string, listed = false) => add({ catalogProductId, codes: [], listed }),
    read: () => {
      calls += 1;
      const readAt = calls;
      // As the integration reads them: the oldest records first, a bounded number of them.
      const ready = rows
        .filter(({ retryAt, state }) => state !== 'differs' && retryAt <= now)
        .toSorted((left, right) => Number(left.listed) - Number(right.listed) || left.retryAt - right.retryAt)
        .slice(0, 500);
      const open = ready.filter(({ unfinished }) => unfinished).map(({ copyId }) => copyId);
      const due = ready
        .filter(({ unfinished }) => !unfinished)
        .map((row) => ({
          catalogProductId: row.catalogProductId,
          codes: row.codes,
          copyIds: [row.copyId],
          kind: kindOf(row),
        }));
      const alone = leftAlone().map((catalogProductId) => ({
        catalogProductId,
        codes: [],
        copyIds: [],
        kind: 'UNCHANGED' as const,
      }));
      const every =
        everyAt === null || everyAt <= now
          ? [{ catalogProductId: null, codes: [], copyIds: [everyId], kind: 'EVERY_PRODUCT' as const }]
          : [];
      return {
        due: [
          ...(open.length === 0
            ? []
            : [{ catalogProductId: null, codes: [], copyIds: open, kind: 'UNFINISHED' as const }]),
          ...due.filter(({ kind }) => kind === 'CHANGED' || kind === 'STOCK'),
          ...every,
          ...byTurns(
            alone,
            due.filter(({ kind }) => kind === 'UNCHANGED'),
          ),
        ].slice(0, 100),
        prices: {
          differing: count('differs'),
          due: count('due'),
          endUnknown: differingFor(END_UNKNOWN_REASON),
          failed: count('failed'),
          imprecise: differingFor(IMPRECISE_REASON),
          oldestDueSeconds: 0,
          stockDue: rows.filter(({ heldAt, stock }) => stock && heldAt === undefined).length,
          stockFailed: rows.filter(({ heldAt, stock, tries }) => stock && heldAt === undefined && tries > 0).length,
          stockHeld: rows.filter(({ heldAt }) => heldAt !== undefined).length,
          unchecked: count('due', true),
          unfinished: 0,
          unpriced: differingFor(UNPRICED_REASON),
        },
        readAt,
      };
    },
    record: ({ copies, readAt }: typeof RecordSymmyCopiesPayloadSchema.Type) => {
      calls += 1;
      /** Whether another run sent the product after this one read the owners. */
      const isOutrun = ({ attempt, catalogProductId = '' }: LedgerCopy) =>
        (keptAt.get(catalogProductId) ?? 0) > readAt &&
        (attempt === undefined || sent.get(catalogProductId)?.attempt.digest !== attempt.digest);
      const counts = (copy: LedgerCopy) => {
        const isUnsent = copy.sentIds === undefined && ['DIFFERS', 'FAILED', 'SENT'].includes(copy.outcome);
        return isUnsent ? !isOutrun(copy) : stands(copy);
      };
      const writes: SymmySentCopy[] = [];
      for (const copy of copies) {
        if (copy.nextPriceChange !== undefined) {
          const { at: moment, catalogProductId } = copy.nextPriceChange;
          add({ catalogProductId, codes: [], retryAt: DateTime.toEpochMillis(moment) });
        }
        // Another run has sent the product since: nothing is settled, and what was due stays due.
        if (counts(copy)) {
          writes.push(...(copy.outcome === 'SENT' ? [send(copy)] : []));
          settleHeld(copy, readAt);
          note(copy);
          endOrPause(copy);
        }
      }
      return { recorded: copies.length, sent: writes };
    },
    records: () => rows.map(({ copyId }) => copyId),
    /** Why products differ or failed. */
    reasons: () => rows.flatMap(({ reason }) => reason ?? []).toSorted(),
    /** When the products are due for a price that changes by itself. */
    scheduled: () =>
      rows.flatMap(({ catalogProductId, retryAt }) => (retryAt > now ? [{ catalogProductId, retryAt }] : [])),
    tick: Clock.currentTimeMillis.pipe(
      Effect.tap((millis) =>
        Effect.sync(() => {
          now = millis;
        }),
      ),
    ),
    unchecked: () => count('due', true),
    /** An earlier run kept the write of every product and did not send it. */
    keptBefore: () => {
      isKeptBefore = true;
    },
    /** How many products ever had a write kept. */
    everKept: () => keptAt.size,
    /** How much accepted stock a copy failed to bring to the shop. */
    stockFailed: () => rows.filter(({ heldAt, stock, tries }) => stock && heldAt === undefined && tries > 0).length,
    /** How much accepted stock waits for a change of its source. */
    stockHeld: () => rows.filter(({ heldAt }) => heldAt !== undefined).length,
    /** The codes of every record still kept. */
    waiting: () => rows.map(({ codes }) => codes),
  };
};

const conflict = (code: string) =>
  Response.json({ code, detail: code, status: 409, title: code, type: 'about:blank' }, { status: 409 });
/**
 * Catalog, Pricing, Inventory, the integration's records and the shop over one set of products, counting what a copy
 * asks Catalog for.
 */
const ownersOf = (
  products: readonly OwnedProduct[],
  catalogue = 0,
  legalEntityId: string | undefined = route.legalEntityId,
  routeId: string = route.routeId,
) => {
  const productIdOf = (index: number) => uuidOf(3, catalogue * 10_000 + index);
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: uuidOf(5, 1),
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  };
  const metreRef = { ...unitRef, resourceId: uuidOf(5, 2) };
  const inventoryRef = (kind: string, index: number) => ({
    moduleId: 'commerce.inventory',
    resourceId: uuidOf(6, index),
    resourceType: `commerce.inventory.${kind}`,
    tenantId,
  });
  const enrolled = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
    ...Schema.encodeSync(SymmyRouteContextResponseSchema)(route),
    inventorySource: {
      additionalUnits: [{ code: 'm', divisible: true, unitRef: metreRef }],
      customerConfigurationId: 'copy-configuration',
      externalScope: 'copy-scope',
      issuer: { backendId: 'copy-backend', backendKind: 'external_business_system' },
      locations: [{ locationKey: 'main', stockLocationRef: inventoryRef('stock-location', 1) }],
      namespace: 'copy-inventory',
      policyRef: inventoryRef('source-provisioning-policy', 1),
      unitRef,
    },
    legalEntityId,
    routeId,
  });
  const correlation = {
    issuerId: route.issuerId,
    mappingRevision: 'mapping-1',
    recordNamespace: route.sourceNamespace,
    routeScope: route.sourceRouteId ?? route.routeId,
  };
  /** Per Catalog request: the source records it names (0: it asks for every product) and the products answered. */
  const catalogReads: { readonly named: number; readonly products: number }[] = [];
  const writes: {
    readonly code: string;
    readonly price: unknown;
    readonly removed?: true;
    readonly sku: string;
    readonly stock: unknown;
  }[] = [];
  /** Requests per read or write, by the last segment of its path. */
  const calls = new Map<string, number>();
  const called = (name: string) => calls.get(name) ?? 0;
  const hooks: OwnerHooks = {
    asked: Effect.succeed,
    failsInGroup: () => null,
    leavesOut: () => [],
    needsApproval: () => false,
    parks: () => false,
    refusal: () => Response.json({ detail: 'Refused by the test' }, { status: 503 }),
    refusesRead: () => false,
    refusesWrite: () => false,
    replies: (answer) => answer,
    saved: () => {},
    stocks: () => true,
    storesStock: () => true,
    wrote: () => {},
  };
  const ledger = ledgerOf();
  /** The product of a Variant: the further ones of a product are numbered 10,000 apart. */
  const at0 = (variant: string) => products[Number(variant.slice(-12)) % 10_000];
  const secondVariantId = (index: number) => uuidOf(2, index);

  const catalogPage = (input: typeof CatalogSourceProductPageRequestSchema.Type) => {
    const records = new Set<string>(input.sourceRecordIds ?? input.productIds);
    const matching = [...products.entries()].filter(
      ([index, { code, recordId }]) =>
        input.productIds?.some((id) => id === productIdOf(index)) ??
        (input.sourceRecordIds === undefined ||
          records.has(recordId ?? `product:erpId:${code}`) ||
          records.has(`variant:variantId:${code}-V1`)),
    );
    const page = matching.slice(input.offset, input.offset + input.limit);
    catalogReads.push({ named: records.size, products: page.length });
    return {
      count: matching.length,
      items: page.map(
        ([
          index,
          { code, recordId, secondVariantChangesAt, sku, sourceContinuation, variantCount = 1, withoutSku },
        ]) => {
          const productRef = {
            moduleId: 'commerce.catalog',
            resourceId: productIdOf(index),
            resourceType: 'commerce.catalog.product',
            tenantId,
          };
          const id = uuidOf(4, index);
          const further = Array.from({ length: variantCount - 1 }, (_, each) => uuidOf(4, (each + 1) * 10_000 + index));
          const ids = [id, ...(secondVariantChangesAt === undefined ? [] : [secondVariantId(index)]), ...further];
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
              variants: ids.map((each) => ({
                lifecycle: 'ACTIVE',
                productRef,
                variantId: each,
                variantRef: { ...productRef, resourceId: each, resourceType: 'commerce.catalog.variant' },
              })),
            },
            source: { ...correlation, recordId: recordId ?? `product:erpId:${code}` },
            variantId: id,
            variantSources: ids.map((each, position) => ({
              // As JSON carries it: what is undefined is absent.
              sku: withoutSku === true ? undefined : [sku, `${sku}-${String(position + 1)}`][Math.min(position, 1)],
              source: { ...correlation, recordId: `variant:variantId:${code}-V${String(position + 1)}` },
              sourceContinuation,
              variantId: each,
            })),
          };
        },
      ),
    };
  };
  const pricePage = (input: typeof CatalogPagePricesRequestSchema.Type) => ({
    _tag: 'CATALOG_PAGE_PRICED',
    baseStates: input.items.flatMap((item) => {
      const variant = item.catalogSelection.variantRef.resourceId;
      const product = at0(variant);
      if (input.baseStates === undefined || product?.price === 'UNPROVEN') {
        return [];
      }
      const nextChangeAt = isSecond(variant) ? product?.secondVariantChangesAt : product?.nextPriceChangeAt;
      const ended = product?.price === 'ENDED' ? { priceId: uuidOf(7, 1), revision: 1 } : undefined;
      // As JSON carries it: what is undefined is absent.
      return [{ ended, nextChangeAt, variantId: variant }];
    }),
    effectiveAt: DateTime.formatIso(DateTime.makeUnsafe(ledger.now())),
    prices: input.items.map((item) => {
      const amount = at0(item.catalogSelection.variantRef.resourceId)?.price;
      if (amount === 'ENDED' || amount === 'NEVER') {
        return { ...item, _tag: 'NO_APPLICABLE_PRICE', retryable: false };
      }
      if (amount === 'UNPROVEN') {
        return { ...item, _tag: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNAVAILABLE', retryable: true };
      }
      return {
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
          monetaryAmount: { amount, currencyCode: 'CZK' },
          monetaryBoundary: 'PRE_TAX',
          revision: at0(item.catalogSelection.variantRef.resourceId)?.revision ?? 1,
          revisionId: uuidOf(7, 2),
        },
        quantityTiers: { _tag: 'QUANTITY_TIERS_CURRENT', tiers: [] },
      };
    }),
  });
  const onHandPage = (input: typeof CatalogVariantOnHandPageRequestSchema.Type) => ({
    backend: { backendId: 'copy-backend', kind: 'external_business_system' },
    customerConfigurationId: input.customerConfigurationId,
    items: (hooks.stocks() ? input.variantRefs : []).map((variantRef) => {
      const product = at0(variantRef.resourceId);
      const countedIn = product?.countedIn === undefined ? unitRef : metreRef;
      const quantity = { amount: product?.stock, unitRef: countedIn };
      return {
        outcome: 'ON_HAND',
        positions: [
          {
            onHand: { _tag: 'OWNER_RECORDED', observedAt: figuresAt(product), quantity },
            positionRef: inventoryRef('stock-position', 1),
            stockLocation: { displayName: 'Main', ref: inventoryRef('stock-location', 1) },
          },
        ],
        stockItem: {
          bindingRef: inventoryRef('catalog-to-stock-binding', 1),
          exactSelectionMeaning: { id: variantRef.resourceId, kind: 'PRODUCT_VARIANT' },
          stockItemRef: inventoryRef('stock-item', 1),
          unitRef: countedIn,
        },
        total: quantity,
        variantRef,
      };
    }),
    purpose: 'INFORMATIONAL_DISPLAY',
    sharingEligibility: 'NOT_EVALUATED',
  });
  /** The idempotency keys of the writes, in order. */
  const keys: (string | null)[] = [];
  /** What each write asked Core for beside running it. */
  const intents: (string | null)[] = [];
  /** The product codes of each write that reached the shop, whatever it answered. */
  const sentTogether: (readonly string[])[] = [];
  /** The requests kept for approval: their content by their key. */
  const parked = new Map<string, string>();
  /** What such a request is answered with, whole. */
  const replies = new Map<Request, Response>();
  /** Saves one product, and what the shop says of it. */
  const save = (command: WrittenProduct) => {
    const [variant] = command.variants;
    assert.isOk(variant);
    hooks.wrote(variant);
    const write = {
      code: command.erpCode,
      price: variant.priceNetMinor,
      sku: variant.sku,
      stock: variant.stockOnHand,
    };
    hooks.saved(command);
    writes.push(variant.priceRemoved === undefined ? write : { ...write, removed: variant.priceRemoved });
    const stated = command.variants.flatMap((each) => (each.stockOnHand === undefined ? [] : [each.catalogVariantId]));
    const stock = hooks.storesStock(command.erpCode) && stated.length > 0 ? { stockTaken: stated } : {};
    const notApplied = hooks.leavesOut(command.erpCode);
    if (notApplied.length > 0) {
      return { ...stock, notApplied, outcome: 'UPDATED', productId: 'native' };
    }
    return products.find(({ code }) => code === command.erpCode)?.endUnknown === true
      ? { ...stock, outcome: 'UNCHANGED', priceEndsUnknown: 1, productId: 'native' }
      : { ...stock, outcome: 'UPDATED', productId: 'native' };
  };
  const answer = async (request: Request) => {
    const { pathname } = new URL(request.url);
    const name = pathname.slice(pathname.lastIndexOf('/') + 1);
    calls.set(name, called(name) + 1);
    const body: unknown = await request.json();
    const termsOf =
      name === 'symmy-variant-sales-terms'
        ? Schema.decodeUnknownSync(SymmyVariantSalesTermsRequestSchema)(body).variantIds
        : [];
    if (hooks.refusesRead(name, termsOf)) {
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
      const { variantIds } = Schema.decodeUnknownSync(SymmyVariantSalesTermsRequestSchema)(body);
      return {
        items: variantIds.flatMap((id) => {
          const salesTerms = at0(id)?.terms;
          return salesTerms === undefined ? [] : [{ salesTerms, statedAt: figuresAt(at0(id)), variantId: id }];
        }),
      };
    }
    if (pathname.endsWith('/reads/symmy-copy-recovery')) {
      return ledger.read();
    }
    if (pathname.endsWith('/actions/record-symmy-copies')) {
      return ledger.record(Schema.decodeUnknownSync(RecordSymmyCopiesPayloadSchema)(body));
    }
    const { command } = Schema.decodeUnknownSync(UpsertWriteSchema)(body);
    keys.push(request.headers.get('idempotency-key'));
    intents.push(request.headers.get('x-action-intent'));
    const written = Predicate.isTagged(command, 'UpsertSourceProducts') ? command.products : [command];
    sentTogether.push(written.map(({ erpCode }) => erpCode));
    const key = request.headers.get('idempotency-key') ?? '';
    const content = JSON.stringify(body);
    const kept = parked.get(key);
    if (kept !== undefined) {
      replies.set(
        request,
        conflict(kept === content ? 'action_invocation_state_invalid' : 'action_request_hash_conflict'),
      );
      return null;
    }
    if (hooks.needsApproval()) {
      replies.set(
        request,
        Response.json(
          {
            _tag: 'ImportSourceCatalogActionForbiddenProblem',
            code: 'action_approval_required',
            detail: 'This Action needs an approved mandate before it can run',
            status: 403,
            title: 'Forbidden',
            type: 'https://ontos.dev/problems/test',
          },
          { headers: { 'content-type': 'application/problem+json' }, status: 403 },
        ),
      );
      return null;
    }
    // One write is one transaction: refused for one product, nothing of the others is saved either.
    if (written.some(({ erpCode }) => hooks.refusesWrite(erpCode))) {
      return null;
    }
    if (written.some(({ erpCode }) => hooks.parks(erpCode))) {
      parked.set(key, content);
      const accepted = Response.json(
        { _tag: 'ActionProposalAccepted', expiresAt: '2099-01-01T00:00:00.000Z', proposalId: uuidOf(1, parked.size) },
        { status: 202 },
      );
      replies.set(request, accepted);
      return null;
    }
    const applied = { entityIds: ['native'], revision: 1 };
    const reply: ShopReply = Predicate.isTagged(command, 'UpsertSourceProducts')
      ? {
          ...applied,
          sourceUpserts: command.products.map((product) => {
            const { erpCode, sourceRecordId } = product;
            const message = hooks.failsInGroup(erpCode);
            return message === null
              ? { ...save(product), sourceRecordId }
              : { message, outcome: 'FAILED', sourceRecordId };
          }),
        }
      : { ...applied, sourceUpsert: save(command) };
    return hooks.replies(reply);
  };
  const fakeFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    return answer(request).then(
      (body) => replies.get(request) ?? (body === null ? hooks.refusal() : Response.json(body)),
    );
  };
  let identifiers = 0;
  const admission: SymmyIngressAdmission = {
    ...assertion('symmy-integration'),
    acquireOwnerAssertion: ({ audience }) =>
      Effect.suspend(() => hooks.asked(audience)).pipe(Effect.andThen(ledger.tick), Effect.as(assertion(audience))),
    acquireRouteAssertion: () => {
      calls.set('route', called('route') + 1);
      return Effect.succeed({ ...assertion('symmy-integration'), route: enrolled });
    },
    newRequestIdentifier: Effect.sync(() => {
      identifiers += 1;
      return `owners-${String(identifiers)}`;
    }),
  };
  const copy = (codes: readonly string[]) =>
    copySymmyProductsToMerchandise(admission, new Set(codes)).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );
  return {
    admission,
    called,
    catalogReads,
    copy,
    fakeFetch,
    hooks,
    intents,
    keys,
    ledger,
    parked,
    productIdOf,
    sentTogether,
    writes,
  };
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
    const result = yield* owners.copy(products.map(({ code }) => code));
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
  test: (shell: {
    readonly commit: Effect.Effect<void>;
    readonly errors: readonly string[];
    readonly logs: readonly string[];
  }) => Effect.Effect<void>,
) {
  const errors: string[] = [];
  const logs: string[] = [];
  const quiet: Console.Console = Object.assign(Object.create(yield* Console.Console), {
    error: (line: string) => {
      errors.push(line);
    },
    log: (line: string) => {
      logs.push(line);
    },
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
    yield* test({ commit, errors, logs });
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
const EFFECTS = 3;
const STEP_MS = 100;
const PRODUCT_MS = 1000;
/** An owner commits one effect of a product after another; the products of an import one second apart. */
const settledAt = (product: number, effect: number) => product * PRODUCT_MS + (effect + 1) * STEP_MS;

/** These tests step through minutes or hours of the test clock, or write thousands of products. */
const LONG_TEST_MS = 60_000;

it.effect(
  'keeps up with owners that commit for ten minutes and copies each product once',
  () => {
    const products = ownedProducts(600);
    const owners = ownersOf(products);
    owners.hooks.asked = (audience) => Effect.sleep(CALL_MS.get(audience) ?? 0);
    const lags: number[] = [];
    let now = 0;
    /** Commits what the owners settled in the last step; whether they settled anything. */
    const settleEffects = () => {
      let committed = false;
      const index = Math.floor(now / PRODUCT_MS);
      const product = products[index];
      for (const effect of product === undefined ? [] : Array.from({ length: EFFECTS }, (_, each) => each)) {
        if (product !== undefined && settledAt(index, effect) === now) {
          committed = true;
          product.price = effect === 1 ? '20' : product.price;
          product.stock = effect === 2 ? '5' : product.stock;
          if (effect === EFFECTS - 1) {
            owners.ledger.due(product.code);
          }
        }
      }
      return committed;
    };
    let noted = 0;
    return shellProcess(owners, ({ commit, errors }) =>
      Effect.gen(function* importProducts() {
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* Effect.gen(function* stepImport() {
          now += STEP_MS;
          yield* advance(STEP_MS);
          for (const { code } of owners.writes.slice(noted)) {
            lags.push(now - settledAt(Number(code.slice(2)), EFFECTS - 1));
          }
          noted = owners.writes.length;
          if (settleEffects()) {
            yield* commit;
          }
        }).pipe(Effect.repeat({ times: (600 * PRODUCT_MS + 15_000) / STEP_MS }));
        expect(errors).toEqual([]);
        expect(owners.writes).toHaveLength(600);
        expect(new Set(codesOf(owners.writes)).size).toBe(600);
        expect(owners.writes.every(({ price, stock }) => price === 2000 && stock === 5)).toBe(true);
        expect(Math.max(...lags)).toBeLessThan(8000);
        // One Catalog, price, stock and sales terms page per run, however many commits arrive.
        const runs = owners.called('external-price-source-scopes');
        expect(runs).toBeLessThanOrEqual(125);
        for (const read of [
          'catalog-source-product-page',
          'catalog-page-prices',
          'catalog-variant-on-hand-page',
          'symmy-variant-sales-terms',
        ]) {
          expect(owners.called(read), read).toBe(runs);
        }
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'keeps the products of an unreadable price page as failed, and a later process copies only them',
  () => {
    const products = ownedProducts(500);
    const owners = ownersOf(products);
    const missed = products.slice(0, 3);
    for (const product of missed) {
      product.price = '20';
      owners.ledger.due(product.code);
    }
    owners.hooks.refusesRead = (name) => name === 'catalog-page-prices';
    return Effect.gen(function* missedPrices() {
      yield* shellProcess(owners, () =>
        Effect.gen(function* overloaded() {
          yield* copySymmyProductsOnCommit(owners.admission);
          // Far longer than the ten minutes after which a product used to be dropped.
          yield* advance(60_000).pipe(Effect.repeat({ times: 120 }));
          expect(owners.writes).toEqual([]);
          expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 3 });
        }),
      );
      owners.hooks.refusesRead = () => false;
      yield* shellProcess(owners, () =>
        Effect.gen(function* afterRestart() {
          yield* recoverSymmyCopies(owners.admission);
          yield* advance(60_000).pipe(Effect.repeat({ times: 70 }));
          expect(owners.writes.map(({ code, price }) => [code, price])).toEqual([
            ['P-0000', 2000],
            ['P-0001', 2000],
            ['P-0002', 2000],
          ]);
          expect(owners.catalogReads.every((read) => read.named > 0)).toBe(true);
          expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
        }),
      );
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'keeps the record of a change accepted while a run copies the product',
  () => {
    const products = ownedProducts(1);
    const owners = ownersOf(products);
    owners.ledger.due('P-0000');
    return shellProcess(owners, () =>
      Effect.gen(function* changeDuringRun() {
        const released = yield* Deferred.make<true>();
        owners.hooks.asked = (audience) => (audience === 'merchandise' ? Deferred.await(released) : Effect.void);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* until(() => owners.called('catalog-page-prices') === 1);
        yield* settle;
        for (const product of products) {
          product.price = '30';
        }
        owners.ledger.due('P-0000');
        yield* Deferred.succeed(released, true);
        yield* until(() => owners.writes.length === 1);
        yield* seconds(10);
        expect(owners.writes.map(({ price }) => price)).toEqual([1000, 3000]);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'counts and names a variant whose price has more than two decimals until a copy brings one the shop can hold',
  () => {
    const products = ownedProducts(2);
    const owners = ownersOf(products);
    const [imprecise] = products;
    assert.isOk(imprecise);
    imprecise.price = '0.364';
    owners.ledger.due('P-0000');
    owners.ledger.due('P-0001');
    return shellProcess(owners, ({ commit, errors }) =>
      Effect.gen(function* countDifferences() {
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* until(() => owners.writes.length === 2);
        yield* seconds(40);
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 0 });
        expect(errors).toEqual([expect.stringContaining('1 variants have a price or quantity price of more than two')]);
        imprecise.price = '0.36';
        owners.ledger.due('P-0000');
        yield* commit;
        yield* seconds(10);
        expect(owners.writes.at(-1)).toMatchObject({ code: 'P-0000', price: 36 });
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

const HOUR = 60 * 60_000;

it.effect(
  'checks products once a minute also while an import changes others all the time',
  () => {
    const products = ownedProducts(200);
    const owners = ownersOf(products);
    owners.ledger.everyProductAt(0);
    return shellProcess(owners, ({ commit }) =>
      Effect.gen(function* busyImport() {
        yield* recoverSymmyCopies(owners.admission);
        yield* Effect.gen(function* change() {
          owners.ledger.due('P-0000');
          yield* commit;
          yield* seconds(2);
        }).pipe(Effect.repeat({ times: 150 }));
        const checked = new Set(codesOf(owners.writes));
        expect(checked.size).toBeGreaterThan(20);
        // One run a minute of at most 20 writes, so the import keeps the shop's only write lane.
        expect(owners.sentTogether.length).toBeLessThanOrEqual(150 + 6 * 20);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'copies what is finished past a thousand products an import still works on, and each of those when it is finished',
  () => {
    const products = ownedProducts(1002);
    const owners = ownersOf(products);
    for (const { code } of products.slice(0, 1000)) {
      owners.ledger.begun(code);
    }
    owners.ledger.due('P-1000', 'P-1001');
    return Effect.gen(function* unfinishedImport() {
      yield* shellProcess(owners, () =>
        Effect.gen(function* others() {
          yield* recoverSymmyCopies(owners.admission);
          yield* seconds(45);
          expect(codesOf(owners.writes).toSorted()).toEqual(['P-1000', 'P-1001']);
        }),
      );
      // The last step settles while no Shell runs, long after the first one did.
      yield* TestClock.adjust(3 * 60 * 60_000);
      owners.ledger.finished('P-0500');
      yield* shellProcess(owners, () =>
        Effect.gen(function* finished() {
          yield* recoverSymmyCopies(owners.admission);
          yield* seconds(45);
          expect(codesOf(owners.writes).slice(2)).toEqual(['P-0500']);
        }),
      );
    });
  },
  LONG_TEST_MS,
);

const minutes = (count: number) => advance(1000).pipe(Effect.repeat({ times: count * 60 - 1 }), Effect.asVoid);

const termsIn = (unit: 'ks' | 'm'): NonNullable<OwnedProduct['terms']> => ({
  discountsExcluded: true,
  minimumQuantity: '5',
  orderMultiple: '5',
  packageQuantity: null,
  priceTiers: [{ minimumQuantity: '10', priceNetMinor: 900 }],
  unit,
});
/** What the shop holds after the writes the copy sent, as Merchandise applies them, and its answers in turn. */
const shopAfter = Effect.fnUntraced(function* shopAfter(sent: readonly WrittenProduct[]) {
  const taken = new Map<string, TakenSourcePrice>();
  const answers: unknown[] = [];
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  for (const [index, command] of sent.entries()) {
    const change = yield* evolveMerchandiseState(state, command, {
      actor: { principalId: uuidOf(9, 1), tenantId },
      now: DateTime.add(DateTime.makeUnsafe(at), { hours: index }),
      resourceId: `write-${String(index)}`,
      takenSourcePrices: taken,
      tax: TEST_TAX,
    }).pipe(Effect.orDie);
    ({ state } = change);
    answers.push(change.sourceUpsert);
    for (const row of change.takenSourcePrices ?? []) {
      taken.set(row.catalogVariantId, row);
    }
  }
  return { answers, products: new Map(state.products.map((product) => [product.erpCode, product])), state };
});
/** The writes as they were before the copy said that it could not read the terms. */
const unmarked = (sent: readonly WrittenProduct[]): readonly WrittenProduct[] =>
  sent.map((command) => ({
    ...command,
    variants: command.variants.map(({ termsUnread: _unread, ...variant }) => variant),
  }));

it.effect('a product that turns into pieces keeps the price of its metre until its terms can be read', () => {
  const products = ownedProducts(2);
  const [turned, other] = products;
  assert.isOk(turned);
  assert.isOk(other);
  Object.assign(turned, { countedIn: 'm', stock: '3', terms: termsIn('m') });
  Object.assign(other, { terms: termsIn('ks') });
  const owners = ownersOf(products);
  const sent: WrittenProduct[] = [];
  owners.hooks.saved = (command) => {
    sent.push(command);
  };
  const codes = [turned.code, other.code];
  return Effect.gen(function* turnedIntoPieces() {
    yield* owners.copy(codes);
    const before = (yield* shopAfter(sent)).products.get(turned.code);
    expect(before).toMatchObject({ currentPriceMinor: 1000, unit: 'm' });
    // Pieces at 1.20, and the ERP's terms of them cannot be read; the other product has a new price as well.
    delete turned.countedIn;
    Object.assign(turned, { price: '1.2', revision: 2, stock: '7', terms: termsIn('ks') });
    Object.assign(other, { price: '12', revision: 2 });
    owners.hooks.refusesRead = (name) => name === 'symmy-variant-sales-terms';
    yield* owners.copy(codes);
    const during = yield* shopAfter(sent);
    expect(during.products.get(turned.code)).toEqual(before);
    expect(during.products.get(other.code)).toMatchObject({ currentPriceMinor: 1200, unit: 'ks' });
    const answered = sent.findLastIndex(({ erpCode }) => erpCode === turned.code);
    expect(during.answers[answered]).toMatchObject({
      notApplied: [
        { figure: 'TERMS', reason: 'UNDATED' },
        { figure: 'PRICE', reason: 'NOT_STORED' },
      ],
    });
    owners.hooks.refusesRead = () => false;
    yield* owners.copy(codes);
    const after = (yield* shopAfter(sent)).products.get(turned.code);
    expect(after).toMatchObject({ currentPriceMinor: 120, minimumQuantity: 5, unit: 'ks' });
  });
});

it.effect(
  'a copy that could not read the terms undoes nothing when it reaches the shop after one that read them',
  () => {
    const products = ownedProducts(1);
    const [product] = products;
    assert.isOk(product);
    Object.assign(product, { stock: '7', terms: termsIn('m') });
    const owners = ownersOf(products);
    const sent: WrittenProduct[] = [];
    owners.hooks.saved = (command) => {
      sent.push(command);
    };
    return Effect.gen(function* lateWrite() {
      owners.hooks.refusesRead = (name) => name === 'symmy-variant-sales-terms';
      yield* owners.copy([product.code]);
      owners.hooks.refusesRead = () => false;
      Object.assign(product, { countedIn: 'm', stock: '3' });
      yield* owners.copy([product.code]);
      const [late, repair] = sent;
      assert.isOk(late);
      assert.isOk(repair);
      // The first one is held up on its way and executed last, with the same time of its count.
      const { answers, products: rows } = yield* shopAfter([repair, late]);
      const expected = (yield* shopAfter([repair])).products.get(product.code);
      expect(expected).toMatchObject({ minimumQuantity: 5, unit: 'm' });
      expect(rows.get(product.code)).toEqual(expected);
      expect(answers.at(-1)).toMatchObject({
        notApplied: [{ figure: 'TERMS', reason: 'UNDATED' }],
        outcome: 'UNCHANGED',
      });
      expect(answers.at(-1)).not.toHaveProperty('stockTaken');
    });
  },
);

it.effect(
  'a refused page of sales terms creates no product, and copies the products the shop has as ever',
  () => {
    const products = ownedProducts(4);
    const [created, known, filler, readable] = products;
    assert.isOk(created);
    assert.isOk(known);
    assert.isOk(filler);
    assert.isOk(readable);
    Object.assign(created, { terms: termsIn('m') });
    Object.assign(known, { terms: termsIn('ks') });
    // It fills the first page of 100 variants; the last product is read with the second.
    Object.assign(filler, { terms: termsIn('ks'), variantCount: 98 });
    Object.assign(readable, { terms: termsIn('ks') });
    const owners = ownersOf(products);
    const sent: WrittenProduct[] = [];
    owners.hooks.saved = (command) => {
      sent.push(command);
    };
    // The shop of this test answers as Merchandise does, which is checked below.
    const refused = { outcome: 'REFUSED', productId: 'native', reason: 'SOURCE_FIGURES_INCOMPLETE' };
    owners.hooks.replies = (answer) => {
      const last = sent.at(-1);
      const isUnread = last?.erpCode === created.code && last.variants.some((variant) => 'termsUnread' in variant);
      return isUnread ? { ...answer, sourceUpsert: refused } : answer;
    };
    owners.hooks.refusal = () => Response.json({ detail: 'Refused by the test', status: 403 }, { status: 403 });
    return shellProcess(owners, ({ commit }) =>
      Effect.gen(function* refusedPage() {
        owners.ledger.due(known.code, filler.code);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(8);
        // What can be read carries no mark.
        expect(sent.flatMap(({ variants }) => variants).some((variant) => 'termsUnread' in variant)).toBe(false);

        for (const product of products) {
          Object.assign(product, { price: '12', revision: 2, stock: '7' });
        }
        owners.hooks.refusesRead = (_name, variantIds) => variantIds.some((id) => id !== uuidOf(4, 3));
        const before = sent.length;
        for (const { code } of products) {
          owners.ledger.due(code);
        }
        yield* commit;
        yield* seconds(3);
        // One write of each, the new product's included.
        expect(codesOf(owners.writes.slice(before)).toSorted()).toEqual(products.map(({ code }) => code));
        const during = yield* shopAfter(sent);
        expect(during.products.has(created.code)).toBe(false);
        expect(during.products.get(readable.code)).toMatchObject({ currentPriceMinor: 1200, minimumQuantity: 5 });
        expect(during.answers).toContainEqual(
          expect.objectContaining({ outcome: 'REFUSED', reason: 'SOURCE_FIGURES_INCOMPLETE' }),
        );
        // Every other product is what the very same writes made of it before.
        const others = (from: readonly WrittenProduct[]) => from.filter(({ erpCode }) => erpCode !== created.code);
        expect((yield* shopAfter(others(sent))).state).toEqual((yield* shopAfter(others(unmarked(sent)))).state);
        expect(during.products.get(known.code)).toMatchObject({
          currentPriceMinor: 1200,
          minimumQuantity: 5,
          unit: 'ks',
        });
        expect(owners.ledger.reasons()).toEqual(['UNREADABLE', 'UNREADABLE', 'UNREADABLE']);

        // The pause between two tries grows; the records' own try then brings the product, in its unit.
        const reads = owners.called('symmy-variant-sales-terms');
        yield* minutes(10);
        expect(owners.called('symmy-variant-sales-terms') - reads).toBeLessThanOrEqual(8);
        owners.hooks.refusesRead = () => false;
        created.countedIn = 'm';
        yield* minutes(70);
        const after = yield* shopAfter(sent);
        expect(after.products.get(created.code)).toMatchObject({
          minimumQuantity: 5,
          sourceUnitOwned: true,
          unit: 'm',
        });
        expect(after.products.size).toBe(4);
        expect(owners.ledger.records()).toEqual([]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'copies a price staff change or remove in Pricing within a minute, by its product alone',
  () => {
    const products = ownedProducts(400);
    const owners = ownersOf(products);
    const [changed, removed, unproven] = products;
    assert.isOk(changed);
    assert.isOk(removed);
    assert.isOk(unproven);
    return shellProcess(owners, () =>
      Effect.gen(function* editPrices() {
        yield* recoverSymmyCopies(owners.admission);
        yield* seconds(7);
        changed.price = '15.5';
        removed.price = 'ENDED';
        unproven.price = 'UNPROVEN';
        for (const index of [0, 1, 2]) {
          owners.ledger.priced(owners.productIdOf(index));
        }
        // Pricing also prices products no source of Symmy names: they are not copied and leave no record.
        owners.ledger.priced(uuidOf(3, 9999));
        // The lost notification of the commit costs one idle look at most.
        yield* seconds(45);
        expect(owners.catalogReads).toEqual([{ named: 4, products: 3 }]);
        expect(owners.writes).toEqual([
          { code: 'P-0000', price: 1550, sku: 'SKU-0000', stock: 1 },
          expect.objectContaining({ code: 'P-0001', removed: true }),
        ]);
        // An answer Pricing could not prove is no removal: the shop keeps the price until one is proved.
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 1 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'checks every product a little at a time behind what changes, and goes on after a restart where it stopped',
  () => {
    const products = ownedProducts(1050);
    const owners = ownersOf(products);
    owners.hooks.asked = (audience) => Effect.sleep(CALL_MS.get(audience) ?? 0);
    owners.ledger.everyProductAt(null);
    return Effect.gen(function* checkEveryProduct() {
      yield* shellProcess(owners, ({ commit }) =>
        Effect.gen(function* interrupted() {
          yield* recoverSymmyCopies(owners.admission);
          yield* minutes(1);
          // Eleven pages list the products; none is read whole at once.
          expect(owners.catalogReads.slice(0, 11).map((read) => read.products)).toEqual([
            ...Array.from({ length: 10 }, () => 100),
            50,
          ]);
          expect(owners.ledger.unchecked()).toBe(1050 - owners.writes.length);
          const last = products.at(1047);
          assert.isOk(last);
          last.price = '99';
          owners.ledger.priced(owners.productIdOf(1047));
          yield* commit;
          yield* seconds(12);
          expect(owners.writes.some(({ code, price }) => code === last.code && price === 9900)).toBe(true);
          expect(owners.ledger.unchecked()).toBeGreaterThan(200);
        }),
      );
      const before = owners.writes.length;
      yield* shellProcess(owners, () =>
        Effect.gen(function* resumed() {
          yield* recoverSymmyCopies(owners.admission);
          yield* minutes(1);
          // At most 44 products, then at least 5 seconds of rest.
          expect(owners.writes.length - before).toBeGreaterThan(60);
          yield* minutes(5);
          expect(new Set(codesOf(owners.writes)).size).toBe(1050);
          // The changed product is written for its change and once more for its check.
          expect(owners.writes).toHaveLength(1051);
          expect(owners.catalogReads.filter((read) => read.named === 0)).toHaveLength(11);
          expect(owners.ledger.unchecked()).toBe(0);
        }),
      );
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'checks every product again a day later, however often the Shell restarts meanwhile',
  () => {
    const owners = ownersOf(ownedProducts(3));
    owners.ledger.everyProductAt(0);
    const listings = () => owners.catalogReads.filter((read) => read.named === 0).length;
    const process = shellProcess(owners, () =>
      Effect.gen(function* tenHours() {
        yield* recoverSymmyCopies(owners.admission);
        yield* advance(30_000).pipe(Effect.repeat({ times: 10 * 120 - 1 }));
      }),
    );
    return Effect.gen(function* restarts() {
      yield* process;
      expect(listings()).toBe(1);
      expect(owners.writes).toHaveLength(3);
      yield* process;
      expect(listings()).toBe(1);
      yield* process;
      expect(yield* Clock.currentTimeMillis).toBeGreaterThan(24 * HOUR);
      expect(listings()).toBe(2);
      expect(owners.writes).toHaveLength(6);
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'leaves a busy shop to its customers: two slow writes in a row end the checks for a minute, but not a change',
  () => {
    const products = ownedProducts(100);
    const owners = ownersOf(products);
    let writing = 0;
    let together = 0;
    let slow = true;
    owners.hooks.asked = (audience) =>
      audience === 'merchandise'
        ? Effect.sleep(slow ? 3000 : 60).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                together = Math.max(together, writing);
              }),
            ),
            (write) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  writing += 1;
                }),
                () => write,
                () =>
                  Effect.sync(() => {
                    writing -= 1;
                  }),
              ),
          )
        : Effect.void;
    owners.ledger.everyProductAt(0);
    return shellProcess(owners, () =>
      Effect.gen(function* busyShop() {
        yield* recoverSymmyCopies(owners.admission);
        yield* minutes(10);
        // Unhindered it is 44 products a run; now it is two a minute, one at a time.
        expect(owners.writes.length).toBeGreaterThan(10);
        expect(owners.writes.length).toBeLessThanOrEqual(20);
        expect(together).toBe(1);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
        owners.ledger.priced(owners.productIdOf(99));
        yield* seconds(40);
        expect(codesOf(owners.writes)).toContain('P-0099');
        slow = false;
        yield* minutes(5);
        expect(new Set(codesOf(owners.writes)).size).toBe(100);
        expect(owners.ledger.unchecked()).toBe(0);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'ends a write whose reply stops after its headers, copies what is due behind it, and repeats it as it was',
  () => {
    const owners = ownersOf(ownedProducts(2));
    const signals: (AbortSignal | null | undefined)[] = [];
    const stopsOnce: typeof fetch = (input, init) =>
      owners.fakeFetch(input, init).then((response) => {
        if (owners.writes.length !== 1 || signals.length > 0) {
          return response;
        }
        signals.push(init?.signal);
        // The shop saved the product and began its answer; the rest never comes, and nothing closes the connection.
        const begun = new ReadableStream({ start: (reply) => reply.enqueue(new TextEncoder().encode('{"entity')) });
        return new Response(begun, { headers: { 'content-type': 'application/json' } });
      });
    return shellProcess({ ...owners, fakeFetch: stopsOnce }, () =>
      Effect.gen(function* stoppedReply() {
        owners.ledger.due('P-0000');
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(6);
        owners.ledger.due('P-0001');
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(20);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
        expect(signals.map((signal) => signal?.aborted)).toEqual([false]);
        yield* seconds(15);
        expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
        expect(codesOf(owners.writes)).toEqual(['P-0000', 'P-0001']);
        yield* minutes(1);
        // Whether the shop took it is not known: the very same request asks.
        expect(codesOf(owners.writes)).toEqual(['P-0000', 'P-0001', 'P-0000']);
        expect(owners.keys[2]).toBe(owners.keys[0]);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
);

it.effect('brings a price that changes by itself during a slow write, without waiting as if nothing were due', () => {
  const slowWriteMs = 3000;
  const startsAt = 60_000;
  const [product] = ownedProducts(1);
  assert.isOk(product);
  const owners = ownersOf([product]);
  product.nextPriceChangeAt = DateTime.formatIso(DateTime.makeUnsafe(startsAt + slowWriteMs / 2));
  owners.ledger.priced(owners.productIdOf(0), true);
  let slow = true;
  owners.hooks.asked = (audience) => {
    if (audience !== 'merchandise' || !slow) {
      return Effect.void;
    }
    slow = false;
    // Pricing starts the scheduled price while the shop still writes the one before: no owner commits anything.
    return Effect.sleep(slowWriteMs).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          product.price = '20';
          product.nextPriceChangeAt = DateTime.formatIso(DateTime.makeUnsafe(HOUR));
        }),
      ),
    );
  };
  return shellProcess(owners, () =>
    Effect.gen(function* changedMeanwhile() {
      // Away from the clock's zero, which a Shell without any commit would take for a commit just made.
      yield* advance(startsAt);
      yield* recoverSymmyCopies(owners.admission);
      yield* seconds(slowWriteMs / 1000 + 1);
      expect(owners.writes.map(({ price }) => price)).toEqual([1000]);
      // The slow write gives the checks a minute of rest. What is due keeps its next look: well before the half minute
      // after which a Shell that knows of nothing due asks again.
      yield* seconds(10);
      expect(owners.writes.map(({ price }) => price)).toEqual([1000, 2000]);
    }),
  );
});

it.effect(
  'keeps the records of the products a busy run did not reach, however they are named',
  () => {
    const owners = ownersOf(ownedProducts(20));
    let slow = true;
    owners.hooks.asked = (audience) => (audience === 'merchandise' && slow ? Effect.sleep(3000) : Effect.void);
    return shellProcess(owners, () =>
      Effect.gen(function* busyChecks() {
        for (let index = 0; index < 20; index += 1) {
          owners.ledger.priced(owners.productIdOf(index), true);
        }
        // Catalog holds no such product of the company: only that is said to be done without a copy.
        owners.ledger.priced(uuidOf(3, 9999), true);
        yield* recoverSymmyCopies(owners.admission);
        yield* seconds(8);
        expect(owners.writes).toHaveLength(2);
        expect(owners.ledger.unchecked()).toBe(18);
        slow = false;
        yield* minutes(3);
        expect(new Set(codesOf(owners.writes)).size).toBe(20);
        expect(owners.ledger.unchecked()).toBe(0);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'takes only a price that ended for removed, and says of each which price it is and when Pricing said so',
  () => {
    const products = ownedProducts(3);
    const owners = ownersOf(products);
    const [priced, ended, never] = products;
    assert.isOk(priced);
    assert.isOk(ended);
    assert.isOk(never);
    priced.terms = { minimumQuantity: '5' };
    ended.price = 'ENDED';
    // Never priced under this key: a new product, or a company whose market, unit, channel or currency changed.
    never.price = 'NEVER';
    const taken = new Map<string, object>();
    owners.hooks.wrote = ({ sku, ...variant }) => {
      taken.set(sku, variant);
    };
    return owners.copy(products.map(({ code }) => code)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const observedAt = DateTime.makeUnsafe(owners.ledger.now());
          const priceKey = `cz|B2C|CZK|${uuidOf(5, 1)}|1`;
          const priceSource = { observedAt, priceId: uuidOf(7, 1), priceKey, revision: 1 };
          expect(taken.get(priced.sku)).toMatchObject({
            minimumQuantity: 5,
            priceNetMinor: 1000,
            priceSource,
            termsStatedAt: DateTime.makeUnsafe(at),
          });
          expect(taken.get(ended.sku)).toMatchObject({ priceRemoved: true, priceSource });
          for (const field of ['priceNetMinor', 'priceRemoved', 'priceSource', 'termsStatedAt']) {
            expect(taken.get(never.sku)).not.toHaveProperty(field);
          }
        }),
      ),
    );
  },
);

it.effect('reports a price whose end the shop could not tie to the one it sells at, and keeps it counted', () => {
  const products = ownedProducts(1);
  const owners = ownersOf(products);
  const [ended] = products;
  assert.isOk(ended);
  ended.price = 'ENDED';
  ended.endUnknown = true;
  owners.ledger.due(ended.code);
  return shellProcess(owners, ({ errors }) =>
    Effect.gen(function* unknownEnd() {
      yield* recoverSymmyCopies(owners.admission);
      yield* minutes(1);
      expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 0 });
      expect(errors).toEqual([expect.stringContaining('a price of 1 variants ended in Pricing')]);
    }),
  );
});

it.effect(
  'reports products that never had a price under the price key as configuration, and leaves the shop as it is',
  () => {
    const products = ownedProducts(3);
    const owners = ownersOf(products);
    const [ended, ...moved] = products;
    assert.isOk(ended);
    ended.price = 'ENDED';
    // As after a change of the company's market, unit, channel or currency.
    for (const product of moved) {
      product.price = 'NEVER';
    }
    for (const index of products.keys()) {
      owners.ledger.priced(owners.productIdOf(index));
    }
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* changedKey() {
        yield* recoverSymmyCopies(owners.admission);
        yield* minutes(1);
        expect(owners.writes.filter(({ removed }) => removed === true).map(({ code }) => code)).toEqual(['P-0000']);
        expect(errors.filter((line) => line.includes('configuration of'))).toEqual([
          expect.stringContaining('2 variants never had a price in Pricing'),
        ]);
      }),
    );
  },
);

it.effect('records at listing when each product first changes its price, long before its check comes', () => {
  const products = ownedProducts(120);
  const owners = ownersOf(products);
  const last = products.at(-1);
  assert.isOk(last);
  const [early, late] = [6 * HOUR, 9 * HOUR];
  // The Variant whose price changes first is not the first one of the product.
  last.nextPriceChangeAt = DateTime.formatIso(DateTime.makeUnsafe(late));
  last.secondVariantChangesAt = DateTime.formatIso(DateTime.makeUnsafe(early));
  owners.ledger.everyProductAt(0);
  // The shop is so slow that the checks have hardly begun, and Pricing cannot be read at first.
  owners.hooks.asked = (audience) => (audience === 'merchandise' ? Effect.sleep(3000) : Effect.void);
  let unreadable = true;
  owners.hooks.refusesRead = (name) => unreadable && name === 'catalog-page-prices';
  return shellProcess(owners, () =>
    Effect.gen(function* boundaries() {
      yield* recoverSymmyCopies(owners.admission);
      yield* minutes(1);
      // A page whose scheduled prices are not known is not recorded as listed.
      expect(owners.ledger.unchecked()).toBe(0);
      unreadable = false;
      yield* minutes(2);
      expect(codesOf(owners.writes)).not.toContain(last.code);
      expect(owners.ledger.scheduled()).toEqual([{ catalogProductId: owners.productIdOf(119), retryAt: early }]);
    }),
  );
});

it.effect(
  'keeps accepted stock through two restarts, each long after it was accepted, until the shop took it',
  () => {
    const products = ownedProducts(3);
    const owners = ownersOf(products);
    let refuses = true;
    owners.hooks.refusesWrite = () => refuses;
    const [first] = products;
    assert.isOk(first);
    first.stock = '9';
    return Effect.gen(function* restartTwice() {
      owners.ledger.stock(['P-0000']);
      yield* shellProcess(owners, () =>
        copySymmyStockOnAccepted(owners.admission).pipe(
          Effect.andThen(advance(60_000).pipe(Effect.repeat({ times: 40 }))),
        ),
      );
      // The next process finds it 40 minutes later, and does not reach the shop either.
      yield* shellProcess(owners, () =>
        recoverSymmyCopies(owners.admission).pipe(Effect.andThen(advance(60_000).pipe(Effect.repeat({ times: 40 })))),
      );
      expect(owners.writes).toEqual([]);
      yield* advance(60_000).pipe(Effect.repeat({ times: 90 }));
      refuses = false;
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(60))));
      expect(owners.writes).toEqual([{ code: 'P-0000', price: 1000, sku: 'SKU-0000', stock: 9 }]);
      // Once taken it is not copied again.
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(600))));
      expect(owners.writes).toHaveLength(1);
    });
  },
  LONG_TEST_MS,
);

it.effect('leaves stock Inventory has not answered for, and keeps an item the shop does not sell as different', () => {
  const owners = ownersOf(ownedProducts(2));
  return shellProcess(owners, () =>
    Effect.gen(function* unansweredStock() {
      owners.ledger.stock(['P-0000'], false);
      owners.ledger.stock(['P-0001', 'UNKNOWN']);
      yield* copySymmyStockOnAccepted(owners.admission);
      yield* seconds(60);
      expect(codesOf(owners.writes)).toEqual(['P-0001']);
      // The unknown item waits for nothing, and is not settled either: it is reported until its product comes.
      expect(owners.ledger.waiting()).toHaveLength(2);
      expect(owners.ledger.waiting()).toContainEqual(['P-0000']);
      expect(owners.ledger.reasons()).toEqual(['NOT_IN_CATALOG']);
      expect(owners.ledger.stockHeld()).toBe(1);
    }),
  );
});

it.effect('brings held stock with the import of its product, without the stock being sent again', () => {
  const [other, late] = ownedProducts(2);
  assert.isOk(other);
  assert.isOk(late);
  const products = [other];
  const owners = ownersOf(products);
  return shellProcess(owners, ({ commit }) =>
    Effect.gen(function* lateProduct() {
      owners.ledger.stock(['P-0001-V1']);
      yield* copySymmyStockOnAccepted(owners.admission);
      yield* seconds(60);
      expect(owners.ledger.reasons()).toEqual(['NOT_IN_CATALOG']);
      expect(owners.ledger.stockHeld()).toBe(1);
      expect(owners.writes).toEqual([]);
      // The product import brings it to Catalog and records the product alone.
      products.push({ ...late, stock: '7' });
      owners.ledger.due('P-0001');
      yield* commit;
      yield* seconds(60);
      expect(owners.writes).toEqual([{ code: 'P-0001', price: 1000, sku: 'SKU-0001', stock: 7 }]);
      expect(owners.ledger.stockHeld()).toBe(0);
      expect(owners.ledger.waiting()).toEqual([]);
    }),
  );
});

it.effect(
  'copies nothing while the records of what is due cannot be read, and all of it afterwards',
  () => {
    const owners = ownersOf(ownedProducts(1));
    owners.hooks.refusesRead = (name) => name === 'symmy-copy-recovery';
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* copyWithoutRecords() {
        owners.ledger.stock(['P-0000-V1']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* seconds(30);
        expect(owners.writes).toEqual([]);
        expect(errors.some((line) => line.includes('could not be read 1 times in a row'))).toBe(true);
        owners.hooks.refusesRead = () => false;
        yield* seconds(30);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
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
        owners.ledger.stock(products.map(({ code }) => `${code}-V1`));
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* until(() => owners.writes.length >= 150);
        // An item named again after its run is copied again, behind everything that waited before it.
        const [first] = products;
        assert.isOk(first);
        first.stock = '9';
        owners.ledger.stock(['P-0000-V1']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* until(() => owners.writes.length === 2000);
        yield* seconds(6);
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
        owners.ledger.stock(['P-0001-V1']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* until(() => owners.called('catalog-page-prices') === 1);
        for (const product of products) {
          product.stock = '8';
        }
        owners.ledger.stock(['P-0001-V1', 'P-0002-V1']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* settle;
        // The run under way is not started over: a company that imports all the time gets each run to its end.
        expect(owners.catalogReads).toEqual([{ named: 6, products: 1 }]);
        yield* Deferred.succeed(released, true);
        yield* seconds(6);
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
        large.ledger.stock(products.map(({ code }) => code));
        yield* copySymmyStockOnAccepted(large.admission);
        yield* settle;
        small.ledger.stock(['P-0001']);
        yield* copySymmyStockOnAccepted(small.admission).pipe(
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
        owners.ledger.stock(codes);
        yield* copySymmyStockOnAccepted(refusing(owners));
        yield* until(() => errors.length > 0);
        expect(errors.at(-1)).toContain('could not be read 1 times in a row');
        // One try after 5, 10, 20, 40, 80 and 160 seconds, not one per queued product.
        yield* seconds(320);
        expect(errors.at(-1)).toContain('could not be read 7 times in a row');
        expect(owners.writes).toEqual([]);
        yield* copySymmyStockOnAccepted(owners.admission);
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
        owners.ledger.stock(['P-0000', 'P-0001']);
        yield* copySymmyStockOnAccepted(refusing(owners));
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
  'copies again the products Merchandise fails for themselves until it takes them, without holding back the others',
  () => {
    const owners = ownersOf(ownedProducts(3));
    let refuses = true;
    owners.hooks.refusesWrite = (code) => refuses && code !== 'P-0002';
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
      Effect.gen(function* retryRefusedPair() {
        owners.ledger.stock(['P-0000', 'P-0001']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* seconds(200);
        expect(errors.some((line) => line.includes('in a row'))).toBe(false);
        // The refused products are between two of their tries; another product of the company does not wait for them.
        owners.ledger.stock(['P-0002']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* seconds(6);
        expect(codesOf(owners.writes)).toEqual(['P-0002']);
        // Two hours later each was tried about once an hour, and neither was given up.
        yield* advance(60_000).pipe(Effect.repeat({ times: 120 }));
        expect(owners.called('import-source-catalog')).toBeLessThanOrEqual(1 + 2 * 11);
        expect(owners.ledger.stockFailed()).toBe(2);
        refuses = false;
        yield* advance(60_000).pipe(Effect.repeat({ times: 90 }));
        expect(codesOf(owners.writes).toSorted()).toEqual(['P-0000', 'P-0001', 'P-0002']);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect('keeps a price due while Merchandise answers without saying what it did with the product', () => {
  const owners = ownersOf(ownedProducts(1));
  let silent = true;
  owners.hooks.refusesWrite = () => silent;
  owners.hooks.refusal = () => Response.json({ entityIds: [], revision: 1 });
  return shellProcess(owners, () =>
    Effect.gen(function* silentAnswer() {
      owners.ledger.stock(['P-0000']);
      yield* copySymmyStockOnAccepted(owners.admission);
      yield* seconds(200);
      expect(owners.called('import-source-catalog')).toBeGreaterThan(1);
      silent = false;
      yield* seconds(700);
      expect(codesOf(owners.writes)).toEqual(['P-0000']);
    }),
  );
});

it.effect(
  'keeps every product queued while Merchandise takes none, and copies again without a stock answer',
  () => {
    const codes = codesOf(ownedProducts(200));
    const owners = ownersOf(ownedProducts(200));
    owners.hooks.refusesWrite = () => true;
    return shellProcess(owners, () =>
      Effect.gen(function* outliveOutage() {
        owners.ledger.stock(codes);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* seconds(1200);
        owners.hooks.refusesWrite = () => false;
        owners.hooks.refusesRead = (name) => name === 'catalog-variant-on-hand-page';
        yield* seconds(301);
        expect(new Set(codesOf(owners.writes)).size).toBe(200);
        expect(owners.writes.every(({ stock }) => stock === undefined)).toBe(true);
        // The price arrived, the stock did not: the product is due again, no price is.
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
        owners.hooks.refusesRead = () => false;
        yield* seconds(700);
        expect(codesOf(owners.writes.filter(({ stock }) => stock === 1)).toSorted()).toEqual(codes);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'sends a write kept for approval again as the very same request while the clock moves, and a changed price as a new one',
  () => {
    const products = ownedProducts(3);
    const owners = ownersOf(products);
    owners.hooks.parks = () => true;
    return shellProcess(owners, () =>
      Effect.gen(function* waitingWrites() {
        for (const { code } of products) {
          owners.ledger.due(code);
        }
        yield* recoverSymmyCopies(owners.admission);
        yield* seconds(200);
        // Several runs, each reading the prices at another time: one proposal a product, however often it is sent.
        expect(owners.keys.length).toBeGreaterThan(3);
        expect(owners.parked.size).toBe(3);
        expect(new Set(owners.keys).size).toBe(3);
        const [first] = products;
        assert.isOk(first);
        first.price = '11';
        yield* seconds(700);
        expect(owners.parked.size).toBe(4);
        // Prices that cannot be read send nothing, and what waits is still known after that.
        owners.hooks.refusesRead = (name) => name === 'catalog-page-prices';
        yield* minutes(61);
        owners.hooks.refusesRead = () => false;
        yield* minutes(61);
        expect(new Set(owners.keys).size).toBe(4);
        // Back to the first price: the first request must not answer for it.
        first.price = '10';
        yield* minutes(61);
        expect(owners.parked.size).toBe(5);
        expect(new Set(owners.keys).size).toBe(5);
        expect(owners.writes).toEqual([]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'makes no second proposal when the run ends between the proposal and its record',
  () => {
    const products = ownedProducts(1);
    const owners = ownersOf(products);
    owners.hooks.parks = () => true;
    owners.hooks.refusesRead = (name) => name === 'record-symmy-copies' && owners.parked.size > 0;
    owners.ledger.due('P-0000');
    return Effect.gen(function* endedRun() {
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(3))));
      expect(owners.parked.size).toBe(1);
      expect(owners.ledger.counts()).toEqual({ differing: 0, due: 1, failed: 0 });
      owners.hooks.refusesRead = () => false;
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(60))));
      expect(owners.keys.length).toBeGreaterThan(1);
      expect(owners.parked.size).toBe(1);
      expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 1 });
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'keeps one proposal of a product that is due by a code too long for a record id, across a restart',
  () => {
    const products = ownedProducts(2);
    const [long, shared] = products;
    assert.isOk(long);
    assert.isOk(shared);
    const code = 'x'.repeat(300);
    const digest = createHash('sha256').update(`product:sku:${code}`).digest('hex');
    long.recordId = `symmy-product:${digest}`;
    const owners = ownersOf(products);
    owners.hooks.parks = () => true;
    owners.ledger.stock([code]);
    // The other product is due by its code and by its id at once: both name one product, and it is proposed once.
    owners.ledger.due(shared.code);
    owners.ledger.priced(owners.productIdOf(1), true);
    return Effect.gen(function* parkedRestart() {
      for (const _ of ['first', 'after a restart']) {
        yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(20))));
      }
      expect(owners.keys.length).toBeGreaterThan(4);
      expect(owners.parked.size).toBe(2);
      expect(new Set(owners.keys).size).toBe(2);
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'settles nothing by an answer that comes after another Shell sent the product again',
  () => {
    const products = ownedProducts(1);
    const [only] = products;
    assert.isOk(only);
    const owners = ownersOf(products);
    const late = Latch.makeUnsafe();
    let writes = 0;
    owners.hooks.asked = (audience) => {
      writes += audience === 'merchandise' ? 1 : 0;
      return audience === 'merchandise' && writes === 1 ? late.await : Effect.void;
    };
    owners.ledger.due('P-0000');
    const secondShell = shellProcess(owners, () =>
      recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(8))),
    );
    return Effect.gen(function* twoShells() {
      yield* shellProcess(owners, () =>
        Effect.gen(function* firstShell() {
          yield* recoverSymmyCopies(owners.admission);
          yield* until(() => writes === 1);
          only.price = '11';
          owners.hooks.parks = () => true;
          yield* secondShell;
          expect(owners.parked.size).toBe(1);
          owners.hooks.parks = () => false;
          yield* late.open;
          yield* until(() => owners.writes.length === 1);
          yield* settle;
        }),
      );
      // The late answer was of the old price. The product stays due, and the newer write stays the one to repeat.
      expect(owners.writes[0]?.price).toBe(1000);
      const { differing, due, failed } = owners.ledger.counts();
      expect(differing).toBe(0);
      expect(due + failed).toBe(1);
      expect(new Set(owners.keys).size).toBe(2);
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'copies a product again after a passing failure, though a run that read it before took its due record away',
  () => {
    const products = ownedProducts(1);
    const [only] = products;
    assert.isOk(only);
    only.sku = 'x'.repeat(65);
    const owners = ownersOf(products);
    const late = Latch.makeUnsafe();
    let asked = 0;
    // The first Shell reads a SKU too long and is held before it says so; the second one reads it corrected and is to keep its
    // write when the first one's word arrives and takes the record both of them read.
    owners.hooks.asked = (audience) => {
      asked += audience === 'symmy-integration' ? 1 : 0;
      if (audience !== 'symmy-integration' || (asked !== 3 && asked !== 6)) {
        return Effect.void;
      }
      return asked === 3
        ? late.await
        : late.open.pipe(Effect.andThen(until(() => owners.ledger.counts().differing > 0)));
    };
    let fails = true;
    owners.hooks.refusesWrite = () => fails;
    owners.ledger.due('P-0000');
    const secondShell = shellProcess(owners, () =>
      recoverSymmyCopies(owners.admission).pipe(
        Effect.andThen(until(() => owners.ledger.counts().failed > 0)),
        Effect.asVoid,
      ),
    );
    return shellProcess(owners, () =>
      Effect.gen(function* takenRecord() {
        yield* recoverSymmyCopies(owners.admission);
        yield* until(() => asked === 3);
        only.sku = 'SKU-0000';
        yield* secondShell;
        expect(owners.keys).toHaveLength(1);
        expect(owners.writes).toEqual([]);
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 1 });
        fails = false;
        yield* minutes(2);
        expect(codesOf(owners.writes)).toEqual(['P-0000']);
        expect(new Set(owners.keys).size).toBe(1);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'sends a write again by itself when the run that kept it ended and nothing else asks for the product',
  () => {
    const owners = ownersOf(ownedProducts(1));
    owners.hooks.parks = () => true;
    owners.hooks.refusesRead = (name) => name === 'record-symmy-copies' && owners.parked.size > 0;
    owners.ledger.due('P-0000');
    return Effect.gen(function* endedAfterReservation() {
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(3))));
      expect(owners.parked.size).toBe(1);
      owners.ledger.forget();
      owners.parked.clear();
      owners.hooks.parks = () => false;
      owners.hooks.refusesRead = () => false;
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(6))));
      expect(codesOf(owners.writes)).toEqual(['P-0000']);
      expect(new Set(owners.keys).size).toBe(1);
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(61))));
      expect(owners.writes).toHaveLength(1);
    });
  },
  LONG_TEST_MS,
);

for (const newer of ['waits for approval', 'reached the shop'] as const) {
  it.effect(
    `sends nothing read before another Shell sent the product, whose write ${newer}`,
    () => {
      const products = ownedProducts(1);
      const [only] = products;
      assert.isOk(only);
      const owners = ownersOf(products);
      const late = Latch.makeUnsafe();
      let asked = 0;
      // The first Shell asks the integration what is due and for the sales terms, and is held before it keeps its write.
      owners.hooks.asked = (audience) => {
        asked += audience === 'symmy-integration' ? 1 : 0;
        return audience === 'symmy-integration' && asked === 3 ? late.await : Effect.void;
      };
      owners.ledger.due('P-0000');
      const secondShell = shellProcess(owners, () =>
        recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(3))),
      );
      return shellProcess(owners, () =>
        Effect.gen(function* heldReservation() {
          yield* recoverSymmyCopies(owners.admission);
          yield* until(() => asked === 3);
          only.price = '11';
          owners.hooks.parks = () => newer === 'waits for approval';
          yield* secondShell;
          expect(owners.keys).toHaveLength(1);
          yield* late.open;
          yield* settle;
          expect(owners.keys).toHaveLength(1);
          // The owners are read again: a write that waits is repeated as it is, and the old price never goes out.
          yield* seconds(60);
          expect(new Set(owners.keys).size).toBe(1);
          expect(owners.writes.map(({ price }) => price)).toEqual(newer === 'reached the shop' ? [1100] : []);
        }),
      );
    },
    LONG_TEST_MS,
  );
}

for (const newer of ['copied the product', 'failed to copy it'] as const) {
  it.effect(
    `leaves what another Shell recorded when it ${newer} before a write was kept for approval`,
    () => {
      const products = ownedProducts(1);
      const [only] = products;
      assert.isOk(only);
      const owners = ownersOf(products);
      const late = Latch.makeUnsafe();
      let writes = 0;
      owners.hooks.asked = (audience) => {
        writes += audience === 'merchandise' ? 1 : 0;
        return audience === 'merchandise' && writes === 1 ? late.await : Effect.void;
      };
      owners.ledger.due('P-0000');
      const secondShell = shellProcess(owners, () =>
        recoverSymmyCopies(owners.admission).pipe(Effect.andThen(seconds(3))),
      );
      return shellProcess(owners, () =>
        Effect.gen(function* lateProposal() {
          yield* recoverSymmyCopies(owners.admission);
          yield* until(() => writes === 1);
          only.price = '11';
          owners.hooks.refusesWrite = () => newer === 'failed to copy it';
          yield* secondShell;
          const left = owners.ledger.records();
          expect(left).toHaveLength(newer === 'failed to copy it' ? 1 : 0);
          owners.hooks.refusesWrite = () => false;
          owners.hooks.parks = () => true;
          yield* late.open;
          yield* until(() => owners.parked.size === 1);
          yield* settle;
          expect(owners.parked.size).toBe(1);
          expect(owners.ledger.records()).toEqual(left);
        }),
      );
    },
    LONG_TEST_MS,
  );
}

it.effect(
  'holds the stock of a product the shop does not create across restarts without a retry, until its first price brings it',
  () => {
    const products = ownedProducts(3);
    const [unpriced, unnamed, held] = products;
    assert.isOk(unpriced);
    assert.isOk(unnamed);
    assert.isOk(held);
    unpriced.price = 'NEVER';
    unnamed.withoutSku = true;
    const owners = ownersOf(products);
    let isNative = true;
    owners.hooks.storesStock = (code) => code !== unpriced.code || unpriced.price !== 'NEVER';
    owners.hooks.replies = (answer) =>
      isNative && owners.writes.at(-1)?.code === held.code
        ? { ...answer, sourceUpsert: { outcome: 'REFUSED', productId: 'native', reason: 'SKU_HELD_BY_NATIVE_PRODUCT' } }
        : answer;
    owners.ledger.stock(codesOf(products));
    return Effect.gen(function* stockBeforePrice() {
      for (const _ of ['first', 'after a restart']) {
        yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(90))));
        expect(owners.ledger.stockFailed()).toBe(0);
        expect(owners.ledger.stockHeld()).toBe(3);
        // Each was sent at most once: nothing is asked again while its source is the same.
        expect(codesOf(owners.writes).toSorted()).toEqual([unpriced.code, held.code]);
      }
      expect(new Set(owners.ledger.reasons())).toEqual(
        new Set(['MISSING_VARIANT_SKU', 'NO_PRICE', 'SKU_HELD_BY_NATIVE_PRODUCT']),
      );
      // A count that comes meanwhile is tried once, as it is a change of the source.
      unpriced.stock = '7';
      owners.ledger.stock([unpriced.code]);
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(90))));
      expect(owners.writes).toHaveLength(3);
      // The price, the SKU and the freed SKU each bring the product with the stock Inventory has now.
      unpriced.price = '10';
      unnamed.withoutSku = false;
      isNative = false;
      for (const index of products.keys()) {
        owners.ledger.priced(owners.productIdOf(index));
      }
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(2))));
      expect(owners.writes.slice(3).map(({ code, stock }) => ({ code, stock }))).toEqual([
        { code: unpriced.code, stock: 7 },
        { code: unnamed.code, stock: 1 },
        { code: held.code, stock: 1 },
      ]);
      expect(owners.ledger.waiting()).toEqual([]);
    });
  },
  LONG_TEST_MS,
);

for (const { kept, name, products: most, writeMs, writes } of [
  { kept: 44, name: 'new writes', products: 44, writeMs: 60, writes: 20 },
  { kept: 44, name: 'writes an earlier run left', products: 20, writeMs: 60, writes: 20 },
  { kept: 12, name: 'writes that are nearly slow', products: 11, writeMs: 1900, writes: 11 },
]) {
  it.effect(`makes no more writes in one run of checks than before, and keeps no others: ${name}`, () => {
    const owners = ownersOf(ownedProducts(100));
    owners.hooks.asked = (audience) => (audience === 'merchandise' ? Effect.sleep(writeMs) : Effect.void);
    for (let index = 0; index < 100; index += 1) {
      owners.ledger.priced(owners.productIdOf(index), true);
    }
    if (name === 'writes an earlier run left') {
      owners.ledger.keptBefore();
    }
    return shellProcess(owners, () =>
      Effect.gen(function* oneRun() {
        yield* recoverSymmyCopies(owners.admission);
        // The run is over, and the rest after it is not.
        yield* seconds(writeMs === 60 ? 4 : 24);
        expect(owners.sentTogether).toHaveLength(writes);
        expect(owners.writes).toHaveLength(most);
        expect(owners.ledger.everKept()).toBe(kept);
        expect(owners.ledger.unchecked()).toBe(100 - most);
        yield* minutes(15);
        expect(new Set(codesOf(owners.writes)).size).toBe(100);
        expect(owners.ledger.unchecked()).toBe(0);
      }),
    );
  });
}

const NOTHING_LEFT = { differing: 0, due: 0, failed: 0 };
/** The products of these positions, each in a write of its own. */
const aloneFrom = (from: number, to: number) => codesOf(ownedProducts(to).slice(from)).map((code) => [code]);
for (const { alone, figures, name, next, refusedAt, refusesAlone, writeMs } of [
  {
    alone: [],
    figures: /attempts=20 fallback=0 writeSum=\d+ writeMax=\d+ stop=count /u,
    name: 'none after the 20th',
    next: aloneFrom(40, 44),
    refusedAt: 20,
    refusesAlone: null,
    writeMs: () => 60,
  },
  {
    alone: aloneFrom(12, 13),
    figures: /attempts=14 fallback=1 writeSum=21000 writeMax=2000 stop=time /u,
    name: 'none once one of them crosses 20 s',
    next: aloneFrom(13, 16),
    refusedAt: 13,
    refusesAlone: null,
    // 18 s of single writes and a second of the group: the first product sent alone ends at 21 s.
    writeMs: (write: number) => (write <= 6 || write === 14 ? 2000 : 1000),
  },
  {
    alone: aloneFrom(12, 14),
    figures: /attempts=15 fallback=2 writeSum=\d+ writeMax=\d+ stop=busy /u,
    name: 'none after one the shop refuses alone too',
    // The refused one fails for itself and is tried again, and its neighbours are only sent.
    next: aloneFrom(13, 16),
    refusedAt: 13,
    refusesAlone: 'P-0013',
    writeMs: () => 60,
  },
  {
    // The four of the group, and three more while the shop has to show again that it takes them.
    alone: aloneFrom(12, 19),
    figures: /attempts=20 fallback=4 writeSum=\d+ writeMax=\d+ stop=count /u,
    name: 'all of them while it may still write',
    next: aloneFrom(19, 20),
    refusedAt: 13,
    refusesAlone: null,
    writeMs: () => 60,
  },
]) {
  it.effect(
    `sends the products of a group refused in a run of checks alone within what the run may write: ${name}`,
    () => {
      const owners = ownersOf(ownedProducts(100));
      let asked = 0;
      let isFirstRun = true;
      owners.hooks.asked = (audience) => {
        asked += audience === 'merchandise' ? 1 : 0;
        return audience === 'merchandise' ? Effect.sleep(writeMs(asked)) : Effect.void;
      };
      owners.hooks.refusesWrite = (code) =>
        owners.sentTogether.length === refusedAt || (isFirstRun && code === refusesAlone);
      owners.hooks.refusal = () => conflict('merchandise_lifecycle_conflict');
      for (let index = 0; index < 100; index += 1) {
        owners.ledger.priced(owners.productIdOf(index), true);
      }
      return shellProcess(owners, ({ logs }) =>
        Effect.gen(function* refusedCheck() {
          yield* recoverSymmyCopies(owners.admission);
          // The run is over, and the rest after it is not.
          yield* seconds(writeMs(1) === 60 ? 4 : 24);
          expect(owners.sentTogether[refusedAt - 1]).toHaveLength(4);
          expect(owners.sentTogether.slice(refusedAt)).toEqual(alone);
          expect(logs.filter((line) => line.includes('attempts='))).toEqual([expect.stringMatching(figures)]);
          const first = owners.sentTogether.length;
          // Nothing the run did not write is settled: only what it wrote or was refused alone left the checks.
          expect(owners.ledger.unchecked()).toBe(100 - owners.writes.length - (refusesAlone === null ? 0 : 1));
          isFirstRun = false;
          yield* minutes(15);
          expect(owners.sentTogether.slice(first, first + next.length)).toEqual(next);
          expect(new Set(codesOf(owners.writes)).size).toBe(100);
          expect(owners.ledger.unchecked()).toBe(0);
          expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
        }),
      );
    },
    LONG_TEST_MS,
  );
}

it.effect(
  'finds stock no record asks for within hours in a catalogue of 21,500 products, with a third of the time for it at most',
  () => {
    const products = ownedProducts(2150);
    const owners = ownersOf(products);
    let working = 0;
    let writes = 0;
    owners.hooks.asked = (audience) => {
      // As long as the calls of the stage take, where one write in seventeen is slow while an import runs.
      writes += audience === 'merchandise' ? 1 : 0;
      const write = writes % 17 === 0 ? 4500 : 600;
      const millis = audience === 'merchandise' ? write : 300;
      working += millis;
      return Effect.sleep(millis);
    };
    owners.ledger.everyProductAt(0);
    return shellProcess(owners, () =>
      Effect.gen(function* wholeCatalogue() {
        yield* recoverSymmyCopies(owners.admission);
        // A tenth of the catalogue in a tenth of eight hours.
        yield* minutes(48);
        expect(new Set(codesOf(owners.writes)).size).toBe(2150);
        expect(owners.ledger.unchecked()).toBe(0);
        expect(owners.ledger.waiting()).toEqual([]);
        expect(working).toBeLessThan((48 * 60_000) / 2);
        // 44 products are 12 writes of one and 8 of four.
        expect(owners.sentTogether.length).toBeLessThanOrEqual(49 * 20);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect('sends no write it could not keep before', () => {
  const owners = ownersOf(ownedProducts(1));
  let keeps = false;
  owners.hooks.refusesRead = (name) => name === 'record-symmy-copies' && !keeps;
  owners.ledger.due('P-0000');
  return shellProcess(owners, () =>
    Effect.gen(function* unkeptWrite() {
      yield* recoverSymmyCopies(owners.admission);
      yield* seconds(20);
      expect(owners.keys).toEqual([]);
      keeps = true;
      yield* seconds(60);
      expect(codesOf(owners.writes)).toEqual(['P-0000']);
      expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
    }),
  );
});

it.effect(
  'does not take a product for copied while the shop knows newer figures, and reads the owners again',
  () => {
    const owners = ownersOf(ownedProducts(2));
    let newer = true;
    owners.hooks.leavesOut = (code) =>
      newer && code === 'P-0000' ? [{ catalogVariantId: uuidOf(4, 0), figure: 'PRICE', reason: 'OLDER' }] : [];
    return shellProcess(owners, () =>
      Effect.gen(function* outdatedWrite() {
        owners.ledger.due('P-0000');
        owners.ledger.due('P-0001');
        yield* recoverSymmyCopies(owners.admission);
        yield* seconds(6);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 1 });
        newer = false;
        yield* seconds(60);
        // The answered request is not sent again: the same one would only be answered the same.
        expect(new Set(owners.keys).size).toBe(owners.keys.length);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect('reports each reason a product differs for, also a price no shop row stores', () => {
  const products = ownedProducts(2);
  const [two, retired] = products;
  assert.isOk(two);
  assert.isOk(retired);
  two.secondVariantChangesAt = DateTime.formatIso(DateTime.makeUnsafe('2099-01-01T00:00:00.000Z'));
  two.price = '1.234';
  const owners = ownersOf(products);
  owners.hooks.leavesOut = (code) =>
    code === 'P-0000' ? [{ catalogVariantId: uuidOf(4, 0), figure: 'PRICE', reason: 'NOT_STORED' }] : [];
  return shellProcess(owners, () =>
    Effect.gen(function* differingWrite() {
      owners.ledger.due('P-0000');
      yield* recoverSymmyCopies(owners.admission);
      yield* seconds(6);
      expect(owners.ledger.reasons()).toEqual(['NOT_STORED', 'PRICE_PRECISION']);
    }),
  );
});

it.effect(
  'keeps stock due while Inventory names no stock of the item, though the shop took the rest of the product',
  () => {
    const products = ownedProducts(1);
    const owners = ownersOf(products);
    let answers = false;
    owners.hooks.stocks = () => answers;
    return shellProcess(owners, () =>
      Effect.gen(function* unknownStock() {
        owners.ledger.stock(['P-0000']);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* seconds(200);
        expect(owners.writes.length).toBeGreaterThan(1);
        expect(owners.writes.every(({ stock }) => stock === undefined)).toBe(true);
        expect(owners.ledger.waiting()).toEqual([['P-0000']]);
        answers = true;
        yield* seconds(700);
        expect(owners.writes.at(-1)?.stock).toBe(1);
        expect(owners.ledger.waiting()).toEqual([]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect('lists every product once more when that was asked for while the list was being made', () => {
  const owners = ownersOf(ownedProducts(150));
  owners.ledger.everyProductAt(0);
  return shellProcess(owners, () =>
    Effect.gen(function* askedMeanwhile() {
      yield* recoverSymmyCopies(owners.admission);
      yield* until(() => owners.ledger.unchecked() === 100);
      owners.ledger.everyProductAt(0);
      yield* minutes(10);
      expect(owners.ledger.lists()).toBe(2);
    }),
  );
});

it.effect(
  'checks and copies a product whose source value is kept by its digest',
  () => {
    const products = ownedProducts(2);
    const [, long] = products;
    assert.isOk(long);
    long.recordId = `symmy-product:${'e'.repeat(64)}`;
    const owners = ownersOf(products);
    owners.ledger.due(long.recordId);
    return shellProcess(owners, () =>
      Effect.gen(function* digestNamed() {
        yield* recoverSymmyCopies(owners.admission);
        yield* seconds(20);
        expect(owners.writes.map(({ sku }) => sku)).toEqual(['SKU-0001']);
        owners.hooks.refusesWrite = () => true;
        owners.ledger.everyProductAt(0);
        yield* minutes(10);
        // Listed, checked and failed: each of them is known by its Catalog id.
        expect(owners.ledger.names().map(({ catalogProductId }) => catalogProductId)).toEqual(
          expect.arrayContaining([owners.productIdOf(0), owners.productIdOf(1)]),
        );
        expect(owners.ledger.names()).toHaveLength(2);
        owners.hooks.refusesWrite = () => false;
        yield* minutes(61);
        expect(owners.writes.map(({ sku }) => sku).toSorted()).toEqual(['SKU-0000', 'SKU-0001', 'SKU-0001']);
        expect(owners.ledger.names()).toEqual([]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect('keeps two integrations of one company apart: each reads, copies and settles only its own', () => {
  const first = ownersOf(ownedProducts(1), 21);
  const second = ownersOf(ownedProducts(2), 22, route.legalEntityId, '77777777-7777-4777-8777-000000000002');
  first.ledger.due('P-0000');
  second.ledger.due('P-0001');
  return shellProcess(first, () =>
    Effect.gen(function* twoIntegrations() {
      yield* recoverSymmyCopies(first.admission);
      yield* recoverSymmyCopies(second.admission).pipe(Effect.provideService(FetchHttpClient.Fetch, second.fakeFetch));
      yield* seconds(40);
      expect(codesOf(first.writes)).toEqual(['P-0000']);
      expect(codesOf(second.writes)).toEqual(['P-0001']);
      // The credentials of one never stand in for the other's.
      first.ledger.due('P-0000');
      yield* seconds(40);
      expect(codesOf(first.writes)).toEqual(['P-0000', 'P-0000']);
      expect(codesOf(second.writes)).toEqual(['P-0001']);
      expect(second.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
    }),
  );
});

it.effect(
  'finds stock whose item code is too long for a record id, and keeps it due until the shop took it',
  () => {
    const products = ownedProducts(1);
    const [only] = products;
    assert.isOk(only);
    const code = 'x'.repeat(300);
    const digest = createHash('sha256').update(`product:sku:${code}`).digest('hex');
    only.recordId = `symmy-product:${digest}`;
    const owners = ownersOf(products);
    let refuses = true;
    owners.hooks.refusesWrite = () => refuses;
    return shellProcess(owners, () =>
      Effect.gen(function* longCode() {
        owners.ledger.stock([code]);
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* seconds(20);
        expect(owners.called('import-source-catalog')).toBeGreaterThan(0);
        expect(owners.ledger.stockFailed()).toBe(1);
        refuses = false;
        yield* minutes(61);
        expect(owners.writes.map(({ sku }) => sku)).toEqual(['SKU-0000']);
        expect(owners.ledger.waiting()).toEqual([]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'asks a shop that answers nobody with a few writes a try, and brings it everything once it answers again',
  () => {
    const products = ownedProducts(100);
    const owners = ownersOf(products);
    owners.hooks.refusesWrite = () => true;
    return shellProcess(owners, () =>
      Effect.gen(function* outage() {
        for (const { code } of products) {
          owners.ledger.due(code);
        }
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* minutes(20);
        const tries = owners.called('external-price-source-scopes');
        expect(tries).toBeGreaterThan(5);
        // Before: a hundred writes a try. Three more were under way when the fourth of the first try ended.
        expect(owners.called('import-source-catalog')).toBeLessThanOrEqual(4 * tries + 3);
        // After the first try only what the next writes need is read.
        expect(owners.catalogReads.slice(1).every((read) => read.products <= 4)).toBe(true);
        // Nothing was said of any product: all of them stay due as they were.
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 100, failed: 0 });
        owners.hooks.refusesWrite = () => false;
        yield* seconds(310);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products));
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'ends a run when the shop stops answering in it: what it took is settled, the rest waits without a failure',
  () => {
    const products = ownedProducts(100);
    const owners = ownersOf(products);
    let down = false;
    owners.hooks.refusesWrite = () => {
      down ||= owners.writes.length === 10;
      return down;
    };
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* lostShop() {
        for (const { code } of products) {
          owners.ledger.due(code);
        }
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* until(() => errors.some((line) => line.includes('in a row')));
        expect(owners.writes).toHaveLength(10);
        const failed = owners.called('import-source-catalog') - 10;
        // The writes under way beside the fourth one end too.
        expect(failed).toBeGreaterThanOrEqual(4);
        expect(failed).toBeLessThan(8);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 90 - failed, failed });
        owners.hooks.refusesWrite = () => false;
        yield* minutes(1);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products));
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'is not held up by the oldest products when the shop never answers for them',
  () => {
    const products = ownedProducts(100);
    const owners = ownersOf(products);
    const silent = new Set(codesOf(products.slice(0, 6)));
    owners.hooks.refusesWrite = (code) => silent.has(code);
    return shellProcess(owners, () =>
      Effect.gen(function* silentProducts() {
        for (const { code } of products) {
          owners.ledger.due(code);
        }
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* minutes(1);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products.slice(6)));
        owners.hooks.refusesWrite = () => false;
        yield* minutes(10);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products));
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'writes a product once when its import, its stock and Pricing each made it due',
  () => {
    const products = ownedProducts(60);
    const owners = ownersOf(products);
    return shellProcess(owners, () =>
      Effect.gen(function* dueThreeTimes() {
        for (const [index, { code }] of products.slice(0, 30).entries()) {
          owners.ledger.due(code, `${code}-V1`);
          owners.ledger.stock([`${code}-V1`]);
          owners.ledger.priced(owners.productIdOf(index));
        }
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(30);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products.slice(0, 30)));
        expect(owners.ledger.records()).toEqual([]);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'takes a whole copy of a changed product for its check, and none the shop left something out of',
  () => {
    const products = ownedProducts(2);
    const owners = ownersOf(products);
    owners.hooks.leavesOut = (code) =>
      code === 'P-0001' ? [{ catalogVariantId: uuidOf(4, 1), figure: 'PRICE', reason: 'NOT_STORED' }] : [];
    return shellProcess(owners, () =>
      Effect.gen(function* changedAndChecked() {
        for (const [index, { code }] of products.entries()) {
          owners.ledger.due(code);
          owners.ledger.priced(owners.productIdOf(index), true);
        }
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* minutes(3);
        expect(codesOf(owners.writes).toSorted()).toEqual(['P-0000', 'P-0001', 'P-0001']);
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 0 });
        expect(owners.ledger.unchecked()).toBe(0);
      }),
    );
  },
  LONG_TEST_MS,
);

const makeDue = (owners: ReturnType<typeof ownersOf>, products: readonly OwnedProduct[]) => {
  for (const { code } of products) {
    owners.ledger.due(code);
  }
};
/** Twelve products answered one by one, and the three under way beside the twelfth: the next ones go together. */
const ALONE = 15;

type OwnerChange = Effect.Success<ReturnType<typeof evolveMerchandiseState>>;
/** The shop as its owner keeps it: every product a write brings goes through the owner's own rules, in its order. */
const nativeShop = () => {
  const taken = new Map<string, NonNullable<OwnerChange['takenSourcePrices']>[number]>();
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  let steps = 0;
  const waiting: WrittenProduct[] = [];
  const apply = Effect.fn('test.nativeShop.apply')(function* apply(command: typeof MerchandiseCommandSchema.Type) {
    steps += 1;
    const change = yield* evolveMerchandiseState(state, command, {
      actor: { principalId: '20000000-0000-4000-8000-000000000002', tenantId },
      now: DateTime.add(DateTime.makeUnsafe(at), { minutes: steps }),
      resourceId: `step-${String(steps)}`,
      takenSourcePrices: taken,
      tax: TEST_TAX,
    }).pipe(Effect.orDie);
    const changed = change.state !== state;
    ({ state } = change);
    const records = change.takenSourcePrices ?? [];
    for (const record of records) {
      taken.set(record.catalogVariantId, record);
    }
    return { changed, recorded: records.length };
  });
  return {
    apply,
    save: (command: WrittenProduct) => {
      waiting.push(command);
    },
    /** Applies the products the writes brought since, and says what each changed and recorded. */
    settled: Effect.suspend(() =>
      Effect.forEach(
        waiting.splice(0),
        (command) => apply(command).pipe(Effect.map((effect) => ({ ...effect, code: command.erpCode }))),
        { concurrency: 1 },
      ),
    ),
    state: () => state,
  };
};

it.effect(
  'links every product the shop sells on its own under a SKU of the catalogue with the first check of every product',
  () => {
    const products = ownedProducts(1500);
    // The last ones of a catalogue: the first check comes to them too, in minutes here.
    const unlinked = products.slice(-95);
    const skus = new Set(unlinked.map(({ sku }) => sku));
    const owners = ownersOf(products);
    const shop = nativeShop();
    owners.hooks.saved = (command) => {
      if (command.variants.some(({ sku }) => skus.has(sku))) {
        shop.save(command);
      }
    };
    owners.ledger.everyProductAt(0);
    return Effect.gen(function* linkAll() {
      for (const sku of skus) {
        yield* shop.apply(
          yield* Schema.decodeEffect(MerchandiseCommandSchema)({
            _tag: 'CreateProduct',
            active: true,
            category: 'Ocel',
            lowStockThreshold: 0,
            name: sku,
            priceMinor: 500,
            sku,
            taxClassificationCode: 'cz.vat.standard',
            unit: 'ks',
          }).pipe(Effect.orDie),
        );
      }
      yield* shellProcess(owners, () => recoverSymmyCopies(owners.admission).pipe(Effect.andThen(minutes(4))));
      yield* shop.settled;
      const stored = shop.state().products;
      expect(stored).toHaveLength(95);
      expect(
        stored.filter(({ catalogProductId, importedVia }) => catalogProductId === undefined || importedVia !== 'symmy'),
      ).toEqual([]);
      expect(new Set(stored.map(({ symmyStock = [] }) => symmyStock[0]?.onHand))).toEqual(new Set([1]));
    });
  },
  LONG_TEST_MS,
);

it.effect(
  'brings 100 changed products to the shop in 37 writes instead of 100, each with its own price, SKU and stock',
  () => {
    const products = ownedProducts(100);
    for (const [index, product] of products.entries()) {
      Object.assign(product, { price: String(index + 1), stock: String(index) });
    }
    const owners = ownersOf(products);
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* writeTogether() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(10);
        expect(errors).toEqual([]);
        expect(owners.writes).toEqual(
          products.map(({ code, sku }, index) => ({ code, price: (index + 1) * 100, sku, stock: index })),
        );
        expect(owners.sentTogether.map(({ length }) => length)).toEqual([
          ...Array.from({ length: ALONE }, () => 1),
          ...Array.from({ length: 21 }, () => 4),
          1,
        ]);
        expect(new Set(owners.keys).size).toBe(37);
        expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
        // A price that comes back is a new write, never the answer of the earlier one.
        const last = products.at(-1);
        assert.isOk(last);
        for (const price of ['7', '100']) {
          last.price = price;
          makeDue(owners, products);
          yield* seconds(40);
        }
        expect(owners.writes.filter(({ code }) => code === last.code).map(({ price }) => price)).toEqual([
          10_000, 700, 10_000,
        ]);
        expect(new Set(owners.keys).size).toBe(3 * 37);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'sends a shop that falls silent between groups no more products than one by one, and none after them',
  () => {
    const products = ownedProducts(100);
    const owners = ownersOf(products);
    let down = false;
    let underWay = 0;
    let most = 0;
    owners.hooks.refusesWrite = () => {
      down ||= owners.writes.length >= 23;
      return down;
    };
    owners.hooks.asked = (audience) =>
      audience === 'merchandise'
        ? Effect.acquireUseRelease(
            Effect.sync(() => {
              underWay += 1;
              most = Math.max(most, underWay);
            }),
            () => Effect.sleep(10),
            () =>
              Effect.sync(() => {
                underWay -= 1;
              }),
          )
        : Effect.void;
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* silentBetweenGroups() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* advance(10).pipe(
          Effect.repeat({ times: 200, until: () => errors.some((line) => line.includes('in a row')) }),
        );
        expect(owners.writes).toHaveLength(23);
        // One write of four products: as many as four single ones, the least that shows the shop answers nobody.
        expect(owners.sentTogether.slice(17)).toEqual([codesOf(products.slice(23, 27))]);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 73, failed: 4 });
        expect(most).toBeLessThanOrEqual(4);
        owners.hooks.refusesWrite = () => false;
        yield* minutes(1);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products));
        expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect('puts at most 100 variants in a write, and a product of more than that alone', () =>
  Effect.gen(function* boundedGroups() {
    const products = ownedProducts(ALONE + 12);
    for (const [index, variantCount] of [25, 25, 25, 25, 50, 50, 1, 99, 2, 101, 60, 40].entries()) {
      Object.assign(products[ALONE + index] ?? {}, { variantCount });
    }
    const owners = ownersOf(products);
    const held: number[] = [];
    owners.hooks.saved = ({ variants }) => {
      held.push(variants.length);
    };
    // The double decodes every write by the shop's own contract, which refuses a group of 101 variants.
    expect(yield* owners.copy(codesOf(products))).toMatchObject({ outcomes: { UPDATED: ALONE + 12 } });
    const variantsOf = new Map(owners.writes.map(({ code }, index) => [code, held[index] ?? 0]));
    expect(owners.sentTogether.slice(ALONE).map((codes) => codes.map((code) => variantsOf.get(code)))).toEqual([
      [25, 25, 25, 25],
      [50, 50],
      [1, 99],
      [2],
      [101],
      [60, 40],
    ]);
    expect(codesOf(owners.writes)).toEqual(codesOf(products));
  }),
);

it.effect(
  'asks for no proposal when the shop writes come to need an approval in the middle of a run, and copies every product after it',
  () => {
    const products = ownedProducts(60);
    const owners = ownersOf(products);
    let approval = false;
    owners.hooks.needsApproval = () => {
      approval ||= owners.writes.length === 23;
      return approval;
    };
    return shellProcess(owners, () =>
      Effect.gen(function* approvalMidRun() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* minutes(20);
        expect(owners.writes).toHaveLength(23);
        // The one group that met the change was refused whole; since then every product is sent alone.
        const after = owners.sentTogether.slice(17);
        expect(after[0]).toHaveLength(4);
        expect(after.slice(1).every(({ length }) => length === 1)).toBe(true);
        // Core keeps a proposal only for a write that asks for one: none did, so there is none to approve twice.
        expect(new Set(owners.intents)).toEqual(new Set([null]));
        expect(owners.parked.size).toBe(0);
        owners.hooks.needsApproval = () => false;
        yield* minutes(61);
        // A write kept but never answered is also checked by itself after a while, so some are sent twice, as before.
        expect([...new Set(codesOf(owners.writes))].toSorted()).toEqual(codesOf(products));
        expect(owners.parked.size).toBe(0);
        expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'keeps one proposal a product however many products are due, and never one of several',
  () => {
    const products = ownedProducts(30);
    const owners = ownersOf(products);
    owners.hooks.parks = () => true;
    return shellProcess(owners, () =>
      Effect.gen(function* manyProposals() {
        makeDue(owners, products);
        yield* recoverSymmyCopies(owners.admission);
        yield* minutes(20);
        expect(owners.sentTogether.length).toBeGreaterThan(30);
        expect(owners.sentTogether.every(({ length }) => length === 1)).toBe(true);
        expect(owners.parked.size).toBe(30);
        expect(new Set(owners.keys).size).toBe(30);
      }),
    );
  },
  LONG_TEST_MS,
);

for (const reply of ['lost', 'cut short', 'out of order'] as const) {
  it.effect(
    `changes nothing twice when the reply of a saved group is ${reply}: each product is asked for once more, alone`,
    () => {
      const products = ownedProducts(ALONE + 4);
      for (const product of products) {
        product.stock = '7';
      }
      const owners = ownersOf(products);
      const shop = nativeShop();
      owners.hooks.saved = shop.save;
      owners.hooks.replies = (answer) => {
        const { sourceUpserts } = answer;
        if (sourceUpserts === undefined) {
          return answer;
        }
        return Match.value(reply).pipe(
          Match.when('lost', () => null),
          Match.when('cut short', () => ({ ...answer, sourceUpserts: sourceUpserts.slice(0, 2) })),
          Match.when('out of order', () => ({ ...answer, sourceUpserts: sourceUpserts.toReversed() })),
          Match.exhaustive,
        );
      };
      const group = codesOf(products.slice(ALONE));
      return shellProcess(owners, () =>
        Effect.gen(function* savedWithoutReply() {
          makeDue(owners, products);
          yield* copySymmyProductsOnCommit(owners.admission);
          yield* seconds(2);
          expect(owners.sentTogether.at(-1)).toEqual(group);
          expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 4 });
          yield* shop.settled;
          // A sale takes two pieces of one of them before the product is asked for again.
          const [bought] = shop.state().products.slice(ALONE);
          assert.isOk(bought);
          yield* shop.apply(
            yield* Schema.decodeEffect(MerchandiseCommandSchema)({
              _tag: 'RecordStockMovement',
              delta: -2,
              productId: bought.id,
              reason: 'ISSUE',
            }).pipe(Effect.orDie),
          );
          const before = shop.state();
          yield* minutes(1);
          expect(
            owners.sentTogether.slice(ALONE + 1).toSorted((left, right) => String(left).localeCompare(String(right))),
          ).toEqual(group.map((code) => [code]));
          // The very same state object: no price, stock movement or record was written a second time.
          const again = yield* shop.settled;
          expect(shop.state()).toBe(before);
          expect(again.toSorted((left, right) => left.code.localeCompare(right.code))).toEqual(
            group.map((code) => ({ changed: false, code, recorded: 0 })),
          );
          expect(new Set(owners.keys).size).toBe(owners.keys.length);
          expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
          yield* minutes(10);
          expect(owners.sentTogether).toHaveLength(ALONE + 1 + 4);
        }),
      );
    },
    LONG_TEST_MS,
  );
}

/** Four net prices of a product in haléře, no two products alike. */
const pricesOf = (index: number) => [10_000, 9000, 8000, 7000].map((price) => price + index);

it.effect('stores the base price and the three quantity prices of every product of a group, each its own', () =>
  Effect.gen(function* fourPricesEach() {
    const products = ownedProducts(ALONE + 8);
    for (const [index, product] of products.entries()) {
      const [base = 0, ...tiers] = pricesOf(index);
      product.price = (base / 100).toFixed(2);
      product.terms = {
        priceTiers: tiers.map((priceNetMinor, tier) => ({
          minimumQuantity: String([10, 100, 500][tier]),
          priceNetMinor,
        })),
      };
    }
    const owners = ownersOf(products);
    const shop = nativeShop();
    owners.hooks.saved = shop.save;
    yield* owners.copy(codesOf(products));
    expect(owners.sentTogether.slice(ALONE).map(({ length }) => length)).toEqual([4, 4]);
    yield* shop.settled;
    const stored = shop.state().products.map(({ currentPriceMinor, priceTiers = [], sku }) => ({
      prices: [currentPriceMinor, ...priceTiers.map(({ priceExcludingVatMinor }) => priceExcludingVatMinor)],
      quantities: priceTiers.map(({ minimumQuantity }) => minimumQuantity),
      sku,
    }));
    expect(stored).toEqual(
      products.map(({ sku }, index) => ({ prices: pricesOf(index), quantities: [10, 100, 500], sku })),
    );
  }),
);

it.effect('judges a price that changed, ended, never was or is imprecise for each product of a group by itself', () =>
  Effect.gen(function* fourKindsOfPrice() {
    const products = ownedProducts(ALONE + 4);
    const owners = ownersOf(products);
    const shop = nativeShop();
    owners.hooks.saved = shop.save;
    yield* owners.ledger.tick;
    yield* owners.copy(codesOf(products));
    for (const [index, price] of ['12.34', 'ENDED', 'NEVER', '0.364'].entries()) {
      Object.assign(products[ALONE + index] ?? {}, { price });
    }
    yield* TestClock.adjust(1000);
    yield* owners.copy(codesOf(products));
    expect(owners.sentTogether.at(-1)).toEqual(codesOf(products.slice(ALONE)));
    yield* shop.settled;
    expect(
      shop
        .state()
        .products.slice(ALONE)
        .map(({ currentPriceMinor, published }) => ({ currentPriceMinor, published })),
    ).toEqual([
      { currentPriceMinor: 1234, published: true },
      // It ended: off sale. The last two keep the price they had.
      expect.objectContaining({ published: false }),
      { currentPriceMinor: 1000, published: true },
      { currentPriceMinor: 1000, published: true },
    ]);
  }),
);

it.effect(
  'sends the products of a refused group alone in the same run, so one of them fails and its neighbours do not',
  () => {
    const products = ownedProducts(ALONE + 8);
    const owners = ownersOf(products);
    let refuses = true;
    owners.hooks.refusesWrite = (code) => refuses && code === 'P-0016';
    owners.hooks.refusal = () => conflict('merchandise_lifecycle_conflict');
    return shellProcess(owners, () =>
      Effect.gen(function* refusedGroup() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(4);
        expect(owners.called('external-price-source-scopes')).toBe(1);
        expect(codesOf(owners.writes).toSorted()).toEqual(codesOf(products).filter((code) => code !== 'P-0016'));
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 1 });
        refuses = false;
        yield* minutes(1);
        expect(owners.sentTogether.at(-1)).toEqual(['P-0016']);
        expect(owners.writes).toHaveLength(ALONE + 8);
        expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'keeps due only the product of a group that the shop saved nothing of, and settles each other by its own answer',
  () => {
    const products = ownedProducts(ALONE + 4);
    const owners = ownersOf(products);
    let fails = true;
    owners.hooks.failsInGroup = (code) => (fails && code === 'P-0016' ? 'Nothing of it was saved' : null);
    owners.hooks.leavesOut = (code) =>
      code === 'P-0017' ? [{ catalogVariantId: uuidOf(4, 17), figure: 'PRICE', reason: 'NOT_STORED' }] : [];
    return shellProcess(owners, ({ errors }) =>
      Effect.gen(function* failedInGroup() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(4);
        expect(owners.sentTogether.at(-1)).toEqual(codesOf(products.slice(ALONE)));
        expect(errors).toContainEqual(expect.stringContaining('P-0016 failed: Nothing of it was saved'));
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 1 });
        fails = false;
        yield* minutes(1);
        expect(owners.sentTogether.at(-1)).toEqual(['P-0016']);
        expect(new Set(codesOf(owners.writes)).size).toBe(ALONE + 4);
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 0 });
      }),
    );
  },
  LONG_TEST_MS,
);

it.effect(
  'sends a product refused in a group again only when the shop knew newer figures of it, and no neighbour with it',
  () => {
    const products = ownedProducts(ALONE + 4);
    const owners = ownersOf(products);
    // What Merchandise answers of a SKU an archived shop product holds, and of a product staff unlinked: of the latter
    // first for an older price than it took before, then for the current one.
    const held = { outcome: 'REFUSED', productId: 'native', reason: 'SKU_HELD_BY_NATIVE_PRODUCT' };
    const unlinked = { outcome: 'REFUSED', productId: 'native', reason: 'UNLINKED_BY_STAFF' };
    const older = { catalogVariantId: uuidOf(4, 17), figure: 'PRICE', reason: 'OLDER' };
    const outdated = { ...unlinked, notApplied: [older] };
    const refusals = new Map<string, typeof held>([
      ['product:erpId:P-0016', held],
      ['product:erpId:P-0017', outdated],
    ]);
    owners.hooks.replies = (answer) =>
      answer.sourceUpserts === undefined
        ? { ...answer, ...(owners.sentTogether.at(-1)?.[0] === 'P-0017' && { sourceUpsert: unlinked }) }
        : {
            ...answer,
            sourceUpserts: answer.sourceUpserts.map((each) => {
              const { sourceRecordId } = each;
              const refusal = refusals.get(sourceRecordId);
              return refusal === undefined ? each : { ...refusal, sourceRecordId };
            }),
          };
    return shellProcess(owners, () =>
      Effect.gen(function* refusedInGroup() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(4);
        const group = codesOf(products.slice(ALONE));
        expect(owners.sentTogether).toHaveLength(ALONE + 1);
        expect(owners.sentTogether.at(-1)).toEqual(group);
        expect(owners.ledger.counts()).toEqual({ differing: 1, due: 0, failed: 1 });
        expect(owners.ledger.reasons()).toEqual(['OUTDATED', 'SKU_HELD_BY_NATIVE_PRODUCT']);
        // Long after every pause between two tries.
        yield* minutes(20);
        expect(owners.sentTogether.slice(ALONE)).toEqual([group, ['P-0017']]);
        expect(owners.ledger.counts()).toEqual({ differing: 2, due: 0, failed: 0 });
        expect(owners.ledger.reasons()).toEqual(['SKU_HELD_BY_NATIVE_PRODUCT', 'UNLINKED_BY_STAFF']);
      }),
    );
  },
  LONG_TEST_MS,
);

/** An owner's answer of which the headers and half of the body arrive, then its end or nothing more. */
const halfOf = (text: string, ends: boolean) => {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start: (controller) => {
        controller.enqueue(bytes.slice(0, bytes.length / 2));
        if (ends) {
          controller.close();
        }
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
};

for (const name of ['catalog-source-product-page', 'external-price-source-scopes', 'catalog-page-prices'] as const) {
  for (const how of ['ends early', 'never ends'] as const) {
    it.effect(
      `copies what is due, and takes no price away, after an answer of ${name} whose body ${how}`,
      () => {
        const products = ownedProducts(3);
        const [first, second, later] = products;
        assert.isOk(first);
        assert.isOk(second);
        assert.isOk(later);
        const owners = ownersOf(products);
        const sent: WrittenProduct[] = [];
        owners.hooks.saved = (command) => {
          sent.push(command);
        };
        let faults = 0;
        const fakeFetch: typeof fetch = (input, init) => {
          const request = new Request(input, init);
          const isFaulty = faults > 0 && request.url.endsWith(`/${name}`);
          faults -= isFaulty ? 1 : 0;
          const answer = owners.fakeFetch(request);
          return isFaulty
            ? answer.then((whole) => whole.text()).then((text) => halfOf(text, how === 'ends early'))
            : answer;
        };
        const pricesAfter = Effect.fnUntraced(function* pricesAfter(written: readonly WrittenProduct[]) {
          const shop = yield* shopAfter(written);
          return products.map(({ code }) => shop.products.get(code)?.currentPriceMinor);
        });
        return shellProcess({ ...owners, fakeFetch }, ({ commit }) =>
          Effect.gen(function* afterFaultyRead() {
            yield* advance(60_000);
            makeDue(owners, products);
            yield* recoverSymmyCopies(owners.admission);
            yield* seconds(10);
            expect(yield* pricesAfter(sent)).toEqual([1000, 1000, 1000]);

            faults = 1;
            for (const product of products) {
              Object.assign(product, { price: '12', revision: 2 });
            }
            makeDue(owners, [first, second]);
            yield* commit;
            yield* seconds(10);
            expect(faults).toBe(0);
            makeDue(owners, [later]);
            yield* commit;
            // Far longer than an owner may take to answer, and than the pause after a run that failed.
            yield* minutes(5);

            // No write on the way takes a price from the shop, and nothing is settled as gone or without a price.
            for (const length of sent.keys()) {
              const prices = yield* pricesAfter(sent.slice(0, length + 1));
              expect(prices.slice(0, length + 1).every((price) => price === 1000 || price === 1200)).toBe(true);
            }
            expect(owners.ledger.reasons().filter((reason) => reason !== 'UNREADABLE')).toEqual([]);
            expect(yield* pricesAfter(sent)).toEqual([1200, 1200, 1200]);
            expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
          }),
        );
      },
      LONG_TEST_MS,
    );
  }
}

it.effect(
  'repeats taken stock while its sales terms are refused, and settles all of it once they are read',
  () => {
    const products = ownedProducts(3);
    const owners = ownersOf(products);
    owners.hooks.refusesRead = (name) => name === 'symmy-variant-sales-terms';
    return shellProcess(owners, () =>
      Effect.gen(function* settleAfterTerms() {
        owners.ledger.stock(products.map(({ code }) => `${code}-V1`));
        yield* copySymmyStockOnAccepted(owners.admission);
        yield* minutes(10);
        // The shop has the stock since the first run, and every record of it still asks for it.
        expect(owners.writes.length).toBeGreaterThan(2 * products.length);
        owners.hooks.refusesRead = () => false;
        yield* minutes(70);
        const settled = owners.writes.length;
        yield* minutes(70);
        expect(owners.writes).toHaveLength(settled);
        expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
      }),
    );
  },
  LONG_TEST_MS,
);

const rowOf = (price: number, stock: number) => ({ price, stock, unit: 'ks' });

for (const { call, name, what } of [
  { call: 1, name: 'catalog-variant-on-hand-page', what: 'the stock' },
  { call: 1, name: 'symmy-variant-sales-terms', what: 'the sales terms' },
  { call: 1, name: 'record-symmy-copies', what: 'the writes it keeps before it sends them' },
  { call: 2, name: 'record-symmy-copies', what: 'what it settled' },
] as const) {
  it.effect(
    `goes on when the answer about ${what} never ends, and takes what was recorded neither back nor twice`,
    () => {
      const products = ownedProducts(3);
      for (const product of products) {
        product.terms = termsIn('ks');
      }
      const [changing, settled, later] = products;
      assert.isOk(changing);
      assert.isOk(settled);
      assert.isOk(later);
      const owners = ownersOf(products);
      const sent: WrittenProduct[] = [];
      owners.hooks.saved = (command) => {
        sent.push(command);
      };
      let untilFault = Number.POSITIVE_INFINITY;
      const fakeFetch: typeof fetch = (input, init) => {
        const request = new Request(input, init);
        untilFault -= request.url.endsWith(`/${name}`) ? 1 : 0;
        const isFaulty = untilFault === 0 && request.url.endsWith(`/${name}`);
        // The owner did what it was asked: only its answer stalls.
        const answer = owners.fakeFetch(request);
        return isFaulty ? answer.then((whole) => whole.text()).then((text) => halfOf(text, false)) : answer;
      };
      const shopOf = Effect.fnUntraced(function* shopOf(written: readonly WrittenProduct[]) {
        const shop = yield* shopAfter(written);
        return products.map(({ code }) => {
          const row = shop.products.get(code);
          return { price: row?.currentPriceMinor, stock: row?.symmyStock?.[0]?.onHand, unit: row?.unit };
        });
      });
      return shellProcess({ ...owners, fakeFetch }, ({ commit }) =>
        Effect.gen(function* afterStalledAnswer() {
          yield* advance(60_000);
          makeDue(owners, products);
          yield* recoverSymmyCopies(owners.admission);
          yield* seconds(10);
          expect(yield* shopOf(sent)).toEqual(products.map(() => rowOf(1000, 1)));

          untilFault = call;
          for (const product of products) {
            Object.assign(product, { price: '12', revision: 2, stock: '5' });
          }
          makeDue(owners, [changing, settled]);
          yield* commit;
          yield* seconds(10);
          expect(untilFault).toBeLessThanOrEqual(0);
          // While the answer stalls one product changes again, and another becomes due.
          Object.assign(changing, { price: '15', revision: 3 });
          makeDue(owners, [changing, later]);
          yield* commit;
          // Long enough for a write left standing to ask for its product again.
          yield* minutes(7);

          expect(yield* shopOf(sent)).toEqual([rowOf(1500, 5), rowOf(1200, 5), rowOf(1200, 5)]);
          expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);
          // No write on the way took a price, the stock or the unit from the shop.
          for (const length of sent.keys()) {
            const rows = (yield* shopOf(sent.slice(0, length + 1))).filter(({ price }) => price !== undefined);
            expect(rows.every(({ price = 0, stock = 0, unit }) => price >= 1000 && stock >= 1 && unit === 'ks')).toBe(
              true,
            );
          }
          if (name === 'record-symmy-copies') {
            // The integration had recorded it: the product is not sent for that change again.
            expect(sent.filter(({ erpCode }) => erpCode === settled.code)).toHaveLength(2);
          }
        }),
      );
    },
    LONG_TEST_MS,
  );
}

it.effect('never writes one shop product twice in a group: a continued record goes after the one it continues', () =>
  Effect.gen(function* continuedInGroup() {
    const products = ownedProducts(ALONE + 4);
    const owners = ownersOf(products);
    const [continued] = products.slice(17);
    assert.isOk(continued);
    continued.sourceContinuation = {
      previousProductId: owners.productIdOf(16),
      previousSku: 'SKU-0016',
      previousVariantId: uuidOf(4, 16),
      rootProductId: owners.productIdOf(16),
    };
    yield* owners.copy(codesOf(products));
    expect(owners.sentTogether.slice(ALONE)).toEqual([
      ['P-0015', 'P-0016'],
      ['P-0017', 'P-0018'],
    ]);
    expect(codesOf(owners.writes)).toEqual(codesOf(products));
  }),
);

const tiersOf = (prices: readonly number[]) => ({
  priceTiers: prices.map((priceNetMinor, tier) => ({ minimumQuantity: String([10, 100, 500][tier]), priceNetMinor })),
});

it.effect(
  'brings newer figures after the reply of a partly saved group is lost, and keeps them when that group arrives again late',
  () => {
    const products = ownedProducts(ALONE + 4);
    for (const [index, product] of products.entries()) {
      const [base = 0, ...tiers] = pricesOf(index);
      Object.assign(product, { price: (base / 100).toFixed(2), stock: '7', terms: tiersOf(tiers) });
    }
    const owners = ownersOf(products);
    const shop = nativeShop();
    let lost = true;
    const savedUnheard: WrittenProduct[] = [];
    owners.hooks.saved = (command) => {
      shop.save(command);
      if (lost && (owners.sentTogether.at(-1)?.length ?? 0) > 1) {
        savedUnheard.push(command);
      }
    };
    owners.hooks.failsInGroup = (code) => (lost && code === 'P-0018' ? 'Nothing of it was saved' : null);
    owners.hooks.replies = (answer) => (lost && answer.sourceUpserts !== undefined ? null : answer);
    const held = () => {
      const { movements, products: rows } = shop.state();
      return rows.map(({ currentPriceMinor, id, priceTiers = [], sku }) => {
        let stock = 0;
        for (const movement of movements) {
          stock += movement.productId === id ? movement.delta : 0;
        }
        const tiers = priceTiers.map(({ priceExcludingVatMinor }) => priceExcludingVatMinor);
        return { prices: [currentPriceMinor, ...tiers], sku, stock };
      });
    };
    return shellProcess(owners, () =>
      Effect.gen(function* newerAfterLostReply() {
        makeDue(owners, products);
        yield* copySymmyProductsOnCommit(owners.admission);
        yield* seconds(2);
        yield* shop.settled;
        expect(owners.sentTogether.at(-1)).toEqual(codesOf(products.slice(ALONE)));
        expect(savedUnheard.map(({ erpCode }) => erpCode)).toEqual(['P-0015', 'P-0016', 'P-0017']);
        expect(owners.ledger.counts()).toEqual({ differing: 0, due: 0, failed: 4 });

        lost = false;
        Object.assign(products[ALONE] ?? {}, { price: '55.55', revision: 2 });
        Object.assign(products[ALONE + 1] ?? {}, { revision: 2, stock: '3' });
        Object.assign(products[ALONE + 2] ?? {}, { revision: 2, terms: tiersOf([6000, 5000, 4000]) });
        yield* minutes(1);
        yield* shop.settled;
        const newer = new Map([
          ['P-0015', { prices: [5555, ...pricesOf(ALONE).slice(1)], stock: 7 }],
          ['P-0016', { prices: pricesOf(ALONE + 1), stock: 3 }],
          ['P-0017', { prices: [...pricesOf(ALONE + 2).slice(0, 1), 6000, 5000, 4000], stock: 7 }],
        ]);
        const current = products.map(({ code, sku }, index) => ({
          sku,
          ...(newer.get(code) ?? { prices: pricesOf(index), stock: 7 }),
        }));
        expect(held()).toEqual(current);
        expect(owners.sentTogether.slice(ALONE + 1).every(({ length }) => length === 1)).toBe(true);
        expect(owners.ledger.counts()).toEqual(NOTHING_LEFT);

        // The shop applies the unheard write once more, after everything newer than it.
        for (const command of savedUnheard) {
          shop.save(command);
        }
        yield* shop.settled;
        expect(held()).toEqual(current);
      }),
    );
  },
  LONG_TEST_MS,
);

for (const name of ['catalog-source-product-page', 'catalog-page-prices']) {
  it.effect(
    `a ${name} answer that stops in the middle of the list of every product holds back no change, and the list goes on`,
    () => {
      const products = ownedProducts(250);
      const owners = ownersOf(products);
      const [changed] = products;
      assert.isOk(changed);
      owners.ledger.everyProductAt(0);
      let listedFrom = 0;
      let stops = true;
      // The second page answers its headers and half of its body, and then nothing more.
      const stopping: typeof fetch = (input, init) => {
        const request = new Request(input, init);
        const asked = request.url.endsWith('/catalog-source-product-page') ? request.clone().json() : Promise.resolve();
        return asked
          .then((page) => {
            if (page !== undefined) {
              listedFrom = page.productIds === undefined && page.sourceRecordIds === undefined ? page.offset : 0;
            }
            return owners.fakeFetch(request);
          })
          .then((answer): PromiseLike<string> | Response | string => {
            if (!stops || listedFrom !== 100 || !request.url.endsWith(`/${name}`)) {
              return answer;
            }
            stops = false;
            return answer.text();
          })
          .then((given) => (Predicate.isString(given) ? halfOf(given, false) : given));
      };
      return shellProcess({ ...owners, fakeFetch: stopping }, ({ commit }) =>
        Effect.gen(function* stoppedAnswer() {
          yield* recoverSymmyCopies(owners.admission);
          yield* seconds(12);
          expect(stops).toBe(false);
          changed.price = '77';
          owners.ledger.due(changed.code);
          yield* commit;
          yield* minutes(3);
          expect(owners.writes.some(({ code, price }) => code === changed.code && price === 7700)).toBe(true);
          yield* minutes(10);
          expect(new Set(codesOf(owners.writes)).size).toBe(250);
          expect(owners.ledger.unchecked()).toBe(0);
        }),
      );
    },
    LONG_TEST_MS,
  );
}
