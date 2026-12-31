// How many statements a company write costs while it holds the company's head row, and which of them read every
// product. Real Drizzle SQL against a scripted connection; the PostgreSQL suites prove the values it writes.
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { loadModule, parseSync } from 'libpg-query';
import { expect, it } from 'effect-rstest';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  EMPTY_CATALOG_HEAD,
  loadWorkingSet,
  missingGrossPricesExist,
  persistChange,
  productRowsOf,
} from '../../src/services/merchandise-store.ts';
import { stockLevelsOf } from '../../src/services/stock-levels.ts';
import { evolveMerchandiseState, workingSetRequestOf } from '../../src/services/persistence.service.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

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
