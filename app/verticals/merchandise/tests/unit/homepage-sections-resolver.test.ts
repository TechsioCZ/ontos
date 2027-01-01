// The acceptance scenarios of the homepage product sections (#2466), each against the shared resolver with in-memory
// owners. Every test is named by its scenario id.
import {
  HomepageSectionSchema,
  HomepageSectionVariantRefSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSectionSettings } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import {
  HomepageSectionContextSchema,
  HomepageSectionsPreviewResponseSchema,
  ResolvedHomepageSectionsResponseSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { HomepageSectionContext } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { VariantSalesRankingReader } from '@app/merchandise-storefront-contracts/homepage-sections/variant-sales-ranking';
import {
  CatalogProductIdReferenceSchema,
  CatalogVariantIdReferenceSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import type {
  HomepageSectionResolverPorts,
  HomepageSectionStore,
  HomepageStockCoverage,
  HomepageVariant,
} from '../../src/services/homepage-sections/resolver/ports.ts';
import { resolveForPreview, resolveForStorefront } from '../../src/services/homepage-sections/resolver/resolve.ts';

const NOON = '2026-12-30T12:00:00.000Z';
const MARKET = '6a000000-0000-4000-8000-0000000000a1';
const contextOf = Schema.decodeUnknownSync(HomepageSectionContextSchema);
const b2c = contextOf({ customer: { kind: 'guest' }, domain: 'akros-storefront', marketId: MARKET });
const buyer = contextOf({ ...b2c, customer: { customerAccountId: 'buyer', kind: 'account' } });
const otherShop = contextOf({ ...b2c, domain: 'sroubshop-storefront' });
const refOf = (id: string) =>
  Schema.decodeUnknownSync(HomepageSectionVariantRefSchema)({ productId: 'sroub', variantId: id });

const variant = (id: string, fields: Partial<HomepageVariant> = {}): HomepageVariant => ({
  categoryIds: ['srouby'],
  createdAt: DateTime.makeUnsafe(NOON),
  discountable: true,
  flags: [],
  inheritedParameters: [],
  minimumOrderableQuantity: 1,
  parameters: [],
  productName: 'Šroub',
  productSlug: 'sroub',
  shopPrice: { currency: 'CZK', grossMinor: 1210, netMinor: 1000, unit: 'ks' },
  unit: 'ks',
  variant: refOf(id),
  variantCode: id,
  variantName: id,
  ...fields,
});

const unwiredSales: VariantSalesRankingReader = { rank: () => Effect.succeed({ status: 'unavailable' }) };
const silent = () => Effect.succeed(new Map());
type Stock = number | 'on-demand-only' | 'unverifiable';

/** One sale: the order, when the shop accepted it, and a line per entry. */
interface Sale {
  readonly at: string;
  readonly lines: readonly string[];
  readonly order: string;
}

const salesOf = (sales: readonly Sale[]): VariantSalesRankingReader => ({
  rank: ({ period }) =>
    DateTime.now.pipe(
      Effect.map((now) => {
        const from = period.kind === 'last-days' ? DateTime.subtract(now, { days: period.days }) : undefined;
        const orders = new Map<string, Set<string>>();
        for (const { at, lines, order } of sales) {
          if (from === undefined || !DateTime.isLessThan(DateTime.makeUnsafe(at), from)) {
            for (const id of lines) {
              orders.set(id, (orders.get(id) ?? new Set()).add(order));
            }
          }
        }
        return {
          ranking: [...orders].map(([id, distinct]) => ({
            distinctOrders: distinct.size,
            variantCode: id,
            variantId: refOf(id).variantId,
          })),
          status: 'available',
        };
      }),
    ),
});

interface World {
  readonly catalogue: readonly HomepageVariant[];
  readonly hidden?: (context: HomepageSectionContext, id: string) => boolean;
  readonly pageSize?: number;
  readonly sales?: VariantSalesRankingReader;
  readonly sections: HomepageSectionStore['sections'];
  /** Pieces in stock by variant; 1000 when not stated. */
  readonly stock?: Readonly<Record<string, Stock>>;
}

const coverageOf = (stock: Stock, required: number): HomepageStockCoverage => {
  if (!Predicate.isNumber(stock)) {
    return stock;
  }
  if (stock === 0) {
    return 'sold-out';
  }
  return stock >= required ? 'covered' : 'insufficient';
};

const portsOf = ({
  catalogue,
  hidden = () => false,
  pageSize = 2,
  sales = unwiredSales,
  sections,
  stock = {},
}: World): HomepageSectionResolverPorts => ({
  access: {
    decide: (context, variants) =>
      Effect.succeed(
        new Map(
          variants.map((entry) => [
            entry.variant.variantId,
            hidden(context, entry.variant.variantId) ? 'refused' : 'allowed',
          ]),
        ),
      ),
  },
  inStore: (_context, read) =>
    read({
      catalogue: {
        byIds: (ids) => {
          const asked = new Set(ids);
          return Effect.succeed(catalogue.filter((entry) => asked.has(entry.variant.variantId)));
        },
        candidates: (_filters, offset) =>
          Effect.succeed({
            nextOffset: offset + pageSize < catalogue.length ? offset + pageSize : undefined,
            variants: catalogue.slice(offset, offset + pageSize),
          }),
        priceRange: (range) => Effect.succeed(Option.some(range)),
      },
      sales,
      sections,
    }),
  stock: {
    batchSize: 30,
    cover: (_context, questions) =>
      Effect.succeed(
        new Map(
          questions.map(({ requiredQuantity, variant: { variant: ref } }) => [
            ref.variantId,
            coverageOf(stock[ref.variantId] ?? 1000, requiredQuantity),
          ]),
        ),
      ),
  },
});

const decodeSection = Schema.decodeUnknownSync(HomepageSectionSchema);
type Selection = (typeof HomepageSectionSchema.Encoded)['settings']['selection'];
const section = (
  number: number,
  selection: Selection,
  settings: Partial<Omit<(typeof HomepageSectionSchema.Encoded)['settings'], 'selection'>> = {},
  active = true,
) =>
  decodeSection({
    active,
    createdAt: NOON,
    id: `6a000000-0000-4000-8000-00000000000${number}`,
    position: number,
    revision: 1,
    settings: {
      domains: ['akros-storefront'],
      maximumCards: 8,
      name: `Sekce ${number}`,
      selection,
      validity: {},
      ...settings,
    },
    updatedAt: NOON,
  });
const stored = (...sections: readonly ReturnType<typeof section>[]) => ({ list: Effect.succeed(sections) });

const items = (...ids: readonly string[]) =>
  ids.map((id, index) => ({ position: index + 1, variant: { productId: 'sroub', variantId: id } }));
const manual = (...ids: readonly string[]): Selection => ({ items: items(...ids), mode: 'manual' });
const automatic = (
  sort: Extract<HomepageSectionSettings['selection'], { mode: 'automatic' }>['automatic']['sort'],
  filters: Extract<Selection, { mode: 'automatic' }>['automatic']['filters'] = {},
): Selection => ({ automatic: { filters, sort }, mode: 'automatic' });
const bestselling = (days?: number) =>
  automatic({
    by: 'bestselling',
    salesPeriod: days === undefined ? { kind: 'whole-history' } : { days, kind: 'last-days' },
  });

/** What the storefront shows: the variant ids of every returned section. The answer must fit its contract. */
const shown = (world: World, context: HomepageSectionContext = b2c) =>
  resolveForStorefront(context, portsOf(world)).pipe(
    Effect.tap(Schema.encodeEffect(ResolvedHomepageSectionsResponseSchema)),
    Effect.map(({ sections }) => sections.map(({ cards }) => cards.map((card) => String(card.variant.variantId)))),
  );
const preview = (world: World, context: HomepageSectionContext = b2c) =>
  resolveForPreview({ context }, portsOf(world)).pipe(
    Effect.tap(Schema.encodeEffect(HomepageSectionsPreviewResponseSchema)),
    Effect.map(({ sections }) =>
      sections.map(({ cards, omittedItems, salesData, visibility }) => ({
        cards: cards.map((card) => String(card.variant.variantId)),
        omitted: omittedItems.map(({ omission, position, variant: ref }) => [
          position,
          String(ref.variantId),
          omission,
        ]),
        salesData,
        visibility,
      })),
    ),
  );
const atNoon = TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOON)));
const [A, B, C, D] = [variant('A'), variant('B'), variant('C'), variant('D')];

it.effect('S01 counts different orders, not pieces or lines, and skips the sold-out leader', () =>
  Effect.gen(function* s01() {
    yield* atNoon;
    const world = {
      catalogue: [A, B, C],
      sales: salesOf([
        { at: NOON, lines: ['A', 'A', 'B', 'C'], order: 'O1' },
        { at: NOON, lines: ['B', 'C'], order: 'O2' },
        { at: NOON, lines: ['C'], order: 'O3' },
      ]),
      sections: stored(section(1, bestselling(30), { maximumCards: 2 })),
      stock: { C: 0 },
    };
    expect(yield* shown(world)).toEqual([['B', 'A']]);
  }),
);

it.effect('S01 orders equal sales by variant code and adds no variant without sales', () =>
  Effect.gen(function* s01Ties() {
    yield* atNoon;
    const world = {
      catalogue: [A, B, C, D],
      sales: salesOf([{ at: NOON, lines: ['C', 'A'], order: 'O1' }]),
      sections: stored(section(1, bestselling())),
    };
    expect(yield* shown(world)).toEqual([['A', 'C']]);
  }),
);

it.effect('S01 keeps pinned cards and tells missing sales data from a period without sales', () =>
  Effect.gen(function* s01Unavailable() {
    const selection: Selection = {
      automatic: { filters: {}, sort: { by: 'bestselling', salesPeriod: { kind: 'whole-history' } } },
      items: items('A'),
      mode: 'combined',
    };
    const world = { catalogue: [A, B], sections: stored(section(1, selection)) };
    expect(yield* preview(world)).toMatchObject([{ cards: ['A'], salesData: 'unavailable' }]);
    expect(yield* preview({ ...world, sales: salesOf([]) })).toMatchObject([{ cards: ['A'], salesData: 'no-sales' }]);
  }),
);

it.effect('S02 ranks each section by its own period', () =>
  Effect.gen(function* s02() {
    yield* atNoon;
    const old = '2026-10-20T12:00:00.000Z';
    const recent = '2026-12-28T12:00:00.000Z';
    const world = {
      catalogue: [A, B],
      sales: salesOf([
        { at: old, lines: ['A'], order: 'O1' },
        { at: old, lines: ['A'], order: 'O2' },
        { at: old, lines: ['A'], order: 'O3' },
        { at: recent, lines: ['B'], order: 'O4' },
        { at: recent, lines: ['B'], order: 'O5' },
      ]),
      sections: stored(
        section(1, bestselling(30), { maximumCards: 1 }),
        section(2, bestselling(), { maximumCards: 1 }),
      ),
    };
    expect(yield* shown(world)).toEqual([['B'], ['A']]);
  }),
);

const size = (length: string) => [{ label: 'Délka', unit: 'mm', value: length }];

it.effect('S03 shows two sizes of one product as two cards, each opening its own variant', () =>
  Effect.gen(function* s03() {
    const world = {
      catalogue: [
        variant('m6x20', { parameters: size('20'), variantName: 'M6 × 20' }),
        variant('m6x40', { parameters: size('40'), variantName: 'M6 × 40' }),
      ],
      sections: stored(section(1, manual('m6x20', 'm6x40'))),
    };
    const { sections } = yield* resolveForStorefront(b2c, portsOf(world));
    expect(sections[0]?.cards).toMatchObject([
      { detailPath: '/produkt/sroub?variantDetail=m6x20', parameters: size('20'), variantName: 'M6 × 20' },
      { detailPath: '/produkt/sroub?variantDetail=m6x40', parameters: size('40'), variantName: 'M6 × 40' },
    ]);
  }),
);

const insufficient = (neededQuantity: number) => ({ neededQuantity, reason: 'insufficient-stock', unit: 'ks' });

for (const [state, stock, omission] of [
  ['10 pieces in stock', 10, undefined],
  ['9 pieces in stock', 9, insufficient(10)],
  ['sold out', 0, { reason: 'sold-out' }],
  ['only on order', 'on-demand-only', { reason: 'sold-out' }],
  ['unverifiable', 'unverifiable', { reason: 'availability-unknown' }],
] as const) {
  it.effect(`S04 a manual variant with a minimum order of 10 and ${state}`, () =>
    Effect.gen(function* s04() {
      const world = {
        catalogue: [variant('A', { minimumOrderableQuantity: 10 }), B],
        sections: stored(section(1, manual('A'))),
        stock: { A: stock },
      };
      expect(yield* shown(world)).toEqual(omission === undefined ? [['A']] : []);
      expect(yield* preview(world)).toMatchObject([
        { cards: omission === undefined ? ['A'] : [], omitted: omission === undefined ? [] : [[1, 'A', omission]] },
      ]);
    }),
  );
}

it.effect('S04 a higher section minimum applies to a manual variant too', () =>
  Effect.gen(function* s04Minimum() {
    const world = {
      catalogue: [variant('A', { minimumOrderableQuantity: 10 })],
      sections: stored(section(1, manual('A'), { minimumStock: 25 })),
      stock: { A: 20 },
    };
    expect(yield* preview(world)).toMatchObject([{ cards: [], omitted: [[1, 'A', insufficient(25)]] }]);
  }),
);

it.effect('S05 a sold-out pinned variant is replaced for a while and returns to its slot', () =>
  Effect.gen(function* s05() {
    const ranked = [
      variant('B', { variantCode: '1' }),
      variant('A', { variantCode: '2' }),
      variant('C', { variantCode: '3' }),
      variant('D', { variantCode: '4' }),
    ];
    const selection: Selection = {
      automatic: { filters: {}, sort: { by: 'newest' } },
      items: [{ position: 2, variant: { productId: 'sroub', variantId: 'B' } }],
      mode: 'combined',
    };
    const world = { catalogue: ranked, sections: stored(section(1, selection, { maximumCards: 3 })) };
    expect(yield* shown(world)).toEqual([['A', 'B', 'C']]);
    expect(yield* shown({ ...world, stock: { B: 0 } })).toEqual([['A', 'C', 'D']]);
    expect(yield* shown(world)).toEqual([['A', 'B', 'C']]);
    // Too few candidates: the pinned variant of the last slot moves up only on the page.
    expect(yield* shown({ ...world, stock: { A: 0, C: 0, D: 0 } })).toEqual([['B']]);
  }),
);

it.effect('S06 a manual section keeps its saved order and adds nothing else', () =>
  Effect.gen(function* s06() {
    const world = {
      catalogue: [A, B, C, D],
      sections: stored(section(1, manual('C', 'A', 'B'))),
      stock: { A: 0 },
    };
    expect(yield* preview(world)).toMatchObject([{ cards: ['C', 'B'], omitted: [[2, 'A', { reason: 'sold-out' }]] }]);
  }),
);

it.effect('S06 an omitted item never takes a place under the limit, and an eligible one over it says so', () =>
  Effect.gen(function* s06Limit() {
    const world = {
      catalogue: [A, B, C],
      sections: stored(section(1, manual('A', 'B', 'C', 'gone'), { maximumCards: 1 })),
      stock: { A: 0 },
    };
    expect(yield* preview(world)).toMatchObject([
      {
        cards: ['B'],
        omitted: [
          [1, 'A', { reason: 'sold-out' }],
          [3, 'C', { reason: 'over-limit' }],
          [4, 'gone', { reason: 'not-visible-on-domain' }],
        ],
      },
    ]);
  }),
);

const screw = (id: string, thread: string, grossMinor: number, originalGrossMinor?: number) => {
  const price = { currency: 'CZK', grossMinor, netMinor: grossMinor, unit: 'ks' } as const;
  return variant(id, {
    parameters: [{ label: 'Závit', unit: '', value: thread }],
    shopPrice: originalGrossMinor === undefined ? price : { ...price, originalGrossMinor },
  });
};

it.effect('S07 applies every filter group to the variant and shows fewer cards rather than others', () =>
  Effect.gen(function* s07() {
    const world = {
      catalogue: [
        screw('A', 'M6', 2000, 2500),
        screw('B', 'M6', 1000, 1500),
        screw('C', 'M8', 500, 900),
        screw('D', 'M6', 400, 900),
        screw('E', 'M6', 300),
      ],
      sections: stored(
        section(
          1,
          automatic(
            { by: 'price-asc' },
            { onSale: true, parameters: [{ label: 'Závit', unit: '', values: ['M6', 'M10'] }] },
          ),
        ),
      ),
      stock: { D: 0 },
    };
    expect(yield* shown(world)).toEqual([['B', 'A']]);
  }),
);

it.effect('S07 a full limit is filled past refused candidates', () =>
  Effect.gen(function* s07Paging() {
    const many = Array.from({ length: 120 }, (_, index) => variant(`V${String(index).padStart(3, '0')}`));
    const soldOut = Object.fromEntries(many.slice(0, 110).map((entry) => [entry.variant.variantId, 0]));
    const world = {
      catalogue: many,
      pageSize: 50,
      sections: stored(section(1, automatic({ by: 'newest' }), { maximumCards: 3 })),
      stock: soldOut,
    };
    expect(yield* shown(world)).toEqual([['V110', 'V111', 'V112']]);
  }),
);

it.effect('S08 an empty section disappears from the storefront and stays in the preview', () =>
  Effect.gen(function* s08() {
    const world = {
      catalogue: [A, B],
      sections: stored(section(1, manual('A')), section(2, manual('B'))),
      stock: { A: 0 },
    };
    expect(yield* shown(world)).toEqual([['B']]);
    expect(yield* preview(world)).toMatchObject([
      { cards: [], omitted: [[1, 'A', { reason: 'sold-out' }]], visibility: 'empty' },
      { cards: ['B'], visibility: 'shown' },
    ]);
  }),
);

it.effect(
  'S09 one shared section answers each domain by what it offers, the same to a guest and a company’s buyer',
  () =>
    Effect.gen(function* s09() {
      const world = {
        catalogue: [A, B],
        hidden: (context: HomepageSectionContext, id: string) => context.domain === b2c.domain && id === 'B',
        sections: stored(section(1, manual('A', 'B'), { domains: ['akros-storefront', 'sroubshop-storefront'] })),
      };
      for (const context of [b2c, buyer]) {
        expect(yield* preview(world, context)).toMatchObject([
          { cards: ['A'], omitted: [[2, 'B', { reason: 'not-visible-on-domain' }]] },
        ]);
        expect(yield* shown(world, context)).toEqual([['A']]);
      }
      expect(yield* preview(world, otherShop)).toMatchObject([{ cards: ['A', 'B'], omitted: [] }]);
      expect(yield* shown(world, otherShop)).toEqual([['A', 'B']]);
      const elsewhere = contextOf({ ...b2c, domain: 'unassigned-storefront' });
      expect(yield* shown(world, elsewhere)).toEqual([]);
    }),
);

it.effect('only the staff preview states what a customer’s own price depends on', () =>
  Effect.gen(function* ownPriceBasis() {
    const catalogProductId = CatalogProductIdReferenceSchema.make('6a000000-0000-4000-8000-0000000000c1');
    const catalogVariantId = CatalogVariantIdReferenceSchema.make('6a000000-0000-4000-8000-0000000000c2');
    const world = {
      catalogue: [variant('A', { catalogProductId, catalogVariantId, discountable: false, vatRate: 21 })],
      sections: stored(section(1, manual('A'))),
    };
    const staff = yield* resolveForPreview({ context: b2c }, portsOf(world));
    expect(staff.sections[0]?.cards[0]?.ownPriceBasis).toEqual({ catalogProductId, discountable: false, vatRate: 21 });
    const shop = yield* resolveForStorefront(b2c, portsOf(world));
    expect(shop.sections[0]?.cards).toHaveLength(1);
    expect(shop.sections[0]?.cards[0]).not.toHaveProperty('ownPriceBasis');
  }),
);

it.effect('S11 a scheduled section shows only within its validity, and deactivation wins', () =>
  Effect.gen(function* s11() {
    const validity = { validFrom: '2026-12-30T09:00:00.000Z', validUntil: '2026-12-30T17:00:00.000Z' };
    const at = (hour: string, active = true) =>
      TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(`2026-12-30T${hour}:00:00.000Z`))).pipe(
        Effect.andThen(shown({ catalogue: [A], sections: stored(section(1, manual('A'), { validity }, active)) })),
      );
    expect(yield* at('08')).toEqual([]);
    expect(yield* at('09')).toEqual([['A']]);
    expect(yield* at('12')).toEqual([['A']]);
    expect(yield* at('14', false)).toEqual([]);
    expect(yield* at('16')).toEqual([['A']]);
    expect(yield* at('17')).toEqual([]);
    expect(yield* at('18')).toEqual([]);
  }),
);

it.effect('S12 the preview names a saved variant whose stock cannot be verified', () =>
  Effect.gen(function* s12() {
    const world = {
      catalogue: [variant('m6x20', { variantCode: 'SR-M6-20' })],
      sections: stored(section(1, manual('m6x20'))),
      stock: { m6x20: 'unverifiable' as const },
    };
    const { sections } = yield* resolveForPreview({ context: b2c }, portsOf(world));
    expect(sections[0]).toMatchObject({
      cards: [],
      omittedItems: [{ omission: { reason: 'availability-unknown' }, summary: { variantCode: 'SR-M6-20' } }],
    });
  }),
);

it.effect('S12 owners that are not connected yet never show a card', () =>
  Effect.gen(function* s12Unwired() {
    const ports = portsOf({ catalogue: [A], sections: stored(section(1, manual('A'))) });
    for (const unwired of [{ access: { decide: silent } }, { stock: { batchSize: 30, cover: silent } }]) {
      const { sections } = yield* resolveForPreview({ context: b2c }, { ...ports, ...unwired });
      expect(sections).toMatchObject([
        { cards: [], omittedItems: [{ omission: { reason: 'availability-unknown' } }], visibility: 'empty' },
      ]);
    }
  }),
);
