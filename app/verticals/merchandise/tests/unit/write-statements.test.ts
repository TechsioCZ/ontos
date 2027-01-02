// How many statements a company write costs while it holds the company's head row, and which of them read every
// product. Real Drizzle SQL against a scripted connection; the PostgreSQL suites prove the values it writes.
import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';
import { SQL, getColumns, is } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { loadModule, parseSync } from 'libpg-query';
import { assert, expect, it } from 'effect-rstest';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  MerchandiseCommandPayloadSchema,
  MerchandiseCommandSchema,
  SOURCE_UPSERT_GROUP_PRODUCTS,
  SOURCE_UPSERT_GROUP_VARIANTS,
} from '../../shared/actions/apply-command.ts';
import { PLAYGROUND_COMPANY, PLAYGROUND_TENANT } from '../../shared/domain/playground-catalog-bootstrap.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  EMPTY_CATALOG_HEAD,
  encodeChange,
  encodeNextChange,
  loadWorkingSet,
  lockUnchangedHead,
  missingGrossPricesExist,
  persistChange,
  productRowsOf,
  productSearchText,
} from '../../src/services/merchandise-store.ts';
import { productVariants } from '../../src/database/schema.ts';
import { stockLevelsOf } from '../../src/services/stock-levels.ts';
import { handleApplyCommand } from '../../src/actions/command-execution.ts';
import {
  evolveMerchandiseState,
  persistenceService,
  planSourceImport,
  workingSetRequestOf,
} from '../../src/services/persistence.service.ts';
import type { SourceImportPlan } from '../../src/services/persistence.service.ts';
import { CompanyTaxRatesSchema } from '../../src/services/tax-rates.ts';
import type { CompanyTaxRates } from '../../src/services/tax-rates.ts';
import { TEST_COMPANY_TAX_RATES, TEST_FETCHED_TAX, TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

const scope = {
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
};
const actor = { principalId: '20000000-0000-4000-8000-000000000002', tenantId: scope.tenantId };
const now = DateTime.makeUnsafe('2026-11-20T10:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };

/** A database that records every statement, each checked by PostgreSQL's own parser, and answers from `rowsOf`. */
const recording = Effect.fn('WriteStatementsTest.recording')(function* recording(
  rowsOf: (text: string) => readonly object[] = () => [],
) {
  yield* Effect.promise(() => loadModule());
  const statements: string[] = [];
  const db = yield* makeTestDatabase((text) =>
    Effect.sync(() => {
      parseSync(text);
      statements.push(text);
      return rowsOf(text);
    }),
  );
  return { db, statements };
});

const apply = (state: MerchandiseState, input: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(input), {
    actor,
    now,
    resourceId,
    tax: TEST_TAX,
  });

const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-1',
  erpCode: 'ERP-1',
  lifecycle: 'ACTIVE',
  localized: { en: { name: 'Screw' } },
  name: 'Šroub',
  sourceRecordId: 'product:erpId:ERP-1',
  sourceUpdatedAt: '2026-11-20T10:00:00Z',
  variants: [{ catalogVariantId: 'variant-1', priceNetMinor: 10_000, sku: 'ERP-V1', stockOnHand: 7 }],
} as const satisfies typeof MerchandiseCommandSchema.Encoded;
const erpProduct = (code: string) => ({
  ...source,
  catalogProductId: `catalog-${code}`,
  erpCode: code,
  sourceRecordId: `product:erpId:${code}`,
  variants: [{ ...source.variants[0], catalogVariantId: `variant-${code}`, sku: `${code}-V` }],
});
type ErpProduct = Extract<typeof MerchandiseCommandSchema.Encoded, { readonly _tag: 'UpsertSourceProduct' }>;
const groupOf = (first: ErpProduct, ...rest: readonly ErpProduct[]) =>
  ({
    _tag: 'UpsertSourceProducts',
    products: [first, ...rest],
  }) as const satisfies typeof MerchandiseCommandSchema.Encoded;
const native = (sku: string) =>
  ({
    _tag: 'CreateProduct',
    active: true,
    category: 'Import',
    lowStockThreshold: 0,
    name: sku,
    priceMinor: 1000,
    sku,
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
  }) as const satisfies typeof MerchandiseCommandSchema.Encoded;

/** The working-set statements of one source import while the company stores `stored`. */
const importStatements = Effect.fn('WriteStatementsTest.importStatements')(function* importStatements(
  stored: Product | undefined,
  input: typeof MerchandiseCommandSchema.Encoded,
) {
  const rows =
    stored === undefined
      ? []
      : [(yield* productRowsOf(scope, stored, stockLevelsOf([], stored.id), TEST_RATES, {})).row].map(
          ({ document, grossPriceMinor, id, stockOnHand }) => [
            // Drizzle reads its rows by position.
            document,
            grossPriceMinor,
            id,
            stockOnHand,
          ],
        );
  const { db, statements } = yield* recording((text) =>
    text.includes('from "demo_merchandise"."products"') && !text.includes('jsonb_each') ? rows : [],
  );
  const command = yield* Schema.decodeEffect(MerchandiseCommandSchema)(input);
  if (!Predicate.isTagged(command, 'UpsertSourceProduct')) {
    return yield* Effect.die('This fixture only imports a source product');
  }
  yield* loadWorkingSet(db, scope, EMPTY_CATALOG_HEAD, workingSetRequestOf(command, 'import'));
  return { all: statements, slugScans: statements.filter((text) => text.includes('jsonb_each')) };
});

it.live('a source import searches every product for a slug only when it mints one', () =>
  Effect.gen(function* slugScans() {
    const [stored] = (yield* apply(empty, source, 'first')).state.products;
    expect(stored?.localized?.en?.slug).toBe('screw');

    // The same record again, a new price, and a new name of a stored language: the stored slugs stay.
    for (const [variant] of [[{}], [{ priceNetMinor: 20_000 }]]) {
      const unchanged = yield* importStatements(stored, {
        ...source,
        localized: { en: { name: 'Renamed screw' } },
        name: 'Přejmenovaný šroub',
        variants: [{ ...source.variants[0], ...variant }],
      });
      expect(unchanged.slugScans).toEqual([]);
    }
    // A native product holding the SKU is linked, never given a slug.
    const [held] = (yield* apply(empty, native('ERP-V1'), 'native')).state.products;
    expect((yield* importStatements(held, source)).slugScans).toEqual([]);

    // A new row, and a language named for the first time, still look for a free slug.
    expect((yield* importStatements(undefined, source)).slugScans).toHaveLength(1);
    const named = yield* importStatements(stored, { ...source, localized: { sk: { name: 'Skrutka' } } });
    expect(named.slugScans).toHaveLength(1);
  }),
);

it.live('one statement tells that no price lacks its gross', () =>
  Effect.gen(function* grossProbe() {
    const quiet = yield* recording(() => [[false, false]]);
    expect(yield* missingGrossPricesExist(quiet.db, scope, TEST_RATES, { held: 10 })).toBe(false);
    expect(quiet.statements).toHaveLength(1);
    // Asked under the company lock by every write. Only the four questions themselves are EXISTS: one about a candidate
    // PostgreSQL could answer by reading all the company's variants, as it could a list of them.
    expect(quiet.statements[0]).not.toMatch(/ in \(select/iu);
    expect(quiet.statements[0]?.match(/exists \(/giu)).toHaveLength(4);

    const missing = yield* recording(() => [[false, true]]);
    expect(yield* missingGrossPricesExist(missing.db, scope, TEST_RATES)).toBe(true);
    expect(missing.statements).toHaveLength(1);
  }),
);

it.live('rewrites any number of products, and moves the stock of any number, in one statement per table', () =>
  Effect.gen(function* setBased() {
    let state = empty;
    for (const sku of ['A', 'B', 'C']) {
      ({ state } = yield* apply(state, native(sku), sku));
    }
    const stock = new Map(state.products.map(({ id }) => [id, { total: 0, variants: new Map<string, number>() }]));
    const created = yield* recording();
    yield* persistChange(
      created.db,
      scope,
      { revision: 0, state: empty, stock: new Map() },
      state,
      now,
      TEST_RATES,
      {},
    );
    expect(
      created.statements.filter((text) => text.startsWith('insert into "demo_merchandise"."products"')),
    ).toHaveLength(1);

    let moved = state;
    for (const { id } of state.products) {
      ({ state: moved } = yield* apply(
        moved,
        { _tag: 'RecordStockMovement', delta: 5, productId: id, reason: 'RECEIPT' },
        `receipt-${id}`,
      ));
    }
    const receipts = yield* recording();
    yield* persistChange(receipts.db, scope, { revision: 1, state, stock }, moved, now, TEST_RATES, {});
    const updates = receipts.statements.filter((text) => text.startsWith('update "demo_merchandise"."products"'));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain('"demo_merchandise"."products"."id" = next.id');
  }),
);

/** The table a statement names first, with what it does to it. */
const stepOf = (text: string) => {
  // Not a read: the function records the serving release, once in the life of a process.
  if (text.includes('record_tax_classification_live')) {
    return 'record release';
  }
  const table = /"demo_merchandise"\."(?<table>\w+)"/u.exec(text)?.groups?.['table'] ?? 'other';
  return `${text.split(' ')[0]?.toLowerCase() ?? ''} ${table}`;
};
/** What one import of `input` writes over the stored `state`: its statements by step, and their parameters. */
const rewrite = Effect.fn('WriteStatementsTest.rewrite')(function* rewrite(
  state: MerchandiseState,
  input: typeof MerchandiseCommandSchema.Encoded,
  unstoredVariant?: string,
) {
  yield* Effect.promise(() => loadModule());
  const written = new Map<string, unknown[]>();
  const steps: string[] = [];
  const db = yield* makeTestDatabase((text, params) =>
    Effect.sync(() => {
      parseSync(text);
      const step = stepOf(text);
      steps.push(step);
      written.set(step, [...(written.get(step) ?? []), ...params]);
      return [];
    }),
  );
  const stock = new Map(
    state.products.map(({ id }) => {
      const { total, variants } = stockLevelsOf(state.movements, id);
      return [id, { total, variants: new Map([...variants].filter(([variantId]) => variantId !== unstoredVariant)) }];
    }),
  );
  const after = (yield* apply(state, input, 'restocked')).state;
  yield* persistChange(db, scope, { revision: 7, state, stock }, after, now, TEST_RATES, {});
  const catalogSteps = steps.filter((step) => /products|product_variants|price_tiers|stock_movements/u.test(step));
  return { after, catalogSteps, written };
});
const tieredVariant = (index: number, stockOnHand: number, priceNetMinor = 10_000 + index) => ({
  catalogVariantId: `variant-${String(index)}`,
  priceNetMinor,
  priceTiers: [{ minimumQuantity: 2, priceNetMinor: 9000 }],
  sku: `ERP-V-${String(index)}`,
  stockOnHand,
});
const tiered = (stockOf: (index: number) => number, priceOf?: (index: number) => number) => ({
  ...source,
  variants: Array.from({ length: SOURCE_UPSERT_GROUP_VARIANTS }, (_, index) =>
    tieredVariant(index, stockOf(index), priceOf?.(index)),
  ),
});
const observed = (observedAt: string) => ({
  ...source,
  variants: [0, 1].map((index) => ({ ...tieredVariant(index, 7), stockObservations: { main: observedAt } })),
});
const NEIGHBOUR = { catalogProductId: 'catalog-2', erpCode: 'ERP-2', sourceRecordId: 'product:erpId:ERP-2' } as const;
const inStock = () => 7;
const moreStock = () => 909;
const RESTOCKED = ['insert stock_movements', 'update products', 'update product_variants'];
const REWRITTEN = [
  'insert stock_movements',
  'delete price_tiers',
  'delete product_variants',
  'insert products',
  'insert product_variants',
  'insert price_tiers',
];

it.live('an import of nothing but stock writes only the stock of the variants it changed', () =>
  Effect.gen(function* sourceStockOnly() {
    const { state } = yield* apply(empty, tiered(inStock), 'first');
    const restocked = tiered((index) => (index < 2 ? 9 : 7));
    const { after, catalogSteps, written } = yield* rewrite(state, restocked);
    expect(catalogSteps).toEqual(RESTOCKED);
    // Each changed variant with its own balance, and no other one.
    expect(
      written.get('update product_variants')?.filter((value) => String(value).startsWith('symmy-variant')),
    ).toEqual(['symmy-variant-0', 'symmy-variant-1']);
    expect(written.get('update product_variants')?.filter((value) => value === 9)).toHaveLength(2);
    expect(written.get('insert stock_movements')?.filter((value) => /^restocked:\d+$/u.test(String(value)))).toEqual([
      'restocked:0',
      'restocked:1',
    ]);
    const [product] = after.products;
    assert.ok(product);
    const { row } = yield* productRowsOf(scope, product, stockLevelsOf(after.movements, product.id), TEST_RATES, {});
    // The document keeps all it has and takes what the import stated.
    const patch = written.get('update products')?.find((value) => String(value).includes('symmyStock'));
    const document = JSON.parse(String(patch));
    expect(Object.keys(document).toSorted()).toEqual(['symmyStock', 'updatedAt', 'vatRate']);
    expect(row.document).toMatchObject(document);
    expect(written.get('update products')).toEqual(
      expect.arrayContaining([product.id, row.availability, row.stockOnHand, row.stockValueMinor]),
    );
    expect((yield* apply(after, restocked, 'replayed')).state).toBe(after);
  }),
);

it.live('an import that only confirms the stock at a later time touches no variant', () =>
  Effect.gen(function* confirmedStock() {
    const { state } = yield* apply(empty, observed('2026-11-20T08:00:00Z'), 'first');
    const { catalogSteps } = yield* rewrite(state, observed('2026-11-20T09:00:00Z'));
    expect(catalogSteps).toEqual(['update products']);
  }),
);

it.live('an import of stock with any other change rewrites the product whole', () =>
  Effect.gen(function* mixedChange() {
    const { state } = yield* apply(empty, tiered(inStock), 'first');
    const restocked = tiered(moreStock);
    for (const input of [
      tiered(moreStock, (index) => (index === 0 ? 20_000 : 10_000 + index)),
      { ...restocked, name: 'Jiný šroub' },
      {
        ...restocked,
        variants: restocked.variants.map((variant) => ({
          ...variant,
          priceTiers: [{ minimumQuantity: 5, priceNetMinor: 8000 }],
        })),
      },
    ]) {
      const { catalogSteps, written } = yield* rewrite(state, input);
      expect(catalogSteps).toEqual(REWRITTEN);
      expect(written.get('insert product_variants')?.filter((value) => value === 909)).toHaveLength(
        SOURCE_UPSERT_GROUP_VARIANTS,
      );
    }
    // A variant kept in its product's document has no row to take the stock: the rewrite gives it one.
    expect((yield* rewrite(state, restocked, 'symmy-variant-1')).catalogSteps).toEqual(REWRITTEN);
  }),
);

it.live('a rewritten product deletes variant rows only when it has some', () =>
  Effect.gen(function* variantRows() {
    const { state } = yield* apply(empty, source, 'first');
    expect((yield* rewrite(state, { ...source, name: 'Jiný šroub' })).catalogSteps).toEqual(['insert products']);

    // A product that loses its variants loses their rows, also beside one that never had any.
    const { state: both } = yield* apply(state, { ...observed('2026-11-20T08:00:00Z'), ...NEIGHBOUR }, 'second');
    const after = {
      ...both,
      products: both.products.map(({ variants: _variants, ...product }) => ({ ...product, name: 'Bez variant' })),
    };
    const { db, statements } = yield* recording();
    const stock = new Map(both.products.map(({ id }) => [id, stockLevelsOf(both.movements, id)] as const));
    yield* persistChange(db, scope, { revision: 7, state: both, stock }, after, now, TEST_RATES, {});
    const [deleted, ...others] = statements.filter((text) => stepOf(text) === 'delete product_variants');
    expect(others).toEqual([]);
    // The company and the one product with variants.
    expect(deleted?.match(/\$\d+/gu)).toHaveLength(3);
  }),
);

const restockedProduct = (code: string) => ({
  ...erpProduct(code),
  variants: erpProduct(code).variants.map((variant) => ({ ...variant, stockOnHand: 9 })),
});

type ProductRows = Effect.Success<ReturnType<typeof productRowsOf>>;
interface StoredTables {
  readonly price_tiers: readonly ProductRows['tiers'][number][];
  readonly product_variants: readonly ProductRows['variants'][number][];
  readonly products: readonly ProductRows['row'][];
}
const storedTables = Effect.fn('WriteStatementsTest.storedTables')(function* storedTables(state: MerchandiseState) {
  const rows = yield* Effect.forEach(
    state.products,
    (product) => productRowsOf(scope, product, stockLevelsOf(state.movements, product.id), TEST_RATES, {}),
    { concurrency: 1 },
  );
  return {
    price_tiers: rows.flatMap(({ tiers }) => tiers),
    product_variants: rows.flatMap(({ variants }) => variants),
    products: rows.map(({ row }) => row),
  } satisfies StoredTables;
});
/** The rows a working set reads with the statement `text`, their columns in the order Drizzle takes them. */
const readRowsOf = (text: string, tables: StoredTables): readonly (readonly unknown[])[] | undefined => {
  if (!text.startsWith('select')) {
    return undefined;
  }
  if (text.includes(' from "demo_merchandise"."product_variants"')) {
    const whole = text.includes('"unit"');
    return tables.product_variants.map((row) => [
      row.document,
      row.grossPriceMinor,
      row.position,
      row.productId,
      row.stockOnHand,
      row.variantId,
      ...(whole ? [row.active, row.name, row.priceMinor, row.sku, row.unit] : []),
    ]);
  }
  if (text.includes(' from "demo_merchandise"."price_tiers"')) {
    return tables.price_tiers.map((row) => [
      row.minimumQuantity,
      row.position,
      row.priceExcludingVatMinor,
      row.priceMinor,
      row.productId,
      row.variantPosition,
    ]);
  }
  return text.includes(' from "demo_merchandise"."products"')
    ? tables.products.map((row) => [row.document, row.grossPriceMinor, row.id, row.stockOnHand])
    : undefined;
};
/** What an import of `input` writes over `state` as it is read from its rows, which `drift` may have changed. */
const rewriteStored = Effect.fn('WriteStatementsTest.rewriteStored')(function* rewriteStored(
  state: MerchandiseState,
  inputs: readonly (typeof MerchandiseCommandSchema.Encoded)[],
  drift: (tables: StoredTables) => StoredTables = (tables) => tables,
  productRows = true,
) {
  yield* Effect.promise(() => loadModule());
  const tables = drift(yield* storedTables(state));
  const written = new Map<string, unknown[]>();
  const steps: string[] = [];
  const texts = new Map<string, string>();
  const db = yield* makeTestDatabase((text, params) =>
    Effect.sync(() => {
      parseSync(text);
      const read = readRowsOf(text, tables);
      if (read !== undefined) {
        return read;
      }
      const step = stepOf(text);
      steps.push(step);
      texts.set(step, text);
      written.set(step, [...(written.get(step) ?? []), ...params]);
      return [];
    }),
  );
  const head = { ...EMPTY_CATALOG_HEAD, revision: 7 };
  const loaded = yield* loadWorkingSet(db, scope, head, {
    productIds: state.products.map(({ id }) => id),
    productRows,
  });
  const working = { ...loaded, state: { ...loaded.state, movements: state.movements } };
  const after = yield* Effect.reduce(
    inputs,
    () => working.state,
    (reached, input, index) =>
      apply(reached, input, `rewritten-${String(index)}`).pipe(Effect.map((change) => change.state)),
  );
  yield* persistChange(db, scope, working, after, now, TEST_RATES, {});
  return {
    after,
    catalogSteps: steps.filter((step) => /products|product_variants|price_tiers|stock_movements/u.test(step)),
    texts,
    written,
  };
});
const VARIANTS_REWRITTEN = ['delete product_variants', 'insert products', 'insert product_variants'];
const TIERS_REWRITTEN = ['delete price_tiers', 'insert products', 'insert price_tiers'];
const few = (change: (index: number) => object = () => ({})): ErpProduct => ({
  ...source,
  variants: [0, 1, 2].map((index) => ({ ...tieredVariant(index, 7), ...change(index) })),
});

it.live('a rewritten product keeps the variant and price-tier rows that already are what it would write', () =>
  Effect.gen(function* keptRows() {
    const { state } = yield* apply(empty, few(), 'first');
    for (const [input, steps] of [
      [{ ...few(), description: 'Nový popis', name: 'Jiný šroub' }, ['insert products']],
      // One variant's name: every variant is written again, and no price tier.
      [few((index) => (index === 1 ? { name: 'Jiná' } : {})), VARIANTS_REWRITTEN],
      [few((index) => (index === 1 ? { priceNetMinor: 20_000 } : {})), VARIANTS_REWRITTEN],
      [
        { ...few((index) => (index === 1 ? { stockOnHand: 9 } : {})), name: 'Jiný šroub' },
        ['insert stock_movements', ...VARIANTS_REWRITTEN],
      ],
      // A price for two and more is no part of the variant's own row.
      [
        few((index) => (index === 1 ? { priceTiers: [{ minimumQuantity: 2, priceNetMinor: 8000 }] } : {})),
        TIERS_REWRITTEN,
      ],
      [
        { ...few(), variants: [...few().variants, tieredVariant(3, 7)] },
        ['insert stock_movements', ...TIERS_REWRITTEN.slice(0, 1), ...VARIANTS_REWRITTEN, ...TIERS_REWRITTEN.slice(2)],
      ],
    ] as const) {
      expect((yield* rewriteStored(state, [input])).catalogSteps).toEqual(steps);
    }
  }),
);

/** The stored rows with the first variant's changed. */
const variantDrift = (change: Partial<StoredTables['product_variants'][number]>) => (tables: StoredTables) => ({
  ...tables,
  product_variants: tables.product_variants.map((row, index) => (index === 0 ? { ...row, ...change } : row)),
});
/** The stored rows with a price tier of a variant the product does not have. */
const withStrayTier = (tables: StoredTables) => ({
  ...tables,
  price_tiers: [
    ...tables.price_tiers,
    ...tables.price_tiers.slice(0, 1).map((tier) => ({ ...tier, variantPosition: 9 })),
  ],
});

/** An edit of the shop's own product. */
const nativeEdit = (unit: 'ks' | 'm') =>
  ({
    _tag: 'UpdateNativeProduct',
    expectedUpdatedAt: '2026-11-20T10:00:00Z',
    id: 'native-1',
    patch: { lowStockThreshold: 3, unit },
  }) as const satisfies typeof MerchandiseCommandSchema.Encoded;

it.live('variants that take their unit from the product are written again when it changes', () =>
  Effect.gen(function* productUnit() {
    const { state } = yield* apply(empty, few(), 'first');
    const id = ProductIdSchema.make('native-1');
    const shopOwned: MerchandiseState = {
      ...state,
      movements: state.movements.map((movement) => ({ ...movement, productId: id })),
      products: state.products.map((product) => ({ ...product, id })),
    };
    expect((yield* rewriteStored(shopOwned, [nativeEdit('ks')])).catalogSteps).toEqual(['insert products']);
    expect((yield* rewriteStored(shopOwned, [nativeEdit('m')])).catalogSteps).toEqual(VARIANTS_REWRITTEN);
  }),
);

/** The stored rows with every price tier one place further. */
const withMovedTiers = (tables: StoredTables) => ({
  ...tables,
  price_tiers: tables.price_tiers.map((tier) => ({ ...tier, position: tier.position + 1 })),
});

it.live('a stored variant row that differs in any column from what would be written is written again', () =>
  Effect.gen(function* driftedVariants() {
    const { state } = yield* apply(empty, few(), 'first');
    const renamed = { ...few(), name: 'Jiný šroub' };
    for (const change of [
      { active: false },
      { document: { attributes: '', name: 'Starší vydání' } },
      // Priced at another rate, or not priced yet.
      { grossPriceMinor: 1 },
      { grossPriceMinor: null },
      { name: 'Ručně změněná' },
      { priceMinor: 1 },
      { priceMinor: null },
      { sku: 'JINE-SKU' },
      { sku: null },
      // Finer than a quantity the shop keeps.
      { stockOnHand: 7 + 1e-7 },
      { unit: 'm' },
      { variantId: null },
      // Without stock to lose, only the id tells it apart.
      { stockOnHand: 0, variantId: null },
    ]) {
      const drift = variantDrift(change);
      const { catalogSteps, written } = yield* rewriteStored(state, [renamed], drift);
      expect(catalogSteps).toEqual(VARIANTS_REWRITTEN);
      // The repair is the one of a product written whole, as every import wrote it before.
      const whole = yield* rewriteStored(state, [renamed], drift, false);
      for (const step of VARIANTS_REWRITTEN) {
        expect(written.get(step)).toEqual(whole.written.get(step));
      }
    }
    // Every other command reads no more than before and writes its product whole.
    expect((yield* rewriteStored(state, [renamed], undefined, false)).catalogSteps).toEqual([
      ...TIERS_REWRITTEN.slice(0, 1),
      ...VARIANTS_REWRITTEN,
      ...TIERS_REWRITTEN.slice(2),
    ]);
  }),
);

it.live('a stored price tier that differs from what would be written is written again', () =>
  Effect.gen(function* driftedTiers() {
    const { state } = yield* apply(empty, few(), 'first');
    const renamed = { ...few(), name: 'Jiný šroub' };
    expect((yield* rewriteStored(state, [renamed])).catalogSteps).toEqual(['insert products']);
    expect((yield* rewriteStored(state, [renamed], withStrayTier)).catalogSteps).toEqual(TIERS_REWRITTEN);
    // The document of a variant repeats no tier: its rows are the only source, so what they hold is its price.
    expect((yield* rewriteStored(state, [renamed], withMovedTiers)).catalogSteps).toEqual(TIERS_REWRITTEN);
  }),
);

it.live('an edit of a product alone renews every search text that reads it', () =>
  Effect.gen(function* searchTexts() {
    const { state } = yield* apply(empty, { ...few(), name: 'Šroub DIN 933' }, 'first');
    const { product_variants: before } = yield* storedTables(state);
    const standard = {
      ...few(),
      description: 'Podle EN ISO 4017',
      localized: { en: { name: 'Bolt DIN 934' } },
      name: 'Šroub DIN 934',
    };
    const edited = yield* rewriteStored(state, [standard]);
    expect(edited.catalogSteps).toEqual(['insert products']);
    const [product] = edited.after.products;
    assert.ok(product);
    // The folded text of the product, its variants' names included, is a column the import writes.
    const values = edited.written.get('insert products') ?? [];
    const searchText = productSearchText(product);
    expect(searchText).toContain('din 934');
    expect(searchText).toContain('erp-v-2');
    expect(values).toContain(searchText);
    expect(values.map(String).join(' ')).toContain('"description":"Podle EN ISO 4017"');
    // PostgreSQL generates the product's other text from the document and SKU, which the stored row takes as well.
    const conflict = edited.texts.get('insert products')?.split(' do update set ')[1];
    for (const column of ['document', 'search_text', 'sku']) {
      expect(conflict).toContain(`"${column}" = excluded."${column}"`);
    }
    // A kept variant row is the row a whole rewrite would give it, so the text generated from it is the same too.
    expect((yield* storedTables(edited.after)).product_variants).toEqual(before);
    const generated = getColumns(productVariants).storefrontText.generated?.as;
    assert.ok(is(generated, SQL));
    const read = new PgDialect().sqlToQuery(generated).sql;
    expect(new Set(read.match(/"[^"]+"/gu))).toEqual(
      new Set(['"demo_merchandise"', '"storefront_search_text"', '"document"']),
    );

    // A variant's new name is in the text of its product as well as in its own row.
    const named = yield* rewriteStored(state, [
      { ...few((index) => (index === 1 ? { name: 'Matice DIN 985' } : {})), name: 'Šroub DIN 933' },
    ]);
    expect(named.catalogSteps).toEqual(VARIANTS_REWRITTEN);
    expect(named.written.get('insert products')?.some((value) => String(value).includes('matice din 985'))).toBe(true);
  }),
);

it.live('one import keeps the rows of one product and writes those of another', () =>
  Effect.gen(function* keptBesideRewritten() {
    const neighbour = (change?: (index: number) => object): ErpProduct => ({
      ...few(),
      ...NEIGHBOUR,
      variants: few(change).variants.map((variant) => ({
        ...variant,
        catalogVariantId: `second-${variant.catalogVariantId}`,
        sku: `SECOND-${variant.sku}`,
      })),
    });
    let { state } = yield* apply(empty, few(), 'first');
    ({ state } = yield* apply(state, neighbour(), 'second'));
    const { catalogSteps, written } = yield* rewriteStored(state, [
      { ...few(), name: 'Jiný šroub' },
      neighbour((index) => (index === 1 ? { name: 'Jiná' } : {})),
    ]);
    expect(catalogSteps).toEqual(VARIANTS_REWRITTEN);
    const named = (step: string) =>
      new Set(written.get(step)?.filter((value) => String(value).startsWith('symmy-catalog-')));
    expect(named('insert products')).toEqual(new Set(['symmy-catalog-1', 'symmy-catalog-2']));
    for (const step of ['delete product_variants', 'insert product_variants']) {
      expect(named(step)).toEqual(new Set(['symmy-catalog-2']));
    }
  }),
);

it.live('each step of a group judges a restock as the whole change does', () =>
  Effect.gen(function* groupedRestock() {
    let state = empty;
    for (const code of ['A', 'B', 'C']) {
      ({ state } = yield* apply(state, erpProduct(code), code));
    }
    const working = {
      revision: 7,
      state,
      stock: new Map(state.products.map(({ id }) => [id, stockLevelsOf(state.movements, id)] as const)),
    };
    let previous: Parameters<typeof encodeNextChange>[2] = { state };
    for (const [index, step] of [
      restockedProduct('A'),
      restockedProduct('B'),
      { ...restockedProduct('C'), name: 'Jiný šroub' },
      // The second product again, no longer a mere restock.
      { ...restockedProduct('B'), name: 'Jiný šroub' },
    ].entries()) {
      const after = (yield* apply(previous.state, step, `step-${String(index)}`)).state;
      const encoded = yield* encodeNextChange(scope, working, previous, after, TEST_RATES, {});
      const whole = yield* encodeChange(scope, working, after, TEST_RATES, {});
      expect(encoded.changes.restocked).toEqual(whole.changes.restocked);
      previous = { encoded, state: after };
    }
    expect(previous.encoded?.changes.restocked).toEqual(new Set(['symmy-catalog-A']));
  }),
);

it.live('a featured product takes new stock like any other', () =>
  Effect.gen(function* featuredProduct() {
    const { state } = yield* apply(empty, tiered(inStock), 'first');
    const featured = {
      ...state,
      products: state.products.map((product) => ({ ...product, featuredPosition: Option.some(2) })),
    };
    expect((yield* rewrite(featured, tiered(moreStock))).catalogSteps).toEqual(RESTOCKED);
  }),
);

it.live('one import can restock a product and rewrite another', () =>
  Effect.gen(function* restockedBesideRepriced() {
    let state = empty;
    for (const code of ['A', 'B']) {
      ({ state } = yield* apply(state, erpProduct(code), code));
    }
    const restocked = {
      ...erpProduct('A'),
      variants: erpProduct('A').variants.map((variant) => ({ ...variant, stockOnHand: 9 })),
    };
    const repriced = {
      ...erpProduct('B'),
      variants: erpProduct('B').variants.map((variant) => ({ ...variant, priceNetMinor: 20_000 })),
    };
    const { state: next } = yield* apply(state, restocked, 'restocked');
    const after = (yield* apply(next, repriced, 'repriced')).state;
    const stock = new Map(state.products.map(({ id }) => [id, stockLevelsOf(state.movements, id)] as const));
    const { db, statements } = yield* recording();
    yield* persistChange(db, scope, { revision: 7, state, stock }, after, now, TEST_RATES, {});
    const steps = statements.map(stepOf);
    expect(steps.filter((step) => step === 'insert products')).toHaveLength(1);
    expect(steps.filter((step) => step === 'update products')).toHaveLength(1);
  }),
);

const writes = (steps: readonly string[]) => steps.filter((step) => !step.startsWith('select '));
const unused = () => Effect.die('A source import records nothing of its own');
/** Staff writers that keep the id of every record written. */
const recordingStaffWriters = (staffWrites: string[]): CoreSearchStaffWriters['Service'] => ({
  forTransaction: () =>
    Effect.succeed({
      alias: unused,
      changeEpoch: unused,
      write: ({ resourceId }) =>
        Effect.sync(() => {
          staffWrites.push(resourceId);
          return { applied: true };
        }),
    }),
});
/** A source import of the company that stores `stored`, with or without the plan its Action makes before the lock. */
const runImport = Effect.fn('WriteStatementsTest.runImport')(function* runImport(
  stored: Product | readonly Product[] | undefined,
  input: typeof MerchandiseCommandSchema.Encoded,
  options: {
    readonly expectedRevision?: number;
    readonly planned: boolean;
    readonly rowVersionUnderLock?: string;
    /** Whether the import also writes its staff search entries; `staffWrites` then names them. */
    readonly staff?: boolean;
    /** The stored rows of the source prices the shop took, in the order of their columns. */
    readonly taken?: readonly (readonly unknown[])[];
    /** The VAT rates the head row stores; none by default, so the import stores Tax's answer. */
    readonly taxRates?: CompanyTaxRates;
  },
) {
  yield* Effect.promise(() => loadModule());
  const statements: string[] = [];
  const taxRates =
    options.taxRates === undefined ? null : yield* Schema.encodeEffect(CompanyTaxRatesSchema)(options.taxRates);
  let changedNothingShown = false;
  const movementParams: unknown[] = [];
  const productParams: unknown[] = [];
  const takenParams: unknown[] = [];
  const staffWrites: string[] = [];
  let rowVersion = '100';
  const storedProducts = stored === undefined ? [] : [stored].flat();
  const productRow = yield* Effect.forEach(
    storedProducts,
    (product) =>
      productRowsOf(scope, product, stockLevelsOf([], product.id), TEST_RATES, {}).pipe(
        Effect.map(({ row: { document, grossPriceMinor, id, stockOnHand } }) => [
          document,
          grossPriceMinor,
          id,
          stockOnHand,
        ]),
      ),
    { concurrency: 1 },
  );
  const answers = (text: string): readonly object[] => {
    if (text.includes('set_config')) {
      return [{ legal_entity_id: scope.legalEntityId, role: 'ontos_runtime', tenant_id: scope.tenantId }];
    }
    if (text.startsWith('update "demo_merchandise"."catalog_heads"')) {
      return [[8]];
    }
    if (text.includes('from "demo_merchandise"."catalog_heads"')) {
      // The confirmation reads the row version alone.
      return text.startsWith('select "demo_merchandise"."catalog_heads".xmin')
        ? [[rowVersion]]
        : [[null, null, [], 7, {}, taxRates, ...(text.includes('xmin') ? [rowVersion] : [])]];
    }
    if (text.startsWith('select') && text.includes('from "demo_merchandise"."source_price_observations"')) {
      return options.taken ?? [];
    }
    if (text.includes('from "demo_merchandise"."products"') && text.includes('"document"')) {
      return text.includes('jsonb_each') ? [] : productRow;
    }
    return text.includes('exists (') ? [[false, false]] : [];
  };
  const operation: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:write-statements:run:1',
      authMethod: 'system',
      ...actor,
    })),
    correlationId: 'write-statements',
    legalEntityId: scope.legalEntityId,
  };
  const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
    command: input,
    expectedRevision: options.expectedRevision ?? 7,
  });
  const db = yield* makeTestDatabase((text, params) =>
    Effect.sync(() => {
      statements.push(text);
      if (text.startsWith('insert into "demo_merchandise"."stock_movements"')) {
        movementParams.push(...params);
      }
      if (text.startsWith('insert into "demo_merchandise"."products"')) {
        productParams.push(...params);
      }
      if (text.startsWith('insert into "demo_merchandise"."source_price_observations"')) {
        takenParams.push(...params);
      }
      return answers(text);
    }),
  );
  return yield* db.transaction((raw) =>
    Effect.gen(function* invocation() {
      const transaction = yield* installOperationalScope(raw, operation, defineDatabaseIdentityEnrollment([]));
      const prepared = {
        actionInvocationId: 'import',
        payload,
        tax: { fetched: TEST_FETCHED_TAX, refused: false },
      };
      let plan: SourceImportPlan | undefined;
      if (options.planned) {
        plan = Option.getOrThrow(yield* planSourceImport({ select: transaction.select }, operation, prepared));
      }
      const before = statements.filter((text) => text.includes('demo_merchandise')).map(stepOf);
      statements.length = 0;
      rowVersion = options.rowVersionUnderLock ?? rowVersion;
      const confirmed = plan === undefined || (yield* lockUnchangedHead(transaction, scope, plan.rowVersion));
      const persistence = yield* persistenceService(transaction, {
        // A plan whose catalog moved is dropped, and the whole import runs in the same transaction.
        prepared: plan === undefined || !confirmed ? prepared : { ...prepared, plan },
        scope: operation,
      });
      const outcome = yield* handleApplyCommand(payload, {
        actionInvocationId: 'import',
        addDomainEvent: unused,
        addOutboxMessage: unused,
        changedNothingShown: Effect.sync(() => {
          changedNothingShown = true;
        }),
        compositionRevision: 'write-statements',
        recordAuditEvidence: unused,
        recordDataAccess: unused,
        scope: operation,
        services: options.staff === true ? persistence : { ...persistence, writeStaffEntries: () => Effect.void },
      }).pipe(Effect.provideService(CoreSearchStaffWriters, recordingStaffWriters(staffWrites)), Effect.result);
      return {
        before,
        changedNothingShown,
        confirmed,
        movementParams,
        outcome,
        productParams,
        staffWrites,
        takenParams,
        under: statements.map(stepOf),
      };
    }),
  );
});

it.live('plans playground imports only on a verified existing head and leaves bootstrap to its owner', () =>
  Effect.gen(function* playgroundPlanning() {
    const operation: OperationalScope = {
      ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authContextRef: 'job:write-statements:run:1',
        authMethod: 'system',
        principalId: actor.principalId,
        tenantId: PLAYGROUND_TENANT,
      })),
      correlationId: 'playground-planning',
      legalEntityId: PLAYGROUND_COMPANY,
    };
    const prepared = {
      actionInvocationId: 'import',
      payload: yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({ command: source, expectedRevision: 7 }),
      tax: { fetched: TEST_FETCHED_TAX, refused: false },
    };
    const plan = Effect.fn('WriteStatementsTest.planPlayground')(function* plan(status?: 'IMPORTING' | 'VERIFIED') {
      const { db, statements } = yield* recording((text) => {
        if (text.includes('from "demo_merchandise"."catalog_heads"')) {
          return status === undefined ? [] : [[null, { status }, [], 7, {}, null, '123']];
        }
        return text.startsWith('select exists (') ? [[false, false]] : [];
      });
      const result = yield* planSourceImport(db, operation, prepared).pipe(Effect.result);
      expect(statements.every((text) => text.startsWith('select ') && !text.includes('for update'))).toBe(true);
      return result;
    });
    expect(Result.getSuccess(yield* plan())).toEqual(Option.some(Option.none()));
    expect(Result.isFailure(yield* plan('IMPORTING'))).toBe(true);
    const verified = Option.getOrThrow(Result.getOrThrow(yield* plan('VERIFIED')));
    expect(verified.rowVersion).toBe('123');
    expect(Result.isSuccess(verified.outcome)).toBe(true);
  }),
);

it.live('a planned source import reads nothing under the company lock but the version of the head it relied on', () =>
  Effect.gen(function* plannedImport() {
    const [stored] = (yield* apply(empty, source, 'first')).state.products;
    const repriced = { ...source, variants: [{ ...source.variants[0], priceNetMinor: 20_000 }] };
    for (const [product, command, statementsUnderLock] of [
      [undefined, source, [10, 6]],
      [stored, repriced, [11, 5]],
      [undefined, { _tag: 'ImportNativeRows', rows: [native('A'), native('B')] }, [7, 5]],
      // Four ERP products cost the company's lock as many statements as one.
      [undefined, groupOf(source, erpProduct('B'), erpProduct('C'), erpProduct('D')), [10, 6]],
    ] as const) {
      const direct = yield* runImport(product, command, { planned: false });
      const planned = yield* runImport(product, command, { planned: true });
      expect(planned.outcome).toEqual(direct.outcome);
      expect(Result.isSuccess(planned.outcome)).toBe(true);
      expect(planned.before.every((step) => step.startsWith('select ') || step.startsWith('with '))).toBe(true);
      expect(planned.under.filter((step) => step.startsWith('select '))).toEqual(['select catalog_heads']);
      // The writes and their order are those of an import that works everything out under the lock.
      expect(writes(planned.under)).toEqual(writes(direct.under));
      expect([direct.under.length, planned.under.length]).toEqual(statementsUnderLock);
    }
  }),
);

it.live(
  'an import whose catalog another write changed before the lock costs one statement more than one never planned',
  () =>
    Effect.gen(function* changedCatalog() {
      const direct = yield* runImport(undefined, source, { planned: false });
      const moved = yield* runImport(undefined, source, { planned: true, rowVersionUnderLock: '101' });
      expect(moved.confirmed).toBe(false);
      expect(moved.outcome).toEqual(direct.outcome);
      // It read the head's version and wrote nothing; from there on it is the import that works it all out here.
      expect(moved.under).toEqual(['select catalog_heads', ...direct.under]);
    }),
);

it.live('a refusal found before the lock is answered after the catalog it was found on is confirmed', () =>
  Effect.gen(function* plannedRefusal() {
    const rows = { _tag: 'ImportNativeRows', rows: [native('A')] } as const;
    const { confirmed, outcome, under } = yield* runImport(undefined, rows, { expectedRevision: 3, planned: true });
    expect(confirmed).toBe(true);
    expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({
      code: 'merchandise_revision_conflict',
    });
    expect(under).toEqual(['select catalog_heads']);
  }),
);

it.live('only a planned import that writes nothing leaves open pages as they are', () =>
  Effect.gen(function* repeatedCopy() {
    const [variant] = source.variants;
    const { stockOnHand: _stock, ...unstocked } = variant;
    const copy = { ...source, variants: [unstocked] };
    const [stored] = (yield* apply(empty, copy, 'first')).state.products;
    // Tax's stored answer is newer than the one the import prepared: nothing to store.
    const taxRates = { ...TEST_COMPANY_TAX_RATES, syncedAt: DateTime.makeUnsafe('2026-01-01T00:00:00Z') };
    const repeated = yield* runImport(stored, copy, { planned: true, taxRates });
    expect(Result.isSuccess(repeated.outcome) && repeated.outcome.success).toMatchObject({
      revision: 7,
      sourceUpsert: { outcome: 'UNCHANGED' },
    });
    expect(repeated.changedNothingShown).toBe(true);
    expect(writes(repeated.under)).toEqual([]);
    const repeatedGroup = yield* runImport(stored, groupOf(copy), { planned: true, taxRates });
    expect(Result.getOrThrow(repeatedGroup.outcome)).toMatchObject({ sourceUpserts: [{ outcome: 'UNCHANGED' }] });
    expect(repeatedGroup.changedNothingShown).toBe(true);
    expect(writes(repeatedGroup.under)).toEqual([]);

    const repriced = { ...copy, variants: [{ ...unstocked, priceNetMinor: 20_000 }] };
    for (const announced of [
      yield* runImport(stored, repriced, { planned: true, taxRates }),
      // One new product in a group is enough to announce it.
      yield* runImport(stored, groupOf(copy, erpProduct('B')), { planned: true, taxRates }),
      // Other rates, or the same ones confirmed again, are stored with an unchanged product.
      yield* runImport(stored, copy, { planned: true }),
      yield* runImport(stored, copy, { planned: true, taxRates: TEST_COMPANY_TAX_RATES }),
      // Without its plan an import may have written before it found the product unchanged.
      yield* runImport(stored, copy, { planned: false, taxRates }),
      yield* runImport(stored, copy, { planned: true, rowVersionUnderLock: '101', taxRates }),
    ]) {
      expect(Result.isSuccess(announced.outcome)).toBe(true);
      expect(announced.changedNothingShown).toBe(false);
    }
  }),
);

it.live(
  'a group answers each product, saves its neighbours when one fails, and writes nothing for an unchanged one',
  () =>
    Effect.gen(function* groupedProducts() {
      const [stored] = (yield* apply(empty, source, 'first')).state.products;
      const unstorable = { ...erpProduct('BAD'), name: 'nul\u0000' };
      const group = groupOf(source, erpProduct('B'), unstorable, erpProduct('C'));
      const answers = [
        { outcome: 'UNCHANGED', productId: 'symmy-catalog-1', sourceRecordId: 'product:erpId:ERP-1' },
        { outcome: 'CREATED', productId: 'symmy-catalog-B', sourceRecordId: 'product:erpId:B' },
        { outcome: 'FAILED', sourceRecordId: 'product:erpId:BAD' },
        { outcome: 'CREATED', productId: 'symmy-catalog-C', sourceRecordId: 'product:erpId:C' },
      ];
      // Planned, never planned, and planned on a catalog another write moved: the same answer.
      for (const options of [{ planned: true }, { planned: false }, { planned: true, rowVersionUnderLock: '101' }]) {
        const { movementParams, outcome } = yield* runImport(stored, group, options);
        expect(Result.getOrThrow(outcome)).toMatchObject({
          entityIds: ['symmy-catalog-B', 'symmy-catalog-C'],
          revision: 9,
          sourceUpserts: answers,
        });
        // Each product's stock movement has an id of its own.
        expect(movementParams).toEqual(expect.arrayContaining(['import-1:0', 'import-3:0']));
      }

      const nothing = yield* runImport(stored, groupOf(source, unstorable), { planned: true });
      expect(Result.getOrThrow(nothing.outcome)).toMatchObject({
        entityIds: [],
        sourceUpserts: [{ outcome: 'UNCHANGED' }, { outcome: 'FAILED' }],
      });
      // The fixture's first rates from Tax are all that is stored.
      expect(new Set(writes(nothing.under))).toEqual(new Set(['update catalog_heads']));
    }),
);

it.live('a planned import writes the staff entry only of a product whose name, codes or state it changes', () =>
  Effect.gen(function* staffEntries() {
    const [stored] = (yield* apply(empty, source, 'first')).state.products;
    const [variant] = source.variants;
    const repriced = { ...source, variants: [{ ...variant, priceNetMinor: 20_000, stockOnHand: 9 }] };
    const entriesOf = Effect.fn('WriteStatementsTest.entriesOf')(function* entriesOf(
      input: typeof MerchandiseCommandSchema.Encoded,
      options?: { readonly planned: boolean; readonly rowVersionUnderLock?: string },
    ) {
      const { outcome, staffWrites, under } = yield* runImport(stored, input, {
        planned: true,
        ...options,
        staff: true,
      });
      expect(Result.isSuccess(outcome)).toBe(true);
      return { reads: under.filter((step) => step === 'select products').length, staffWrites };
    });
    expect(yield* entriesOf(repriced)).toEqual({ reads: 0, staffWrites: [] });
    for (const changed of [
      { ...source, name: 'Jiný šroub' },
      { ...source, variants: [{ ...variant, sku: 'ERP-V2' }] },
      { ...source, lifecycle: 'RETIRED' as const },
    ]) {
      expect((yield* entriesOf(changed)).staffWrites).toEqual(['symmy-catalog-1']);
    }
    // A new product beside a repriced one is the only one written.
    expect((yield* entriesOf(groupOf(repriced, erpProduct('B')))).staffWrites).toEqual(['symmy-catalog-B']);
    // Without the plan's view of the catalog every named product is written.
    for (const options of [{ planned: false }, { planned: true, rowVersionUnderLock: '101' }]) {
      expect((yield* entriesOf(repriced, options)).staffWrites).toEqual(['symmy-catalog-1']);
    }
  }),
);

const PRICE_ID = '11111111-1111-4111-8111-111111111111';
/** The ERP product of `code` at a price Pricing named at `observedAt`. */
const pricedAt = (code: string, observedAt: string, priceNetMinor: number, revision: number) => {
  const product = erpProduct(code);
  return {
    ...product,
    variants: product.variants.map((variant) => ({
      ...variant,
      priceNetMinor,
      priceSource: { observedAt, priceId: PRICE_ID, priceKey: 'CZ|B2C|CZK|unit|1', revision },
    })),
  };
};
const takenAt = (code: string, observedAt: string, priceMinor: number, revision: number) => [
  scope.tenantId,
  scope.legalEntityId,
  `variant-${code}`,
  observedAt,
  PRICE_ID,
  'CZ|B2C|CZK|unit|1',
  String(priceMinor),
  false,
  revision,
  null,
];
const [earlier, later] = ['2026-12-31T05:00:00.000Z', '2026-12-31T06:00:00.000Z'];

it.live('a copy that read Pricing earlier changes no price, alone or in a group, planned or not', () =>
  Effect.gen(function* olderPrice() {
    const [stored] = (yield* apply(empty, pricedAt('A', later, 20_000, 2), 'first')).state.products;
    const older = pricedAt('A', earlier, 10_000, 1);
    const taken = [takenAt('A', later, 20_000, 2)];
    for (const planned of [true, false]) {
      const alone = yield* runImport(stored, older, { planned, taken });
      expect(Result.getOrThrow(alone.outcome)).toMatchObject({ sourceUpsert: { outcome: 'UNCHANGED' } });
      expect(alone.takenParams).toEqual([]);
      const grouped = yield* runImport(stored, groupOf(older, erpProduct('B')), { planned, taken });
      expect(Result.getOrThrow(grouped.outcome)).toMatchObject({
        sourceUpserts: [{ outcome: 'UNCHANGED' }, { outcome: 'CREATED' }],
      });
      expect(grouped.takenParams).toEqual([]);
    }
  }),
);

it.live('a price taken without a change of the product makes every older plan void', () =>
  Effect.gen(function* takenAlone() {
    const [stored] = (yield* apply(empty, pricedAt('A', earlier, 20_000, 1), 'first')).state.products;
    const taken = [takenAt('A', earlier, 20_000, 1)];
    const same = pricedAt('A', later, 20_000, 2);
    for (const planned of [true, false]) {
      for (const command of [same, groupOf(same)]) {
        const { outcome, takenParams, under } = yield* runImport(stored, command, { planned, taken });
        expect(Result.isSuccess(outcome)).toBe(true);
        expect(takenParams).toEqual(expect.arrayContaining(['variant-A', 2]));
        // The head row gets a version of its own right before the record. The first one is the fixture's tax rates.
        expect(writes(under).slice(-2)).toEqual(['update catalog_heads', 'insert source_price_observations']);
      }
    }
  }),
);

it.live('a group records what its saved products took and nothing of the one that failed', () =>
  Effect.gen(function* takenOfGroup() {
    const failing = { ...pricedAt('BAD', later, 10_000, 1), name: 'nul\u0000' };
    const group = groupOf(pricedAt('A', later, 10_000, 1), failing, pricedAt('B', later, 10_000, 1));
    for (const planned of [true, false]) {
      const { outcome, takenParams, under } = yield* runImport(undefined, group, { planned });
      expect(Result.getOrThrow(outcome)).toMatchObject({
        sourceUpserts: [{ outcome: 'CREATED' }, { outcome: 'FAILED' }, { outcome: 'CREATED' }],
      });
      expect(takenParams.filter((value) => String(value).startsWith('variant-'))).toEqual(['variant-A', 'variant-B']);
      expect(under.filter((step) => step === 'insert source_price_observations')).toHaveLength(1);
    }
  }),
);

const acceptsGroup = (entries: readonly object[]) =>
  Result.isSuccess(
    Schema.decodeUnknownResult(MerchandiseCommandSchema)({ _tag: 'UpsertSourceProducts', products: entries }),
  );

it('a group is small and names each product once', () => {
  const products = ['A', 'B', 'C', 'D', 'E'].map(erpProduct);
  const variants = (code: string, count: number) => ({
    ...erpProduct(code),
    variants: Array.from({ length: count }, (_, index) => ({
      catalogVariantId: `${code}-${index}`,
      sku: `${code}-${index}`,
    })),
  });
  expect(acceptsGroup(products.slice(0, SOURCE_UPSERT_GROUP_PRODUCTS))).toBe(true);
  expect(acceptsGroup(products)).toBe(false);
  expect(acceptsGroup([])).toBe(false);
  expect(acceptsGroup([variants('A', 60), variants('B', 40)])).toBe(true);
  expect(acceptsGroup([variants('A', 60), variants('B', 41)])).toBe(false);
  expect(acceptsGroup([erpProduct('A'), erpProduct('A')])).toBe(false);
  expect(acceptsGroup([erpProduct('A'), { ...erpProduct('B'), sourceRecordId: 'product:erpId:A' }])).toBe(false);
  for (const text of ['nul\u0000', 'half\uD83D']) {
    expect(acceptsGroup([{ ...erpProduct('A'), sourceRecordId: `product:erpId:${text}` }])).toBe(false);
  }
  // The continuation of a product writes that product's own row.
  const continued = {
    ...erpProduct('B'),
    sourceContinuation: {
      previousProductId: 'catalog-A',
      previousSku: 'A-V',
      previousVariantId: 'variant-A',
      rootProductId: 'catalog-A',
    },
  };
  expect(acceptsGroup([continued])).toBe(true);
  expect(acceptsGroup([erpProduct('A'), continued])).toBe(false);
});

it.live('a grouped product keeps every variant it was sent with: an unpriced one still brings its stock', () =>
  Effect.gen(function* wholeVariantSet() {
    const several = {
      ...erpProduct('MULTI'),
      variants: [
        { catalogVariantId: 'multi-a', priceNetMinor: 10_000, sku: 'MULTI-A', stockOnHand: 20 },
        { catalogVariantId: 'multi-b', sku: 'MULTI-B', stockOnHand: 20 },
      ],
    };
    const { movementParams, outcome } = yield* runImport(undefined, groupOf(erpProduct('B'), several), {
      planned: true,
    });
    expect(Result.getOrThrow(outcome)).toMatchObject({
      sourceUpserts: [{ outcome: 'CREATED' }, { outcome: 'CREATED', stockTaken: ['multi-a', 'multi-b'] }],
    });
    expect(movementParams).toEqual(
      expect.arrayContaining(['import-1:0', 'symmy-multi-a', 'import-1:1', 'symmy-multi-b']),
    );
    expect(movementParams.filter((value) => Number(value) === 20)).toHaveLength(2);
  }),
);

const withSku = (code: string, sku: string) => {
  const product = erpProduct(code);
  return { ...product, variants: product.variants.map((variant) => ({ ...variant, sku })) };
};

it.live('a group writes the product that gave a SKU up before the older product that takes it', () =>
  Effect.gen(function* skuHandover() {
    let state = empty;
    for (const code of ['OLD', 'NEW']) {
      ({ state } = yield* apply(state, erpProduct(code), code));
    }
    const group = groupOf(withSku('NEW', 'NEW-FREE'), withSku('OLD', 'NEW-V'));
    for (const options of [{ planned: true }, { planned: true, rowVersionUnderLock: '101' }]) {
      const { outcome, productParams } = yield* runImport(state.products, group, options);
      expect(Result.getOrThrow(outcome)).toMatchObject({
        sourceUpserts: [{ outcome: 'UPDATED' }, { outcome: 'UPDATED' }],
      });
      const taken = productParams.indexOf('symmy-catalog-OLD');
      const freed = productParams.indexOf('symmy-catalog-NEW');
      expect(freed).toBeGreaterThanOrEqual(0);
      expect(taken).toBeGreaterThan(freed);
    }
  }),
);

it.live('a product Merchandise refuses or cannot apply leaves the products before and after it saved', () =>
  Effect.gen(function* failureInTheMiddle() {
    const [held] = (yield* apply(empty, native('HELD-V'), 'native')).state.products;
    assert.ok(held);
    // Archived, a shop product holding the SKU is never linked: the ERP product is refused.
    const archived = { ...held, active: false };
    const [variant] = erpProduct('TWICE').variants;
    assert.ok(variant);
    const twice = { ...erpProduct('TWICE'), variants: [variant, { ...variant, catalogVariantId: 'variant-other' }] };
    const { outcome } = yield* runImport(
      archived,
      groupOf(erpProduct('A'), erpProduct('HELD'), twice, erpProduct('B')),
      { planned: true },
    );
    expect(Result.getOrThrow(outcome)).toMatchObject({
      entityIds: ['symmy-catalog-A', 'symmy-catalog-B'],
      sourceUpserts: [
        { outcome: 'CREATED' },
        { outcome: 'REFUSED' },
        { message: 'Variant SKUs must be unique within the product', outcome: 'FAILED' },
        { outcome: 'CREATED' },
      ],
    });
  }),
);
