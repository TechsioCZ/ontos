// PostgreSQL fixture for merchandise storage tests: an admin (RLS-bypassing) Drizzle database, a fresh random
// tenant + legal entity per test, the given state written with `replaceSnapshot`, and every row of that scope
// deleted again when the test's scope closes.
import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { Context, Effect, Layer, Schema } from 'effect';

import { layerTestDatabase } from '../../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseStateSchema } from '../../../shared/apis/records.ts';
import type { MerchandiseState } from '../../../shared/apis/records.ts';
import {
  abandonedSubmissions,
  customerCarts,
  catalogHeads,
  categories,
  homepageSections,
  marketProductOffers,
  marketSettings,
  merchandiseRelations,
  orders,
  priceTiers,
  productVariants,
  products,
  stockMovements,
  storefrontFeeds,
  withdrawals,
} from '../../../src/database/schema.ts';
import { replaceSnapshot, whereScope } from '../../../src/services/merchandise-store.ts';
import { shownGrossOf } from '../../../shared/domain/unit-price.ts';
import { realVariantsOf } from '../../../src/services/stock-levels.ts';
import type { StoreScope } from '../../../src/services/merchandise-store.ts';
import { CompanyTaxRatesSchema } from '../../../src/services/tax-rates.ts';
import { TEST_COMPANY_TAX_RATES, TEST_PRICING, TEST_RATES } from '../../support/tax-fixtures.ts';

export type MerchandiseTestDatabase = TestDatabaseFromClient<typeof merchandiseRelations>;
const MerchandiseDatabase = Context.Service<MerchandiseTestDatabase>('MerchandiseTests.Database');

export interface MerchandiseFixture {
  readonly db: MerchandiseTestDatabase;
  readonly revision: number;
  readonly scope: StoreScope;
}

export const decodeState = Schema.decodeUnknownSync(MerchandiseStateSchema);
export const encodeState = Schema.encodeSync(MerchandiseStateSchema);

const deleteScope = (db: MerchandiseTestDatabase, scope: StoreScope) =>
  db.transaction((transaction) =>
    Effect.gen(function* deleteMerchandiseScope() {
      yield* transaction.delete(marketProductOffers).where(whereScope(marketProductOffers, scope));
      yield* transaction.delete(marketSettings).where(whereScope(marketSettings, scope));
      yield* transaction.delete(priceTiers).where(whereScope(priceTiers, scope));
      yield* transaction.delete(productVariants).where(whereScope(productVariants, scope));
      yield* transaction.delete(products).where(whereScope(products, scope));
      yield* transaction.delete(stockMovements).where(whereScope(stockMovements, scope));
      yield* transaction.delete(withdrawals).where(whereScope(withdrawals, scope));
      yield* transaction.delete(orders).where(whereScope(orders, scope));
      yield* transaction.delete(abandonedSubmissions).where(whereScope(abandonedSubmissions, scope));
      yield* transaction.delete(customerCarts).where(whereScope(customerCarts, scope));
      yield* transaction.delete(storefrontFeeds).where(whereScope(storefrontFeeds, scope));
      yield* transaction.delete(categories).where(whereScope(categories, scope));
      yield* transaction.delete(homepageSections).where(whereScope(homepageSections, scope));
      yield* transaction.delete(catalogHeads).where(whereScope(catalogHeads, scope));
    }),
  );

/** Runs `run` against `state` stored in a fresh company scope; the scope's rows are removed afterwards. */
export const withMerchandise = <A, E>(
  state: MerchandiseState,
  run: (fixture: MerchandiseFixture) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* merchandiseFixture() {
      const connections = yield* loadDatabaseConnectionPair();
      const services = yield* Layer.build(
        layerTestDatabase(MerchandiseDatabase, {
          connectionString: connections.admin.connectionString,
          poolOptions: { maxConnections: 2 },
          relations: merchandiseRelations,
        }),
      );
      const db = Context.get(services, MerchandiseDatabase);
      const scope: StoreScope = { legalEntityId: randomUUID(), tenantId: randomUUID() };
      yield* Effect.addFinalizer(() => deleteScope(db, scope).pipe(Effect.orDie));
      // The company synced with Tax's Czech baseline, as every selling company is before its catalog is read.
      const revision = yield* db.transaction((transaction) => replaceSnapshot(transaction, scope, state, TEST_PRICING));
      const taxRates = yield* Schema.encodeEffect(CompanyTaxRatesSchema)(TEST_COMPANY_TAX_RATES);
      yield* db.update(catalogHeads).set({ taxRates }).where(whereScope(catalogHeads, scope));
      return yield* run({ db, revision, scope });
    }),
  );

export const at = '2026-10-19T08:00:00.000Z';

const STANDARD = 'cz.vat.standard';
const base = {
  active: true,
  createdAt: at,
  lowStockThreshold: 0,
  priceHistory: [],
  taxClassificationCode: STANDARD,
  unit: 'ks',
  updatedAt: at,
};

/** Encoded catalog used by the storefront read tests (two categories, four products, two storefront orders). */
export const catalogInput = {
  categories: [
    {
      description: 'Krátký popis',
      hasChildren: true,
      heading: 'Šrouby',
      history: [],
      id: 'r',
      imageAlt: 'Šrouby',
      imageSrc: '',
      longDescription: 'Dlouhý popis kořene',
      name: 'Šrouby',
      parentId: null,
      position: 0,
      slug: 'srouby',
    },
    {
      description: '',
      hasChildren: false,
      heading: 'Metrické',
      history: [],
      id: 'c',
      imageAlt: 'Metrické',
      imageSrc: '',
      longDescription: 'Dlouhý popis',
      name: 'Metrické',
      parentId: 'r',
      position: 1,
      slug: 'metricke',
    },
  ],
  homepageFeaturedProductIds: ['p3'],
  movements: [{ at, delta: 5, id: 'receipt', productId: 'p1', reason: 'RECEIPT', variantId: 'v1' }],
  // Lines as this release writes them, with the classification of their rate. A rate-only line is the release
  // before's shape: the expand step's trigger classifies it on write, so it would not read back as written.
  orders: [
    {
      channel: 'STOREFRONT',
      clientRequestId: 'secret-request-1',
      createdAt: at,
      id: 'o1',
      lines: [
        {
          productId: 'p1',
          productName: 'P1',
          quantity: 1,
          sku: 'P1',
          taxClassificationCode: STANDARD,
          unitPriceMinor: 100,
          vatRate: 21,
        },
      ],
      number: 'OBJ-2026-0001',
      partyId: 'storefront-guest',
      status: 'NEW',
      totalMinor: 100,
      totalVatMinor: 17,
      updatedAt: at,
    },
    {
      channel: 'STOREFRONT',
      clientRequestId: 'secret-request-2',
      createdAt: at,
      demoCleanup: {
        actor: {
          principalId: '20000000-0000-4000-8000-000000000002',
          tenantId: '20000000-0000-4000-8000-000000000001',
        },
        at,
        reason: 'Ukázka skončila',
      },
      id: 'o2',
      lines: [
        {
          productId: 'p1',
          productName: 'P1',
          quantity: 1,
          sku: 'P1',
          taxClassificationCode: STANDARD,
          unitPriceMinor: 100,
          vatRate: 21,
        },
      ],
      number: 'OBJ-2026-0002',
      partyId: 'storefront-guest',
      status: 'NEW',
      totalMinor: 100,
      totalVatMinor: 17,
      updatedAt: at,
    },
  ],
  products: [
    {
      ...base,
      category: 'Šrouby',
      categoryId: 'c',
      categoryPathIds: ['c', 'r'],
      currentPriceMinor: 100,
      description: 'První odstavec\n\nDruhý odstavec',
      id: 'p1',
      images: ['/a.jpg', '/b.jpg'],
      isRecommended: true,
      name: 'Šroub zinkovaný',
      parameters: [{ label: 'Materiál', unit: '', value: 'nerez A2' }],
      sku: 'P1',
      variants: [{ attributes: '', id: 'v1', name: 'M8 × 20', priceMinor: 100, sku: 'P1-M8' }],
    },
    {
      ...base,
      category: 'Podložky',
      categoryId: 'x',
      currentPriceMinor: 50,
      id: 'p2',
      isSale: true,
      lowStockThreshold: 1,
      name: 'Podložka',
      sku: 'P2',
    },
    {
      ...base,
      category: 'Matice',
      categoryId: 'r',
      categoryPathIds: ['r'],
      currentPriceMinor: 30,
      featuredPosition: 1,
      id: 'p3',
      lowStockThreshold: 1,
      name: 'Matice',
      sku: 'P3',
    },
    {
      ...base,
      category: 'Šrouby',
      currentPriceMinor: 10,
      id: 'p4',
      lowStockThreshold: 1,
      name: 'Skrytý výrobek',
      published: false,
      sku: 'P4',
    },
  ],
};

export const catalogState = decodeState(catalogInput);

/**
 * The catalog as Merchandise stores it today: every priced product and variant carries the gross entered with its
 * price (at the Czech baseline rates). Legacy rows without one are covered where that is the point of the test.
 */
export const withStoredGross = (state: MerchandiseState): MerchandiseState => ({
  ...state,
  products: state.products.map((product) => {
    const rate = TEST_RATES[product.taxClassificationCode];
    const variants = product.variants?.map((variant) => {
      const gross = variant.priceMinor === undefined ? undefined : shownGrossOf(variant, variant.priceMinor, rate);
      return gross === undefined ? variant : { ...variant, grossPriceMinor: gross };
    });
    const gross =
      realVariantsOf(product).length > 0 ? undefined : shownGrossOf(product, product.currentPriceMinor, rate);
    const priced = gross === undefined ? product : { ...product, grossPriceMinor: gross };
    return variants === undefined ? priced : { ...priced, variants };
  }),
});
