// Prices stored without their gross, as stage holds some (2 variants without one; 1,766 variants and many products
// whose gross is unrelated to their net), filled on PostgreSQL by the backfill a read or a write runs:
// - a variant or product with no gross in its column nor its document gets one at the rate its classification sells
//   at now; a held product (BOOK-IT, 10 %) gets its held rate, its variants too;
// - a stored gross is never touched, however unrelated to its net, nor one only its document carries;
// - a tiered price without a stored gross (the AKROS shape) is filled with what its record shows (`shownGrossOf`), and
//   one the shared function leaves without a price keeps an empty column, which the probe does not report.
import { NodeCrypto } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { randomUUID } from 'node:crypto';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { grossUnitPriceMinor } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  catalogHeads,
  merchandiseRelations,
  priceTiers,
  productVariants,
  products,
  stockMovements,
} from '../../src/database/schema.ts';
import {
  loadProducts,
  missingGrossPricesExist,
  replaceSnapshot,
  storeMissingGrossPrices,
  whereScope,
} from '../../src/services/merchandise-store.ts';
import { toProductRecord } from '../../src/services/stock-levels.ts';
import { TEST_PRICING, TEST_RATES } from '../support/tax-fixtures.ts';
import { at, decodeState } from './support/merchandise-database.ts';

type AdminDb = Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof merchandiseRelations>>>;

/** The stored gross column of one product of `company`. */
const productGrossOf = (
  admin: AdminDb,
  company: { readonly legalEntityId: string; readonly tenantId: string },
  id: string,
) =>
  admin
    .select({ gross: products.grossPriceMinor })
    .from(products)
    .where(and(whereScope(products, company), eq(products.id, id)))
    .pipe(Effect.map(([row]) => row?.gross));

/** Rows and index entries the open transaction has read from the three catalogue tables so far. */
const readSoFar = (transaction: Pick<AdminDb, 'execute'>) =>
  transaction
    .execute<{ readonly total: number }>(
      sql`with tables(id) as (values (${'demo_merchandise.product_variants'}::regclass::oid),
          (${'demo_merchandise.price_tiers'}::regclass::oid), (${'demo_merchandise.products'}::regclass::oid)),
        relations(id) as (select id from tables
          union all select indexrelid from pg_index join tables on indrelid = tables.id)
        select sum(pg_stat_get_xact_tuples_returned(id))::integer as total from relations`,
      'objects',
    )
    .pipe(Effect.map(([row]) => row?.total ?? Number.NaN));

const base = {
  active: true,
  category: 'Katalog',
  createdAt: at,
  lowStockThreshold: 0,
  priceHistory: [],
  unit: 'ks',
  updatedAt: at,
};

/** A stage-shaped catalog: variants whose gross is unrelated to their net, and prices without any gross. */
const state = decodeState({
  categories: [],
  movements: [],
  orders: [],
  products: [
    {
      ...base,
      currentPriceMinor: 100,
      id: 'variants',
      name: 'Varianty',
      sku: 'VARIANTS',
      taxClassificationCode: 'cz.vat.standard',
      variants: [
        // Stage: gross and net simply unrelated (1,001,643 minor units apart at worst).
        { attributes: '', grossPriceMinor: 1_001_743, id: 'unrelated', name: 'Nesouvisí', priceMinor: 100, sku: 'V1' },
        { attributes: '', id: 'missing', name: 'Bez ceny s DPH', priceMinor: 200, sku: 'V2' },
        {
          attributes: '',
          grossPriceMinor: 777,
          id: 'document-only',
          name: 'Jen v dokumentu',
          priceMinor: 300,
          sku: 'V3',
        },
      ],
    },
    {
      ...base,
      currentPriceMinor: 50,
      id: 'plain',
      name: 'Bez ceny s DPH',
      sku: 'PLAIN',
      taxClassificationCode: 'cz.vat.standard',
    },
    {
      ...base,
      currentPriceMinor: 49_000,
      id: 'held',
      name: 'BOOK-IT',
      sku: 'BOOK-IT',
      taxClassificationCode: 'cz.vat.reduced',
    },
    {
      ...base,
      currentPriceMinor: 1000,
      id: 'held-variants',
      name: 'BOOK-IT s variantami',
      sku: 'BOOK-IT-V',
      taxClassificationCode: 'cz.vat.reduced',
      variants: [{ attributes: '', id: 'held-missing', name: 'Roční', priceMinor: 1000, sku: 'BOOK-IT-Y' }],
    },
  ],
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'a missing gross is entered at its rate, a held product at its held rate, a stored one is never touched',
    () =>
      Effect.scoped(
        Effect.gen(function* missingGrossVariants() {
          const connections = yield* loadDatabaseConnectionPair();
          const admin = yield* makeTestDatabaseFromClient(
            yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 }),
            merchandiseRelations,
          );
          const company = { legalEntityId: randomUUID(), tenantId: randomUUID() };
          yield* Effect.addFinalizer(() =>
            Effect.all(
              [priceTiers, productVariants, stockMovements, products, catalogHeads].map((table) =>
                admin.delete(table).where(whereScope(table, company)),
              ),
              { concurrency: 1 },
            ).pipe(Effect.orDie),
          );
          yield* admin.transaction((tx) => replaceSnapshot(tx, company, state, TEST_PRICING));
          // As stage stores them: no gross in the column nor the document for these, only the document for one variant.
          const clearVariant = (id: string) =>
            admin
              .update(productVariants)
              .set({ grossPriceMinor: null })
              .where(and(whereScope(productVariants, company), eq(productVariants.variantId, id)));
          yield* clearVariant('missing');
          yield* clearVariant('document-only');
          yield* clearVariant('held-missing');
          for (const id of ['plain', 'held', 'variants']) {
            yield* admin
              .update(products)
              .set({ grossPriceMinor: null })
              .where(and(whereScope(products, company), eq(products.id, id)));
          }
          const variantGross = (id: string) =>
            admin
              .select({ gross: productVariants.grossPriceMinor })
              .from(productVariants)
              .where(and(whereScope(productVariants, company), eq(productVariants.variantId, id)))
              .pipe(Effect.map(([row]) => row?.gross));
          const productGross = (id: string) => productGrossOf(admin, company, id);
          const held = { held: 10, 'held-variants': 10 };

          expect(yield* missingGrossPricesExist(admin, company, TEST_RATES, held)).toBe(true);
          const filled = yield* storeMissingGrossPrices(admin, company, TEST_RATES, held);
          expect(filled).toBe(5);
          expect(yield* missingGrossPricesExist(admin, company, TEST_RATES, held)).toBe(false);
          // Entered at the classification's rate now (21 %) …
          expect(yield* variantGross('missing')).toBe(grossUnitPriceMinor(200, 21));
          expect(yield* productGross('plain')).toBe(grossUnitPriceMinor(50, 21));
          // … a held product at its held 10 %, its variant too, never at today's 12 %.
          expect(yield* productGross('held')).toBe(grossUnitPriceMinor(49_000, 10));
          expect(yield* variantGross('held-missing')).toBe(grossUnitPriceMinor(1000, 10));
          // A product with variants takes the lowest gross its variants have, one just entered included.
          expect(yield* productGross('variants')).toBe(grossUnitPriceMinor(200, 21));
          // A stored gross, however unrelated to its net, stays; one only the document carries is left to the document.
          expect(yield* variantGross('unrelated')).toBe(1_001_743);
          expect(yield* variantGross('document-only')).toBeNull();
          // Running again fills nothing: the backfill is idempotent.
          expect(yield* storeMissingGrossPrices(admin, company, TEST_RATES, held)).toBe(0);
        }),
      ),
  );

  /** Net 1000 at 21 %: the base tier as AKROS imports it (1210), and a discount break from 10 (net 900, 1089). */
  const BASE_TIER = { minimumQuantity: 1, priceExcludingVatMinor: 1000, priceMinor: 1210 };
  const DISCOUNT_TIER = { minimumQuantity: 10, priceExcludingVatMinor: 900, priceMinor: 1089 };

  /** Tiered prices with no stored gross anywhere, as AKROS stores them (no `withStoredGross`). */
  const tieredState = decodeState({
    categories: [],
    movements: [],
    orders: [],
    products: [
      {
        ...base,
        currentPriceMinor: 1000,
        id: 'akros',
        minimumQuantity: 0.5,
        name: 'Šroub od 0,5',
        priceTiers: [BASE_TIER],
        sku: 'AKROS',
        taxClassificationCode: 'cz.vat.standard',
      },
      {
        ...base,
        currentPriceMinor: 1000,
        id: 'discount-only',
        name: 'Jen množstevní cena',
        priceTiers: [DISCOUNT_TIER],
        sku: 'DISCOUNT',
        taxClassificationCode: 'cz.vat.standard',
      },
      {
        ...base,
        currentPriceMinor: 1000,
        id: 'discount-variants',
        name: 'Varianta jen s množstevní cenou',
        sku: 'DISCOUNT-V',
        taxClassificationCode: 'cz.vat.standard',
        variants: [
          {
            attributes: '',
            id: 'discount-variant',
            name: 'M8',
            priceMinor: 1000,
            priceTiers: [DISCOUNT_TIER],
            sku: 'D-M8',
          },
        ],
      },
    ],
  });

  suite.effect('a tiered price without a stored gross shows its tiers, and one without a base keeps no price', () =>
    Effect.scoped(
      Effect.gen(function* tieredWithoutGross() {
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeTestDatabaseFromClient(
          yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 }),
          merchandiseRelations,
        );
        const company = { legalEntityId: randomUUID(), tenantId: randomUUID() };
        yield* Effect.addFinalizer(() =>
          Effect.all(
            [priceTiers, productVariants, stockMovements, products, catalogHeads].map((table) =>
              admin.delete(table).where(whereScope(table, company)),
            ),
            { concurrency: 1 },
          ).pipe(Effect.orDie),
        );
        yield* admin.transaction((tx) => replaceSnapshot(tx, company, tieredState, TEST_PRICING));
        const productGross = (id: string) => productGrossOf(admin, company, id);
        const variantGross = admin
          .select({ gross: productVariants.grossPriceMinor })
          .from(productVariants)
          .where(and(whereScope(productVariants, company), eq(productVariants.variantId, 'discount-variant')))
          .pipe(Effect.map(([row]) => row?.gross));
        // The columns cards, summaries, sorting and price filters read: the base tier's price, or no price at all.
        expect(yield* productGross('akros')).toBe(1210);
        expect(yield* productGross('discount-only')).toBeNull();
        expect(yield* productGross('discount-variants')).toBeNull();
        expect(yield* variantGross).toBeNull();
        // Nothing to fill: an empty column of a tiered price is its "no price", never net plus VAT.
        expect(yield* missingGrossPricesExist(admin, company, TEST_RATES, {})).toBe(false);
        expect(yield* storeMissingGrossPrices(admin, company, TEST_RATES, {})).toBe(0);
        expect(yield* productGross('discount-only')).toBeNull();
        expect(yield* variantGross).toBeNull();
        // A tiered price whose column was dropped gets back exactly what its record shows (its base tier, 1210), never
        // its net plus VAT, and the probe is quiet again afterwards.
        yield* admin
          .update(products)
          .set({ grossPriceMinor: null })
          .where(and(whereScope(products, company), eq(products.id, 'akros')));
        expect(yield* missingGrossPricesExist(admin, company, TEST_RATES, {})).toBe(true);
        expect(yield* storeMissingGrossPrices(admin, company, TEST_RATES, {})).toBe(1);
        expect(yield* productGross('akros')).toBe(1210);
        expect(yield* missingGrossPricesExist(admin, company, TEST_RATES, {})).toBe(false);
        // Read back, no gross is taken from a column as if it had been entered; the record shows the tiers' price.
        const loaded = yield* loadProducts(admin, company, undefined, { variants: true });
        const shown = Object.fromEntries(
          loaded.map(({ product, stock }) => {
            expect([product.id, product.grossPriceMinor]).toEqual([product.id, undefined]);
            const record = toProductRecord(product, stock, TEST_RATES, {});
            return [product.id, record.grossPriceMinor ?? null];
          }),
        );
        expect(shown).toEqual({ akros: 1210, 'discount-only': null, 'discount-variants': null });
      }),
    ),
  );

  suite.effect('a large catalogue is not read to find the few prices without a gross', () =>
    Effect.scoped(
      Effect.gen(function* largeCatalogue() {
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeTestDatabaseFromClient(
          yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 }),
          merchandiseRelations,
        );
        const company = { legalEntityId: randomUUID(), tenantId: randomUUID() };
        yield* Effect.addFinalizer(() =>
          Effect.all(
            [priceTiers, productVariants, stockMovements, products, catalogHeads].map((table) =>
              admin.delete(table).where(whereScope(table, company)),
            ),
            { concurrency: 1 },
          ).pipe(Effect.orDie),
        );
        yield* admin.transaction((tx) => replaceSnapshot(tx, company, tieredState, TEST_PRICING));
        // As many variants as AKROS sells, each priced with its gross and one tier; none of them is a candidate.
        yield* admin.execute(sql`insert into ${productVariants}
          (tenant_id, legal_entity_id, product_id, position, variant_id, active, document, gross_price_minor, name,
            price_minor, sku, stock_on_hand, unit)
          select ${company.tenantId}::uuid, ${company.legalEntityId}::uuid, 'filler-' || (n % 1289), n, 'v-' || n, true,
            '{}'::jsonb, 1210, 'v', 1000, 'FILLER-' || n, 0, 'ks'
          from generate_series(1, 19000) n`);
        yield* admin.execute(sql`insert into ${priceTiers}
          (tenant_id, legal_entity_id, product_id, variant_position, position, minimum_quantity,
            price_excluding_vat_minor, price_minor)
          select ${company.tenantId}::uuid, ${company.legalEntityId}::uuid, 'filler-' || (n % 1289), n, 0, 1, 1000, 1210
          from generate_series(1, 19000) n`);
        yield* admin.execute(sql`analyze ${productVariants}, ${priceTiers}, ${products}`);
        const rowsRead = yield* admin.transaction((tx) =>
          Effect.gen(function* countedProbe() {
            const before = yield* readSoFar(tx);
            // The tiered prices without a base stay candidates for ever: every branch is asked about them.
            expect(yield* missingGrossPricesExist(tx, company, TEST_RATES, { 'discount-only': 10 })).toBe(false);
            return (yield* readSoFar(tx)) - before;
          }),
        );
        expect(rowsRead).toBeGreaterThan(0);
        expect(rowsRead).toBeLessThan(500);
      }),
    ),
  );
});
