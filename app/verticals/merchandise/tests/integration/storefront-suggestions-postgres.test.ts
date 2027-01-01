// The header-search memory against the storefront search it replaces: a storefront that answers from `suggestions`
// lists the same products in the same order, with the same match, prices and stock, as the search in PostgreSQL.
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  foldSearchText,
  holdsWords,
  readSearchQuery,
  searchRankOf,
  technicalSearchText,
} from '@app/merchandise-storefront-contracts/search-text';
import type { SearchRules } from '@app/merchandise-storefront-contracts/search-rules';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { StorefrontAppIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  StorefrontSuggestion,
  StorefrontSuggestionVariant,
} from '@app/merchandise-storefront-contracts/storefront-records';
import type {
  ProductRecord,
  ProductSchema,
  SearchMatch,
} from '@app/merchandise-storefront-contracts/merchandise-model';

import { merchandiseMarketCommandSchemas } from '../../shared/actions/apply-command.ts';
import { catalogHeads } from '../../src/database/schema.ts';
import { applyMarketCommand } from '../../src/services/market-commands.ts';
import { catalogMarketScope, loadMarket, NO_CATALOG_MARKET } from '../../src/services/market-store.ts';
import type { CatalogMarketScope } from '../../src/services/market-store.ts';
import { storefrontProducts } from '../../src/services/merchandise-queries.ts';
import { whereScope } from '../../src/services/merchandise-store.ts';
import { storefrontSuggestions } from '../../src/services/storefront-suggestions.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { at, catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';

const [base] = catalogInput.products;
type VariantInput = NonNullable<(typeof ProductSchema.Encoded)['variants']>[number];
const withoutSku = (id: string, name: string, fields: Partial<VariantInput> = {}): VariantInput => ({
  attributes: '',
  id,
  name,
  priceMinor: 100,
  ...fields,
});
const variant = (id: string, name: string, fields: Partial<VariantInput> = {}) =>
  withoutSku(id, name, { sku: `SKU-${id}`, ...fields });
const product = (id: string, name: string, fields: Partial<typeof ProductSchema.Encoded> = {}) => ({
  ...base,
  description: '',
  id,
  images: [],
  name,
  parameters: [],
  sku: `P-${id}`,
  slug: id,
  variants: [],
  ...fields,
});

const state = decodeState({
  ...catalogInput,
  homepageFeaturedProductIds: [],
  movements: [
    { at, delta: 40, id: 'm1', productId: 'vruty', reason: 'RECEIPT', variantId: 'v30' },
    { at, delta: 6, id: 'm2', productId: 'sada', reason: 'RECEIPT', variantId: 's1' },
  ],
  orders: [],
  products: [
    product('vruty', 'Vruty DIN 7997', {
      images: ['/vruty.jpg', '/vruty-2.jpg'],
      variants: [
        variant('v20', 'vrut M8 x 20', { imageSrc: '/vruty.jpg' }),
        variant('v30', 'vrut M8 x 30', {
          imageSrc: '/m8x30.jpg',
          minimumQuantity: 5,
          packageQuantity: 5,
          priceTiers: [
            { minimumQuantity: 5, priceExcludingVatMinor: 90, priceMinor: 109 },
            { minimumQuantity: 50, priceExcludingVatMinor: 80, priceMinor: 97 },
          ],
        }),
        variant('v30-off', 'vrut M8 x 30 vyřazený', { active: false }),
      ],
    }),
    product('sada', 'Sada šroubů', {
      description: 'Balení podle DIN  7997',
      variants: [withoutSku('s1', 'šroub M8 × 30', { packageQuantity: 10 })],
    }),
    product('zavitova-tyc', 'Závitová tyč', { currentPriceMinor: 250, images: ['/tyc.jpg'] }),
    product('hidden', 'Závitová tyč DIN 7997 M8x30', {
      published: false,
      variants: [variant('hidden', 'tyč M8 x 30')],
    }),
    // Every spelling of a standard, in a name, a description and a variant.
    product('sroub-93', 'Šroub 1 DIN 933', {
      variants: [variant('a', 'M8 DIN-EN-ISO 4017'), variant('b', 'M8 ČSN 02 1101')],
    }),
    product('sroub-931', 'Šroub 0 DIN 9331', { description: 'Náhrada za DIN–933, dineniso4017' }),
    product('en', 'Sestava EN-14399', { description: 'Podle DIN\u00A0933' }),
    product('off', 'Matice', { variants: [variant('only-off', 'matice zrušená', { active: false })] }),
    product('archive', 'Neaktivní závitová tyč', { active: false }),
  ],
});

/** What a storefront keeps of a match: the owner's own answer, without fields the memory leaves out. */
const offerOf = (offer: Extract<SearchMatch, { kind: 'single' }>['variant'], productImage: string | undefined) => [
  offer.id,
  offer.name,
  offer.sku,
  offer.availability,
  offer.stockOnHand,
  offer.grossPriceMinor,
  offer.priceMinor,
  offer.displayPriceExcludingVatMinor ?? null,
  offer.sourceUnit ?? offer.unit,
  offer.minimumQuantity ?? null,
  offer.packageQuantity ?? null,
  offer.orderQuantityMode ?? null,
  offer.imageSrc ?? productImage,
];
/** The same values from a memory row: everything but its folded text, up to its image. */
const rememberedOfferOf = (entry: StorefrontSuggestionVariant, productImage: string | undefined) => [
  ...entry.slice(0, 3),
  ...entry.slice(4, 13),
  entry[13] ?? productImage,
];
const searchedMatchOf = ({ gallery, searchMatch: match }: ProductRecord) => {
  if (match?.kind === 'single') {
    return { kind: match.kind, offer: offerOf(match.variant, gallery?.[0]) };
  }
  if (match === undefined || match.kind === 'multiple') {
    return match;
  }
  return match.onlyVariant === undefined
    ? { kind: match.kind }
    : { kind: match.kind, offer: offerOf(match.onlyVariant, gallery?.[0]) };
};

/** The storefront's search over its memory, by the rules of the storefront search in PostgreSQL. */
const searchMemory = (memory: readonly StorefrontSuggestion[], q: string) => {
  const search = readSearchQuery(q);
  const { literal, words } = search;
  const holds = (text: string) => holdsWords(text, words);
  const rankOf = searchRankOf(search);
  const rank = ({ nameKey, skuKey }: StorefrontSuggestion) =>
    rankOf(technicalSearchText(nameKey), technicalSearchText(skuKey));
  const matchOf = ({ product: { gallery }, text, variants }: StorefrontSuggestion) => {
    const remaining = words.filter((word) => !text.includes(word));
    const exact = variants.filter((entry) => foldSearchText(entry[2]) === literal);
    const partial =
      remaining.length === 0 ? [] : variants.filter((entry) => remaining.every((word) => entry[3].includes(word)));
    const matching = exact.length > 0 ? exact : partial;
    if (matching.length > 1) {
      return { count: matching.length, kind: 'multiple' };
    }
    const [single] = matching;
    if (single !== undefined) {
      return { kind: 'single', offer: rememberedOfferOf(single, gallery?.[0]) };
    }
    const kind = remaining.length === 0 ? 'product' : 'unattributed';
    const [only] = variants.length === 1 ? variants : [];
    return only === undefined ? { kind } : { kind, offer: rememberedOfferOf(only, gallery?.[0]) };
  };
  return memory
    .filter(({ text, variants }) => holds(text) || variants.some((entry) => holds(`${text} ${entry[3]}`)))
    .toSorted((left, right) => rank(left) - rank(right) || Number(right.hasPhoto) - Number(left.hasPhoto))
    .map((entry) => ({ match: matchOf(entry), product: entry.product }));
};

const storefrontAppId = StorefrontAppIdSchema.make('akros-storefront');
const readMemory = ({ db, scope }: MerchandiseFixture, market: CatalogMarketScope = NO_CATALOG_MARKET) =>
  storefrontSuggestions(db, scope, { market, query: { storefrontAppId } });

/** Asserts one query answers alike from the memory and from PostgreSQL; the ids it lists. */
const sameAnswer = (
  { db, scope }: MerchandiseFixture,
  memory: readonly StorefrontSuggestion[],
  q: string,
  market: CatalogMarketScope = NO_CATALOG_MARKET,
) =>
  Effect.gen(function* compareSearches() {
    const searched = yield* storefrontProducts(db, scope, { market, query: { fields: 'card', q, storefrontAppId } });
    const remembered = searchMemory(memory, q);
    expect(remembered.map((hit) => hit.product.id)).toEqual(searched.products.map(({ id }) => id));
    for (const [index, card] of searched.products.entries()) {
      const hit = remembered[index];
      expect({ match: hit?.match, q }).toEqual({ match: searchedMatchOf(card), q });
      const { gallery, priceTiers, ...shown } = hit?.product ?? {};
      expect(card).toMatchObject(shown);
      expect(gallery).toEqual((card.gallery ?? []).slice(0, 1));
      if ((card.variantSummary?.count ?? 0) > 0) {
        expect(priceTiers).toBeUndefined();
      } else {
        expect(priceTiers).toEqual(card.priceTiers);
      }
    }
    return remembered.map((hit) => String(hit.product.id));
  });

it.live('answers a header search as the storefront search does', () =>
  withMerchandise(state, (fixture) =>
    Effect.gen(function* equalSearches() {
      const memory = yield* readMemory(fixture);
      expect([memory.head.revision, memory.total]).toEqual([fixture.revision, 7]);
      expect(memory.nextOffset).toBeUndefined();
      // Unpublished and inactive products are not in the memory at all, nor is an inactive variant's text.
      expect(memory.suggestions.map((entry) => String(entry.product.id)).toSorted()).toEqual([
        'en',
        'off',
        'sada',
        'sroub-93',
        'sroub-931',
        'vruty',
        'zavitova-tyc',
      ]);
      expect(JSON.stringify(memory.suggestions)).not.toMatch(/vyřazený|zrušená/u);
      for (const [q, ids] of [
        ['DIN 7997', ['vruty', 'sada']],
        ['din7997 m8', ['vruty', 'sada']],
        ['M8x30', ['vruty', 'sada']],
        ['M8 × 30', ['vruty', 'sada']],
        ['SKU-v30', ['vruty']],
        ['P-sada-s1', ['sada']],
        ['P-zavitova-tyc', ['zavitova-tyc']],
        ['závitová', ['zavitova-tyc']],
        ['ZAVITOVA tyč', ['zavitova-tyc']],
        ['šroubů', ['sada']],
        // The very standard first, then those that only mention it or start with its number.
        ['din-933', ['sroub-93', 'sroub-931', 'en']],
        ['DIN933', ['sroub-93', 'sroub-931', 'en']],
        ['DIN – 933', ['sroub-93', 'sroub-931', 'en']],
        ['EN 14399', ['en']],
        ['EN14399', ['en']],
        ['ISO-4017', ['sroub-931', 'sroub-93']],
        ['din en iso 4017', ['sroub-931', 'sroub-93']],
        ['ČSN 021101', ['sroub-93']],
        ['csn-02-1101', ['sroub-93']],
        ['SKU-hidden', []],
        ['SKU-v30-off', []],
        ['vyřazený', []],
        ['SKU-only-off', []],
        ['neaktivní', []],
      ] as const) {
        expect([q, yield* sameAnswer(fixture, memory.suggestions, q)]).toEqual([q, ids]);
      }
    }),
  ),
);

/** The products a search finds once the AKROS e-shop keeps exactly these search rules. */
const foundWithRules = Effect.fn(function* foundWithRules(
  fixture: MerchandiseFixture,
  searchRules: SearchRules,
  q: string,
) {
  yield* fixture.db
    .update(catalogHeads)
    .set({ storefrontCatalogSettings: { [storefrontAppId]: { mainSourceProductsOnly: true, searchRules } } })
    .where(whereScope(catalogHeads, fixture.scope));
  const { suggestions } = yield* readMemory(fixture);
  return searchMemory(suggestions, q).map((hit) => String(hit.product.id));
});

it.live('finds by the saved search rules of the AKROS e-shop, and no longer once they are removed', () =>
  withMerchandise(state, (fixture) =>
    Effect.gen(function* ruledSearches() {
      const rules: SearchRules = [
        { from: 'vrtu', kind: 'ONE_WAY', to: 'vrut' },
        { kind: 'EQUIVALENT', terms: ['závitová tyč', 'svorník'] },
      ];
      expect(yield* foundWithRules(fixture, [], 'vrtu M8 × 30')).toEqual([]);
      expect(yield* foundWithRules(fixture, rules, 'vrtu M8 × 30')).toEqual(['vruty']);
      expect(yield* foundWithRules(fixture, rules, 'svornik')).toEqual(['zavitova-tyc']);
      expect(yield* foundWithRules(fixture, [], 'svornik')).toEqual([]);
    }),
  ),
);

const marketId = MarketIdSchema.make('50000000-0000-4000-8000-000000000001');
const decodeMarketCommand = Schema.decodeUnknownSync(Schema.Union(merchandiseMarketCommandSchemas));

it.live('holds the prices of the asked market and nothing for a market without an offer', () =>
  withMerchandise(state, (fixture) =>
    Effect.gen(function* marketMemory() {
      const { db, scope } = fixture;
      const unconfigured = catalogMarketScope(scope, yield* loadMarket(db, scope, marketId));
      expect(yield* readMemory(fixture, unconfigured)).toMatchObject({ suggestions: [], total: 0 });
      yield* db.transaction((transaction) =>
        applyMarketCommand(
          transaction,
          scope,
          decodeMarketCommand({
            _tag: 'ConfigureMarket',
            currency: 'EUR',
            exchangeRate: '0.5',
            marketCode: 'TEST-EU',
            marketId,
            offerMode: 'WHOLE_CATALOGUE',
            roundingMinor: 1,
          }),
          DateTime.makeUnsafe(at),
        ),
      );
      const market = catalogMarketScope(scope, yield* loadMarket(db, scope, marketId));
      const memory = yield* readMemory(fixture, market);
      for (const q of ['DIN 7997', 'M8x30', 'SKU-v20', 'závitová']) {
        expect((yield* sameAnswer(fixture, memory.suggestions, q, market)).length).toBeGreaterThan(0);
      }
      const vruty = memory.suggestions.find((entry) => entry.product.id === 'vruty');
      expect(vruty?.product.variantSummary?.minGrossPriceMinor).not.toEqual(Option.none());
    }),
  ),
);
