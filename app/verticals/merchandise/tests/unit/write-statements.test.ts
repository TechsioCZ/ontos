// How many statements a company write costs while it holds the company's head row, and which of them read every
// product. Real Drizzle SQL against a scripted connection; the PostgreSQL suites prove the values it writes.
import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';
import { loadModule, parseSync } from 'libpg-query';
import { expect, it } from 'effect-rstest';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema, MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  EMPTY_CATALOG_HEAD,
  loadWorkingSet,
  lockUnchangedHead,
  missingGrossPricesExist,
  persistChange,
  productRowsOf,
} from '../../src/services/merchandise-store.ts';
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
const writes = (steps: readonly string[]) => steps.filter((step) => !step.startsWith('select '));
const unused = () => Effect.die('A source import records nothing of its own');
/** A source import of the company that stores `stored`, with or without the plan its Action makes before the lock. */
const runImport = Effect.fn('WriteStatementsTest.runImport')(function* runImport(
  stored: Product | undefined,
  input: typeof MerchandiseCommandSchema.Encoded,
  options: {
    readonly expectedRevision?: number;
    readonly planned: boolean;
    readonly rowVersionUnderLock?: string;
    /** The VAT rates the head row stores; none by default, so the import stores Tax's answer. */
    readonly taxRates?: CompanyTaxRates;
  },
) {
  yield* Effect.promise(() => loadModule());
  const statements: string[] = [];
  const taxRates =
    options.taxRates === undefined ? null : yield* Schema.encodeEffect(CompanyTaxRatesSchema)(options.taxRates);
  let changedNothingShown = false;
  let rowVersion = '100';
  const productRow =
    stored === undefined
      ? []
      : [
          (({ document, grossPriceMinor, id, stockOnHand }) => [document, grossPriceMinor, id, stockOnHand])(
            (yield* productRowsOf(scope, stored, stockLevelsOf([], stored.id), TEST_RATES, {})).row,
          ),
        ];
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
  const db = yield* makeTestDatabase((text) =>
    Effect.sync(() => {
      statements.push(text);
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
        services: { ...persistence, writeStaffEntries: () => Effect.void },
      }).pipe(Effect.provideService(CoreSearchStaffWriters, { forTransaction: unused }), Effect.result);
      return { before, changedNothingShown, confirmed, outcome, under: statements.map(stepOf) };
    }),
  );
});

it.live('a planned source import reads nothing under the company lock but the version of the head it relied on', () =>
  Effect.gen(function* plannedImport() {
    const [stored] = (yield* apply(empty, source, 'first')).state.products;
    const repriced = { ...source, variants: [{ ...source.variants[0], priceNetMinor: 20_000 }] };
    for (const [product, command, statementsUnderLock] of [
      [undefined, source, [9, 6]],
      [stored, repriced, [11, 6]],
      [undefined, { _tag: 'ImportNativeRows', rows: [native('A'), native('B')] }, [7, 5]],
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

    const repriced = { ...copy, variants: [{ ...unstocked, priceNetMinor: 20_000 }] };
    for (const announced of [
      yield* runImport(stored, repriced, { planned: true, taxRates }),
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
