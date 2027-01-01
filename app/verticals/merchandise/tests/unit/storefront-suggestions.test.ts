// The header-search memory (`storefrontSuggestions`) over scripted rows: one statement per page, the compact shape of
// each product and variant, and the page's variant budget.
import { FAIR_TURN_MS } from '@app/core-runtime/runtime/fair-turn';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ProductSchema, StorefrontAppIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ProductRecord } from '@app/merchandise-storefront-contracts/merchandise-model';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { StorefrontRecordsAnswerSchema } from '@app/merchandise-storefront-contracts/storefront-records';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { besideNeighbour } from '../../../../packages/core-runtime/tests/support/neighbour-turns.ts';
import { catalogMarketScope, NO_CATALOG_MARKET } from '../../src/services/market-store.ts';
import type { StoredMarket } from '../../src/services/market-store.ts';
import { storefrontProducts } from '../../src/services/merchandise-queries.ts';
import { productRowsOf } from '../../src/services/merchandise-store.ts';
import { storefrontSuggestions } from '../../src/services/storefront-suggestions.ts';
import { CompanyTaxRatesSchema } from '../../src/services/tax-rates.ts';
import { TEST_COMPANY_TAX_RATES, TEST_PRICING } from '../support/tax-fixtures.ts';

const scope = {
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
};
const at = '2026-10-19T08:00:00.000Z';
const query = { mode: 'suggestions', storefrontAppId: StorefrontAppIdSchema.make('akros-storefront') } as const;
const head = { homepageFeaturedProductIds: [], revision: 7 };

interface Leaf {
  readonly localized?: { readonly en?: { readonly name: string } };
  readonly sku?: string | null;
  readonly stockOnHand?: number;
}
interface LeafOffer {
  readonly imageSrc?: string;
  readonly packageQuantity?: number;
  readonly priceTiers?: ProductRecord['priceTiers'];
  readonly sourceUnit?: string;
}

const leaf = (id: string, fields: Leaf = {}, offer: LeafOffer = {}) => ({
  id,
  localized: {},
  name: `M8 × ${id}`,
  offer: { priceMinor: 100, ...offer },
  sku: `SKU-${id}`,
  stockOnHand: 5,
  text: `m8x${id}`,
  ...fields,
});

/** One row of the page statement, its columns in the order the statement selects them. */
const pageRow = (id: string, total: number, variants: readonly object[]) =>
  Effect.gen(function* storedPageRow() {
    const product = yield* Schema.decodeUnknownEffect(ProductSchema)({
      active: true,
      category: 'Šrouby',
      createdAt: at,
      currentPriceMinor: 100,
      description: 'Dlouhý popis',
      id,
      images: ['/a.jpg', '/b.jpg'],
      lowStockThreshold: 0,
      name: 'Šroub',
      priceHistory: [],
      sku: `P-${id}`,
      slug: `sroub-${id}`,
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
      updatedAt: at,
    });
    const { row } = yield* productRowsOf(
      scope,
      product,
      { total: 5, variants: new Map() },
      TEST_PRICING.rates,
      TEST_PRICING.held,
    );
    /* oxlint-disable perfectionist/sort-objects -- The driver maps columns by position. */
    return {
      head,
      matchedId: id,
      availability: row.availability,
      document: row.document,
      grossPriceMinor: row.grossPriceMinor,
      id,
      lowStock: row.lowStock,
      stockOnHand: row.stockOnHand,
      stockValueMinor: row.stockValueMinor,
      searchRows: { hasPhoto: true, nameKey: 'sroub', skuKey: `p-${id}`, text: `sroub p-${id}`, variants },
      tierRows: [],
      variantCount: null,
      variantPreview: null,
      variantRows: [],
      variantSummary: {
        count: variants.length,
        firstOrderableQuantity: variants.length === 0 ? null : 1,
        minGrossPriceMinor: variants.length === 0 ? null : 121,
        minNetPriceMinor: variants.length === 0 ? null : 100,
        stockOnHand: 5 * variants.length,
        units: variants.length === 0 ? [] : ['ks'],
      },
      taxRates: yield* Schema.encodeEffect(CompanyTaxRatesSchema)(TEST_COMPANY_TAX_RATES),
      total,
    };
    /* oxlint-enable perfectionist/sort-objects */
  });

const read = (
  rows: readonly object[],
  options: { readonly market?: ReturnType<typeof catalogMarketScope>; readonly offset?: number } = {},
) =>
  Effect.gen(function* readSuggestions() {
    const statements: string[] = [];
    const db = yield* makeTestDatabase((text) =>
      Effect.sync(() => {
        statements.push(text);
        return rows;
      }),
    );
    const { market, offset = 0 } = options;
    const page = yield* storefrontSuggestions(db, scope, {
      market: market ?? NO_CATALOG_MARKET,
      query: { ...query, offset },
    });
    return { page, statements };
  });

it.live('answers a page in one statement, as compact cards and positional variants', () =>
  Effect.gen(function* compactPage() {
    const variants = [
      leaf('20', { sku: null }, { imageSrc: '/a.jpg', packageQuantity: 10, sourceUnit: 'bal' }),
      leaf('30', { localized: { en: { name: 'M8 × 30 bolt' } }, stockOnHand: 0 }, { imageSrc: '/c.jpg' }),
    ];
    const { page, statements } = yield* read([yield* pageRow('p1', 1, variants)]);
    expect(statements).toHaveLength(1);
    // The whole evidence of the product comes from its own row, its lent SKU included.
    expect(statements[0]).toContain("'text', (v.storefront_text");
    expect(statements[0]).toContain('"products"."sku" || \'-\' || v.variant_id');
    // The folded text stands for the fields it is made of, so a page of thousands of variants does not carry them.
    expect(statements[0]).not.toContain("'description', coalesce(v.document");
    expect([page.head.revision, page.total]).toEqual([7, 1]);
    expect(page.nextOffset).toBeUndefined();
    const [suggestion] = page.suggestions;
    expect(suggestion?.variants).toEqual([
      ['20', 'M8 × 20', 'P-p1-20', 'm8x20', 'OUT_OF_STOCK', 5, 121, 100, 100, 'bal', null, 10, null, null, null],
      [
        '30',
        'M8 × 30',
        'SKU-30',
        'm8x30',
        'OUT_OF_STOCK',
        0,
        121,
        100,
        100,
        'ks',
        null,
        null,
        null,
        '/c.jpg',
        { en: { name: 'M8 × 30 bolt' } },
      ],
    ]);
    expect(suggestion).toMatchObject({ hasPhoto: true, nameKey: 'sroub', skuKey: 'p-p1', text: 'sroub p-p1' });
    expect(suggestion?.product).toMatchObject({ gallery: ['/a.jpg'], id: 'p1', slug: 'sroub-p1', vatRate: 21 });
    for (const field of ['description', 'images', 'priceHistory', 'storefrontVariantPreview', 'variants']) {
      expect(suggestion?.product).not.toHaveProperty(field);
    }
    // The edge's public schema admits the page as the owner answers it.
    const answer = { orders: [], products: [], revision: 7, suggestions: page.suggestions, total: page.total };
    const encoded = yield* Schema.encodeEffect(StorefrontRecordsAnswerSchema)(answer);
    expect(yield* Schema.decodeUnknownEffect(StorefrontRecordsAnswerSchema)(encoded)).toEqual(answer);
  }),
);

interface StoredFields {
  readonly localized?: unknown;
  readonly parameters?: unknown;
}
/** A variant as the search reads it, its folded text beside the fields, so only its fields can be at fault. */
const searchedLeaf = (id: string, fields: StoredFields = {}) => ({
  ...leaf(id),
  attributes: '',
  description: '',
  parameters: [],
  ...fields,
});
const searchOver = (variants: readonly object[], q: string) =>
  Effect.gen(function* searchStoredRows() {
    const row = { ...(yield* pageRow('p1', 1, [])), searchRows: variants };
    const db = yield* makeTestDatabase(() => Effect.succeed([row]));
    const page = yield* storefrontProducts(db, scope, { query: { fields: 'card', q } });
    return page.products[0]?.searchMatch;
  });

it.live('prices no page of a search over malformed parameters or translations', () =>
  Effect.gen(function* malformedEvidence() {
    const sound = searchedLeaf('20');
    // The code itself, one variant by its words, several variants, and the product alone.
    const queries = ['SKU-20', 'M8x20', 'M8', 'šroub'];
    const kinds = yield* Effect.forEach(queries, (q) => searchOver([sound, searchedLeaf('30')], q), { concurrency: 1 });
    expect(kinds.map((match) => match?.kind)).toEqual(['single', 'single', 'multiple', 'product']);
    for (const fields of [
      { parameters: 'Délka 20 mm' },
      { parameters: { label: 'Délka', unit: 'mm', value: '20' } },
      { parameters: [{ label: 'Délka', unit: 'mm', value: 20 }] },
      { parameters: [{ label: 'Délka' }] },
      { parameters: [null] },
      { localized: 'M8 × 20 bolt' },
      { localized: { en: 'M8 × 20 bolt' } },
      { localized: { sk: { name: 20 } } },
    ]) {
      // The variant the query names, and one beside it.
      for (const variants of [[searchedLeaf('20', fields)], [sound, searchedLeaf('30', fields)]]) {
        for (const q of queries) {
          const answer = yield* searchOver(variants, q).pipe(
            Effect.match({
              onFailure: (failure) => ('reason' in failure ? failure.reason : failure),
              onSuccess: (match) => match,
            }),
          );
          expect({ answer, fields, q }).toEqual({ answer: 'Stored rows do not decode', fields, q });
        }
      }
    }
  }),
);

it.live('lists a variant without a price for its first order instead of failing the catalogue', () =>
  Effect.gen(function* unpricedVariant() {
    const priceTiers = [{ minimumQuantity: 100, priceExcludingVatMinor: 80, priceMinor: 97 }];
    const { page } = yield* read([yield* pageRow('p1', 1, [leaf('20', {}, { priceTiers })])]);
    expect(page.suggestions[0]?.variants[0]?.slice(6, 9)).toEqual([0, 100, null]);
  }),
);

it.live('answers every price in the market currency', () =>
  Effect.gen(function* marketPrices() {
    const market: StoredMarket = {
      currency: 'EUR',
      exchangeRate: '0.5',
      marketCode: 'TEST-EU',
      marketId: MarketIdSchema.make('50000000-0000-4000-8000-000000000001'),
      offerMode: 'WHOLE_CATALOGUE',
      revision: 1,
      roundingMinor: 1,
      updatedAt: DateTime.makeUnsafe(at),
    };
    const { page } = yield* read([yield* pageRow('p1', 1, [leaf('20')])], {
      market: catalogMarketScope(scope, Option.some(market)),
    });
    expect(page.suggestions[0]?.variants[0]?.slice(6, 9)).toEqual([61, 50, 50]);
    expect(page.suggestions[0]?.product.variantSummary?.minGrossPriceMinor).toEqual(Option.some(61));
  }),
);

it.live('ends a page before the product that would exceed its variant budget and reads on from there', () =>
  Effect.gen(function* budgetedPage() {
    const variants = Array.from({ length: 1000 }, (_, index) => leaf(String(index)));
    const rows = yield* Effect.forEach(
      Array.from({ length: 9 }, (_, index) => `p${index}`),
      (id) => pageRow(id, 12, variants),
      { concurrency: 1 },
    );
    const { page } = yield* read(rows, { offset: 3 });
    expect(page.suggestions.map(({ product }) => product.id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `p${index}`),
    );
    expect(page.nextOffset).toBe(11);
  }),
);

it.live('gives the other requests of the process a turn every few milliseconds, not after each product of a page', () =>
  Effect.gen(function* fairPage() {
    const variants = Array.from({ length: 4 }, (_, index) => leaf(String(index)));
    const rows = yield* Effect.forEach(
      Array.from({ length: 200 }, (_, index) => `p${index}`),
      (id) => pageRow(id, 200, variants),
      { concurrency: 1 },
    );
    const slow = yield* besideNeighbour(1, () => read(rows));
    expect(slow.value.page.suggestions).toHaveLength(200);
    // Every step over the page asks whether its turn is over: stored rows, records, search rows and suggestions.
    expect(slow.elapsed).toBeGreaterThanOrEqual(4 * rows.length);
    // One pace over all of them: the end of one step and the start of the next never add up.
    expect(slow.longestHold).toBeLessThanOrEqual(FAIR_TURN_MS + 2);
    // On a busy event loop each turn costs the page a neighbour's work, so products that take no time give none.
    const quick = yield* besideNeighbour(0, () => read(rows));
    expect(quick.turns).toBeLessThan(5);
  }),
);

it.live('gives turns while a page of the product feeds is read, also inside a product of many variants', () =>
  Effect.gen(function* fairFeedPage() {
    const variantCount = 60;
    const rows = yield* Effect.forEach(
      Array.from({ length: 10 }, (_, index) => `p${index}`),
      (id) =>
        pageRow(id, 10, []).pipe(
          Effect.map((row) => ({
            ...row,
            searchRows: null,
            variantCount,
            variantRows: Array.from({ length: variantCount }, (_, position) => ({
              document: { active: true, attributes: '', id: `v${position}`, name: `M8 × ${position}`, priceMinor: 100 },
              grossPriceMinor: 121,
              position,
              productId: id,
              stockOnHand: 5,
              variantId: `v${position}`,
            })),
          })),
        ),
      { concurrency: 1 },
    );
    const db = yield* makeTestDatabase(() => Effect.succeed(rows));
    const feedPage = { fields: 'full', offset: 0, pageSize: 250, storefrontAppId: query.storefrontAppId } as const;
    const { elapsed, longestHold, value } = yield* besideNeighbour(1, () =>
      storefrontProducts(db, scope, { query: feedPage }),
    );
    expect(value.products).toHaveLength(10);
    expect(value.products[0]?.variantRecords).toHaveLength(variantCount);
    // One step for each variant, and for each product its rows, its record, its public shape and its size.
    expect(elapsed).toBeGreaterThanOrEqual(10 * (variantCount + 4));
    expect(longestHold).toBeLessThanOrEqual(FAIR_TURN_MS + 2);
  }),
);

it.live('refuses a catalogue whose import is not verified', () =>
  Effect.gen(function* unverifiedCatalogue() {
    const failure = yield* read([{ ...(yield* pageRow('p1', 1, [])), head: null }]).pipe(Effect.flip);
    expect(failure).toMatchObject({ reason: 'The storefront catalog is not initialized' });
  }),
);
