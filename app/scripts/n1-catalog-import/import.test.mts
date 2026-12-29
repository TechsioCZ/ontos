import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it, expect, rs } from 'effect-rstest';
import type { SeedClient } from '../demo/seed-client.mts';
import { featured, importContent, productCopy } from './content.mts';
import { importGroups, verifyAddresses } from './listings.mts';
import { importCatalog, resumeToken } from './import.mts';
import { identity, owners } from './owner.mts';
import { snapshot } from './source.mts';
import type { SourceProduct } from './source.mts';

const inventoryModule = 'commerce.inventory';
const shop = {
  currency: 'CZK',
  legalEntityId: '71000000-0000-4000-8000-000000000002',
  namespace: 'n1',
  tenantId: '71000000-0000-4000-8000-000000000001',
};
const { correlation, id, product, ref, source, unit, variant } = identity(shop);
const target = { customerConfigurationId: id('customer'), locationId: id('location'), marketId: id('market') };
const at = '2026-01-01T00:00:00.000Z';
const row: SourceProduct = {
  active: true,
  category: 'Čaje',
  createdAt: at,
  currentPriceMinor: 1050,
  id: 'tea',
  lowStock: false,
  lowStockThreshold: 0,
  name: 'Čaj',
  priceHistory: [],
  sku: 'TEA',
  stockOnHand: 2,
  stockValueMinor: 2100,
  unit: 'ks',
  updatedAt: at,
};
const key = 'single:tea';
const productRef = product(id('product'));
const variantRef = variant(key);
const variantId = variantRef.resourceId;
const unitRef = unit(id('unit:ks'));
const categoryRef = ref('commerce.catalog', 'commerce.catalog.product-category', id('category'));
const category = {
  categoryRef,
  hidden: false,
  lifecycle: 'ACTIVE',
  name: row.category,
  position: 0,
  recordId: 'label:Čaje',
  revision: 1,
};
const localized = [{ locale: 'cs', name: row.name, revision: 1 }];
const state = {
  axisRevision: 1,
  lifecycle: 'ACTIVE',
  localized,
  productRef,
  productTypeAssigned: false,
  revision: 2,
  untypedDecision: {
    expectedValueRevisionTokens: [],
    expectedVariantRevisionTokens: [`${variantId}:2`],
    revision: 1,
    state: 'CONFIRMED',
  },
  variants: [{ lifecycle: 'ACTIVE', localized, revision: 2, unit: { divisible: false, unitRef }, variantRef }],
};
const stockLocationRef = ref(inventoryModule, 'commerce.inventory.stock-location', target.locationId);
const stockItem = {
  bindingRef: ref(inventoryModule, 'commerce.inventory.catalog-to-stock-binding', id(`binding:${key}`)),
  exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
  stockItemRef: ref(inventoryModule, 'commerce.inventory.stock-item', id('stock')),
  unitRef,
};
const positionRef = ref(inventoryModule, 'commerce.inventory.stock-position', id('position'));
const page = {
  markets: [
    {
      ...target,
      currency: 'CZK',
      exceptionCounts: { notOffered: 0, offered: 0 },
      exchangeRate: '1',
      offerMode: 'WHOLE_CATALOGUE',
    },
  ],
  products: [row],
  revision: 1,
  totalProducts: 1,
};
const existing = {
  product: { catalogReady: true, productRef },
  source: correlation(row.id),
  variantSources: [{ sku: row.sku, source: correlation(key), variantId }],
};
const price = {
  current: {
    definition: { revision: { monetaryAmount: { amount: '10.5' }, revision: 1, revisionId: id('revision') } },
    effectivePeriod: { effectiveFrom: at, effectiveTo: null },
    provenance: {
      kind: 'SOURCE_ASSERTION',
      sourceAssertionId: id('original'),
      sourceRecordRef: key,
      sourceRecordVersion: at,
      sourceSystem: { ownerModuleId: source.issuerId, sourceSystemRef: shop.legalEntityId },
    },
  },
  future: [],
  outcome: 'CURRENT',
  priceRef: ref('commerce.pricing', 'commerce.pricing.price', id(`price:${target.marketId}:${key}`)),
  scheduleRevision: 1,
};
const onHand = {
  backend: { kind: 'ontos_wms' },
  customerConfigurationId: target.customerConfigurationId,
  items: [
    {
      outcome: 'ON_HAND',
      positions: [
        {
          onHand: { _tag: 'OWNER_RECORDED', quantity: { amount: '2' } },
          positionRef,
          stockLocation: { ref: stockLocationRef },
        },
      ],
      stockItem,
      variantRef,
    },
  ],
};
const setup = [
  { supportedCurrencies: ['CZK'] },
  {
    configuration: {
      configurationId: id('wms'),
      customerConfigurationId: target.customerConfigurationId,
      selection: { backend: 'ontos_wms' },
      tenantId: shop.tenantId,
    },
  },
  { stockLocation: { lifecycle: { _tag: 'ACTIVE' }, ref: stockLocationRef } },
];
const firstReads = (rows: readonly unknown[]) => [page, { count: rows.length, items: rows }];
const start = [...firstReads([]), { _tag: 'not_found' }, ...setup, { categories: [], operation: 'LIST' }];
const after = [
  ...firstReads([existing]),
  ...setup,
  { categories: [category], operation: 'LIST' },
  { units: [{ code: 'ks', lifecycle: 'ACTIVE', unitRef }] },
  state,
  { operation: 'ASSIGNMENTS', products: [{ categoryRefs: [categoryRef] }] },
  { results: [price] },
  onHand,
];
/** Script the owner replies at the transport boundary; the real planner validates every outgoing Action. */
const run = (apply: boolean, answers: readonly unknown[]) =>
  Effect.gen(function* scenario() {
    const call = rs.fn<SeedClient['call']>();
    for (const answer of answers) {
      call.mockReturnValueOnce(Effect.succeed(answer));
    }
    const api = owners({ call }, { call }, apply, shop);
    const input = yield* snapshot(api, target.marketId);
    const report = yield* importCatalog(api, target, new Set(), input);
    expect(call.mock.calls).toHaveLength(answers.length);
    const writes = call.mock.calls.filter((args) => args[5] === true);
    return { report, writes };
  });
const scripted = (answers: readonly unknown[], apply = true) => {
  const call = rs.fn<SeedClient['call']>();
  for (const answer of answers) {
    call.mockReturnValueOnce(Effect.succeed(answer));
  }
  return { api: owners({ call }, { call }, apply, shop), call };
};

const quoted = (items: readonly unknown[]) => ({
  prices: [{ priceRef: price.priceRef, quantityTiers: { tiers: items } }],
});

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect('plans without dispatch, applies and then dispatches no Actions on identical owner state', () =>
    Effect.gen(function* replay() {
      const dry = yield* run(false, [...start, { units: [] }]);
      expect(dry.writes).toEqual([]);
      expect(dry.report.actions).toMatchObject({
        '/catalog/actions/create-product': 1,
        '/inventory/actions/record-opening-count': 1,
        '/pricing/actions/define-price': 1,
      });
      const applied = yield* run(true, [
        ...start,
        { category },
        { units: [] },
        { unit: unitRef },
        { product: { productRef, revision: 1 }, variantId },
        { changed: true },
        { axisRevision: 1 },
        { variantRevision: 2 },
        { product: { revision: 2 } },
        { changed: true },
        { revision: 1 },
        state,
        { changed: true },
        { changed: true },
        { outcome: 'STORED' },
        { outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' },
        { stockItem: { createdAt: at, lifecycle: 'CURRENT', retiredAt: null, revision: 1, ...stockItem } },
        { bindingRef: stockItem.bindingRef },
        { stockPosition: { ref: positionRef } },
        { outcome: 'APPLIED' },
      ]);
      expect(applied.report.actions).toEqual(dry.report.actions);
      expect(applied.writes.map((args) => args[1])).toEqual(Object.keys(dry.report.actions));
      expect(applied.writes.find((args) => args[1].endsWith('/define-price'))?.[3]).toMatchObject({
        monetaryAmount: { amount: '10.5', currencyCode: 'CZK' },
      });
      const repeated = yield* run(true, after);
      expect(repeated.report.actions).toEqual({});
      expect(repeated.writes).toEqual([]);
    }),
  );
  suite.effect('retains the ERP product by current SKU, never creates a duplicate', () =>
    Effect.gen(function* retain() {
      const erp = yield* run(true, [
        ...firstReads([]),
        { _tag: 'found', state: 'CURRENT', target: { kind: 'VARIANT', tenantId: shop.tenantId, variantId } },
        { record: { lifecycleState: 'ACTIVE', productId: productRef.resourceId, variantId } },
      ]);
      expect(erp.report.retained).toBe(1);
      expect(erp.writes).toEqual([]);
    }),
  );
  suite.effect('does not re-open or invent movements for an existing WMS discrepancy', () =>
    Effect.gen(function* conflict() {
      const problem = yield* Effect.flip(
        run(true, [{ ...page, products: [{ ...row, stockOnHand: 5 }] }, ...after.slice(1)]),
      );
      expect('reason' in problem ? problem.reason : '').toContain('Existing WMS balance differs');
    }),
  );
  suite.effect(
    'plans only the selected grouped offer, translated facts and one distinct image without manufacturing stock',
    () =>
      Effect.gen(function* selected() {
        const group = {
          ...row,
          images: [`media:${id('tea')}`],
          imageSrc: `media:${id('tea')}`,
          localized: { sk: { name: 'Čaj' } },
          stockTracked: false,
          variantRecords: ['small', 'large'].map((sku) => ({
            active: true,
            id: sku,
            name: sku,
            priceMinor: 1000,
            sku,
            stockOnHand: 0,
          })),
        };
        const selectedMarket = {
          ...page.markets[0],
          exceptionCounts: { notOffered: 0, offered: 1 },
          offerMode: 'SELECTED_PRODUCTS',
        };
        const result = yield* run(false, [
          { ...page, markets: [selectedMarket], products: [group], productsNextOffset: 1, totalProducts: 2 },
          {
            marketExceptions: { items: [{ offered: true, productId: row.id }], marketId: target.marketId, total: 1 },
            revision: 1,
          },
          { products: [{ ...row, id: 'other' }], revision: 1, totalProducts: 2 },
          ...firstReads([]).slice(1),
          { _tag: 'not_found' },
          { _tag: 'not_found' },
          ...setup,
          { categories: [], operation: 'LIST' },
          { units: [] },
        ]);
        expect(result.report).toMatchObject({
          actions: {
            '/catalog/actions/assign-catalog-media': 1,
            '/catalog/actions/create-variant': 1,
            '/catalog/actions/set-product-localized-facts': 2,
            '/pricing/actions/define-price': 2,
          },
          products: 1,
          untracked: 2,
          variants: 2,
        });
        expect(result.report.actions['/inventory/actions/record-opening-count']).toBeUndefined();
      }),
  );
  suite.effect('uses the owner revision and source lineage when the net amount changes', () =>
    Effect.gen(function* revise() {
      const next = { ...row, currentPriceMinor: 1099, updatedAt: '2026-02-01T00:00:00.000Z' };
      const result = yield* run(true, [
        { ...page, products: [next] },
        ...after.slice(1, -1),
        { outcome: 'PRICE_REVISION_CREATED' },
        onHand,
      ]);
      expect(result.report.actions).toEqual({ '/pricing/actions/revise-price': 1 });
      expect(result.writes[0]?.[3]).toMatchObject({
        expectedCurrent: { revisionId: id('revision') },
        monetaryAmount: { amount: '10.99' },
        sourceAssertion: { lineage: { supersededSourceAssertionId: id('original') } },
      });
    }),
  );
  suite.effect('assigns a Merchandise image through Catalog once and recognizes its assignment on replay', () =>
    Effect.gen(function* photo() {
      const imageSrc = `media:${id('photo')}`;
      const photoPage = { ...page, products: [{ ...row, imageSrc }] };
      const before = [photoPage, ...after.slice(1, -2)];
      const applied = yield* run(true, [
        ...before,
        { ordered: [], setRevision: 0 },
        { contentBase64: 'iVBORw0KGgo=' },
        { setRevision: 1 },
        ...after.slice(-2),
      ]);
      const assignmentId = id(`assignment:${productRef.resourceId}:${imageSrc}`);
      expect(applied.writes[0]?.[3]).toMatchObject({
        assignmentId,
        upload: { full: { contentBase64: 'iVBORw0KGgo=' } },
      });
      const repeated = yield* run(true, [
        ...before,
        { ordered: [{ assignment: { assignmentId, order: 1 } }], setRevision: 1 },
        ...after.slice(-2),
      ]);
      expect(repeated.writes).toEqual([]);
    }),
  );

  suite.effect('honors an explicit ERP link even without a current SKU or an N1 WMS', () =>
    Effect.gen(function* bySource() {
      const linked = { ...row, catalogProductId: productRef.resourceId, catalogVariantId: variantId };
      const result = yield* run(true, [
        { ...page, products: [linked] },
        { count: 0, items: [] },
        { _tag: 'not_found' },
        { record: { lifecycleState: 'ACTIVE', productId: productRef.resourceId, variantId } },
      ]);
      expect(result.report.retained).toBe(1);
      expect(result.writes).toEqual([]);
    }),
  );

  const listingRow = { ...row, categoryId: 'tea-cat', featuredPosition: 1, slug: 'zeleny-caj' };
  const input = {
    categories: new Map([['tea-cat', { id: 'tea-cat', name: 'Čaje', parentId: null, position: 0, slug: 'caje' }]]),
    products: [listingRow],
    revision: 1,
    total: 1,
    variants: 1,
  };
  const imported = new Map([[row.id, { productId: productRef.resourceId, variants: new Map([[key, variantId]]) }]]);
  const refs = new Map([['tea-cat', categoryRef.resourceId]]);

  suite.effect(
    'preserves both storefront addresses, the simple product identity, and dispatches no listing Action on replay',
    () =>
      Effect.gen(function* listing() {
        yield* verifyAddresses(input);
        const empty = { groups: [], operation: 'STATE' };
        const dry = scripted([empty], false);
        yield* importGroups(dry.api, input, imported, refs);
        expect(dry.call.mock.calls).toHaveLength(1);
        const applied = scripted([empty, { changed: true, groupId: row.id, retired: false, revision: 1 }]);
        const manifest = yield* importGroups(applied.api, input, imported, refs);
        expect(manifest.groups[0]?.localized).toEqual(
          ['cs', 'en'].map((language) => ({ language, locale: 'cs', name: row.name, slug: listingRow.slug })),
        );
        expect(manifest.groups[0]?.members).toEqual([
          { memberId: row.id, productId: productRef.resourceId, variantId },
        ]);
        expect(applied.api.actions).toEqual(dry.api.actions);
        const previous = {
          categoryIds: [categoryRef.resourceId],
          groupId: row.id,
          localized: [{ locale: 'cs', name: row.name, slug: listingRow.slug }],
          members: [{ imageAssignmentIds: [], memberId: row.id, productId: productRef.resourceId, variantId }],
          retired: false,
          revision: 1,
        };
        const replay = scripted([{ groups: [previous], operation: 'STATE' }]);
        yield* importGroups(replay.api, input, imported, refs);
        expect(replay.api.actions.size).toBe(0);
        const problem = yield* Effect.flip(
          verifyAddresses({ ...input, products: [listingRow, { ...listingRow, id: 'another' }] }),
        );
        expect(problem.reason).toContain('ambiguous');
      }),
  );
  suite.effect('resumes only a completed source batch at the same revision and target', () =>
    Effect.gen(function* resume() {
      const { api, call } = scripted([
        { count: 1, items: [existing] },
        ...setup,
        { categories: [{ ...category, recordId: 'tea-cat' }], operation: 'LIST' },
      ]);
      const token = resumeToken(api, target, input, 1);
      const refused = yield* Effect.flip(importCatalog(api, target, new Set(), { ...input, revision: 2 }, token));
      expect('reason' in refused ? refused.reason : '').toContain('Checkpoint');
      expect(call.mock.calls).toHaveLength(0);
      const report = yield* importCatalog(api, target, new Set(), input, token);
      expect(report.imported).toEqual(imported);
      expect(report.actions).toEqual({});
    }),
  );
  suite.effect('publishes ordered featured products once and keeps real SEO and specifications as editorial copy', () =>
    Effect.gen(function* curation() {
      const sample = {
        ...listingRow,
        description: 'Ráno\n\nVečer',
        parameters: [{ label: 'Hmotnost', unit: 'g', value: '60' }],
        seoTitle: 'Zelený čaj',
      };
      expect(productCopy(sample)).toMatchObject({
        blocks: [
          { type: 'paragraph' },
          { type: 'paragraph' },
          { rows: [{ cells: { value: [{ text: '60' }] }, label: 'Hmotnost', unit: 'g' }], type: 'comparisonTable' },
        ],
        seo: { entries: [{ field: 'title', text: sample.seoTitle }] },
      });
      expect(
        featured([
          { ...row, id: 'recommended', isRecommended: true },
          listingRow,
          { ...row, featuredPosition: 0, id: 'first' },
        ]).map((item) => item.id),
      ).toEqual(['first', row.id, 'recommended']);
      const contentId = id('content');
      const revisionId = id('head');
      const contentVariant = id('content-variant');
      const created = scripted([
        { contents: [] },
        { selections: [] },
        { contentId },
        { variantId: contentVariant },
        { revisionId },
        {},
        {},
      ]);
      yield* importContent(created.api, input.products, imported);
      expect(created.api.actions.size).toBe(5);
      const scope = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'n1-storefront' };
      const replay = scripted([
        { contents: [{ contentId, internalName: 'N1: featured' }] },
        { selections: [{ choice: 'VARIANT', contentId, variantId: contentVariant }] },
        {
          kind: 'COLLECTION',
          variants: [
            {
              headRevisionId: revisionId,
              language: 'cs',
              publication: { publishedRevisionId: revisionId, state: 'PUBLISHED' },
              scope,
              variantId: contentVariant,
            },
          ],
        },
        {
          revision: {
            document: {
              blocks: [{ blockId: 'product-0', target: { productRef, type: 'product' }, type: 'collectionItem' }],
              title: 'Doporučujeme',
            },
          },
        },
      ]);
      yield* importContent(replay.api, input.products, imported);
      expect(replay.api.actions.size).toBe(0);
    }),
  );

  suite.effect('defines a missing net tier at the Catalog unit revisions and recognizes it on replay', () =>
    Effect.gen(function* tiers() {
      const withTier = {
        ...page,
        products: [{ ...row, priceTiers: [{ minimumQuantity: 5, priceExcludingVatMinor: 900, priceMinor: 1089 }] }],
      };
      const applied = yield* run(true, [
        withTier,
        ...after.slice(1, -1),
        quoted([]),
        { variants: [{ unit: { revision: 7, unitRef }, variantRef }] },
        { units: [{ lifecycle: 'ACTIVE', ruleRevision: 3, unitRef }] },
        { outcome: 'QUANTITY_TIER_CREATED' },
        onHand,
      ]);
      expect(applied.writes[0]?.[3]).toMatchObject({
        identityKey: {
          quantityBasis: { catalogQuantityBasis: { targetDivisibilityRevision: 7, unitRuleRevision: 3 } },
          thresholdQuantity: '5',
        },
        resultingUnitPrice: { amount: '9' },
      });
      const replay = yield* run(true, [
        withTier,
        ...after.slice(1, -1),
        quoted([{ thresholdQuantity: '5', unitPrice: { amount: '9.00' } }]),
        onHand,
      ]);
      expect(replay.writes).toEqual([]);
    }),
  );
});
