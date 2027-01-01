// The catalogue of the homepage section resolver (#2466) from stored products: which variants a domain and market offer,
// with the order minimum and the market price the storefront shows.
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { HomepageSectionContextSchema } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { HomepageSectionFiltersSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import { VariantIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ProductSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { merchandiseMarketCommandSchemas } from '../../shared/actions/apply-command.ts';
import { merchandiseCatalogue } from '../../src/services/homepage-sections/resolver/merchandise-catalogue.ts';
import { applyMarketCommand } from '../../src/services/market-commands.ts';
import { at, catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';

const marketId = MarketIdSchema.make('6a000000-0000-4000-8000-0000000000a1');
const context = Schema.decodeUnknownSync(HomepageSectionContextSchema)({
  customer: { kind: 'guest' },
  domain: 'akros-storefront',
  marketId,
});
const filters = Schema.decodeUnknownSync(HomepageSectionFiltersSchema);
const configureMarket = Schema.decodeUnknownSync(Schema.Union(merchandiseMarketCommandSchemas))({
  _tag: 'ConfigureMarket',
  currency: 'EUR',
  exchangeRate: '0.5',
  marketCode: 'TEST-EU',
  marketId,
  offerMode: 'WHOLE_CATALOGUE',
  roundingMinor: 1,
});

const [base] = catalogInput.products;
const product = (id: string, fields: Partial<typeof ProductSchema.Encoded>) => ({
  ...base,
  categoryId: 'other',
  categoryPathIds: ['other'],
  id,
  images: [],
  isRecommended: false,
  name: id,
  parameters: [],
  sku: `P-${id}`,
  slug: id,
  variants: [],
  ...fields,
});
const size = (value: string) => [{ label: 'Délka', unit: 'mm', value }];
const state = decodeState({
  ...catalogInput,
  homepageFeaturedProductIds: [],
  movements: [],
  orders: [],
  products: [
    product('vruty', {
      brand: 'Bossard',
      categoryId: 'c',
      categoryPathIds: ['c', 'r'],
      parameters: [{ label: 'Materiál', unit: '', value: 'nerez' }],
      variants: [
        {
          attributes: '',
          id: 'v20',
          minimumQuantity: 15,
          name: '20 mm',
          originalPriceMinor: 2000,
          packageQuantity: 10,
          parameters: size('20'),
          priceMinor: 1000,
          sku: 'SKU-v20',
        },
        { active: false, attributes: '', id: 'v30', name: '30 mm', priceMinor: 1000, sku: 'SKU-v30' },
      ],
    }),
    product('sada', { currentPriceMinor: 2000, isNew: true }),
    product('skryty', { published: false }),
  ],
});

const offered = (variants: readonly { readonly productSlug?: string; readonly variantCode: string }[]) =>
  Object.fromEntries(variants.map(({ productSlug, variantCode }) => [variantCode, productSlug ?? 'not offered']));

it.live('reads the variants a domain and market offer, and knows the ones they do not', () =>
  withMerchandise(state, ({ db, scope }) =>
    Effect.gen(function* catalogueReads() {
      const ids = ['v20', 'v30', 'sada', 'skryty', 'gone'].map((id) => VariantIdSchema.make(id));
      const unknownMarket = yield* merchandiseCatalogue(db, scope, context);
      expect(yield* unknownMarket.candidates({}, 0, { by: 'newest' })).toMatchObject({ variants: [] });
      expect(offered(yield* unknownMarket.byIds(ids))).toMatchObject({ 'P-sada': 'not offered' });

      yield* db.transaction((transaction) =>
        applyMarketCommand(transaction, scope, configureMarket, DateTime.makeUnsafe(at)),
      );
      const catalogue = yield* merchandiseCatalogue(db, scope, context);
      const known = yield* catalogue.byIds(ids);
      expect(offered(known)).toEqual({
        'P-sada': 'sada',
        'P-skryty': 'not offered',
        'SKU-v20': 'vruty',
        'SKU-v30': 'not offered',
      });
      expect(known.find(({ variantCode }) => variantCode === 'SKU-v20')).toMatchObject({
        brand: 'Bossard',
        inheritedParameters: [{ label: 'Materiál', unit: '', value: 'nerez' }],
        minimumOrderableQuantity: 20,
        parameters: size('20'),
        shopPrice: { currency: 'EUR', grossMinor: 605, netMinor: 500, unit: 'ks' },
        variant: { productId: 'vruty', variantId: 'v20' },
        variantName: '20 mm',
      });
      expect(known.find(({ variantCode }) => variantCode === 'P-sada')).toMatchObject({
        flags: ['new'],
        shopPrice: { currency: 'EUR', grossMinor: 1210, netMinor: 1000 },
        variant: { productId: 'sada', variantId: 'sada' },
      });

      for (const [asked, codes] of [
        [{}, ['SKU-v20', 'P-sada']],
        [{ categoryIds: ['r'] }, ['SKU-v20']],
        [{ brands: ['Bossard', 'Jiná'] }, ['SKU-v20']],
        [{ flags: ['new', 'sale'] }, ['P-sada']],
        [{ brands: ['Bossard'], flags: ['new'] }, []],
        [{ onSale: true }, ['SKU-v20']],
        [{ parameters: [{ label: 'Délka', unit: 'mm', values: ['10', '20'] }] }, ['SKU-v20']],
        [{ parameters: [{ label: 'Délka', unit: 'mm', values: ['10'] }] }, []],
        [{ priceRange: { currency: 'EUR', minimumGrossMinor: 606 } }, ['P-sada']],
        [{ priceRange: { currency: 'EUR', maximumGrossMinor: 605 } }, ['SKU-v20']],
      ] as const) {
        const page = yield* catalogue.candidates(filters(asked), 0, { by: 'newest' });
        expect({ asked, codes: page.variants.map(({ variantCode }) => variantCode) }).toEqual({ asked, codes });
        expect(page.nextOffset).toBeUndefined();
      }
      const sold = {
        by: 'bestselling',
        variantIds: ['gone', 'sada', 'v20'].map((id) => VariantIdSchema.make(id)),
      } as const;
      for (const [order, codes] of [
        [{ by: 'price-asc' }, ['SKU-v20', 'P-sada']],
        [{ by: 'price-desc' }, ['P-sada', 'SKU-v20']],
        [{ by: 'discount-desc' }, ['SKU-v20', 'P-sada']],
        [sold, ['P-sada', 'SKU-v20']],
        [{ ...sold, variantIds: sold.variantIds.slice(2) }, ['SKU-v20']],
      ] as const) {
        const page = yield* catalogue.candidates({}, 0, order);
        expect({ codes: page.variants.map(({ variantCode }) => variantCode), order }).toEqual({ codes, order });
      }
      expect((yield* catalogue.candidates({}, 0, { by: 'random' })).variants).toHaveLength(2);
      expect(yield* catalogue.priceRange({ currency: 'CZK', minimumGrossMinor: 1000 })).toEqual(
        Option.some({ currency: 'EUR', minimumGrossMinor: 500 }),
      );
      expect(yield* catalogue.priceRange({ currency: 'PLN', minimumGrossMinor: 1000 })).toEqual(Option.none());
    }),
  ),
);
