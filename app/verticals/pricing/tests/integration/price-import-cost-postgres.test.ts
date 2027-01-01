import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import type { PriceRef } from '@app/pricing-contracts/resources/price';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { priceGroupSourcePricesPersistenceForScope } from '../../src/persistence/price-group-source-prices-persistence.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import type { DefinePricePersistenceCommand } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { deletePriceSourceRows } from '../support/price-source-rows.ts';

/**
 * What one imported Price costs its database: the rows it reads and the advisory locks it takes. The numbers of the
 * deployed routines before `pricing-price-identity-lookup` are the size of the whole Tenant; see `plainKeyRead`.
 */
const tenantId = 'e7620000-0000-4000-8000-000000000001';
const legalEntityId = 'e7620000-0000-4000-8000-000000000002';
const principalId = 'e7620000-0000-4000-8000-000000000003';
const definedFrom = '2026-01-01T00:00:00.000Z';
const recordedAt = '2026-11-01T00:00:00.000Z';

type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
type PricingTransaction = Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0];
type ScopedTransaction = Effect.Success<ReturnType<typeof installOperationalScope>>;

const id = (kind: number, suffix: number) =>
  `e7620000-0000-4000-8${String(kind).padStart(3, '0')}-${String(suffix).padStart(12, '0')}`;
const unitRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: id(1, 1),
  resourceType: 'commerce.catalog.product-unit' as const,
  tenantId,
};
const listRef = (list: number) => ({
  moduleId: 'pricing.price-group-catalog' as const,
  resourceId: id(2, list),
  resourceType: 'pricing.price-group-catalog.price-group' as const,
  tenantId,
});
const identityKey = (variant: number, list: number): PriceIdentityKey => ({
  catalogSelection: {
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: id(3, variant),
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
    variantRef: {
      moduleId: 'commerce.catalog',
      resourceId: id(4, variant),
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
  },
  commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId: legalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: listRef(list) },
  unitBasis: { quantity: '1.000000000', unitRef },
});
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: id(5, 1),
    authContextRef: 'session:price-import-cost-postgres',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'price-import-cost-postgres',
};

/** One source assertion as the import sends it. `call` names the invocation, the assertion and a new Price. */
const command = (input: {
  readonly amount?: string;
  readonly call: number;
  readonly effectiveFrom?: string;
  readonly list?: number;
  readonly variant: number;
}): DefinePricePersistenceCommand => {
  const { amount = '10.500000000', call, effectiveFrom = definedFrom, list = 1, variant } = input;
  const key = identityKey(variant, list);
  const monetaryAmount = { amount, currencyCode: 'CZK' };
  const priceRef: PriceRef = {
    moduleId: 'commerce.pricing',
    resourceId: id(6, call),
    resourceType: 'commerce.pricing.price',
    tenantId,
  };
  const trustedOperationAt = DateTime.toDateUtc(DateTime.makeUnsafe(recordedAt));
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: principalId,
    effectiveFrom,
    identityKey: key,
    monetaryAmount,
    sourceAssertion: Schema.decodeSync(PriceSourceAssertionInputSchema)({
      lineage: { kind: 'INITIAL' },
      mapping: { mappingContractRef: 'erp-price', mappingContractVersion: '1' },
      originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: key.unitBasis },
      sourceAssertionId: id(7, call),
      sourceAuthority: { sourceAuthorityRef: 'abra', sourceAuthorityVersion: '1' },
      sourceRecord: {
        sourceChangeCorrelation: id(7, call),
        sourceRecordRef: `price-${variant}-${list}`,
        sourceRecordVersion: '1',
        sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'abra' },
      },
      timing: { importedAt: recordedAt, ownerBusinessEffectiveAt: effectiveFrom, sourceEffectiveAt: effectiveFrom },
    }),
    tenantId,
    trustedOperationAt,
  });
  if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
    throw new Error(`Expected ready source evidence, received ${prepared.outcome}`);
  }
  return {
    actingPrincipalId: principalId,
    actionInvocationId: id(8, call),
    effectiveFrom,
    identityKey: key,
    monetaryAmount,
    onExactKeyBound: 'SUPERSEDE_SAME_SOURCE',
    priceRef,
    reason: 'Import the ERP Price.',
    requestCorrelationId: `import:${call}`,
    sourceEvidence: prepared.evidence,
    trustedOperationAt,
  };
};

const CountSchema = Schema.Struct({ rows: Schema.NumberFromString });
const readCount = (transaction: PricingTransaction, statement: SQL) =>
  transaction.execute(statement, 'objects').pipe(
    Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Tuple([CountSchema]))(rows)),
    Effect.map(([{ rows }]) => rows),
  );
/** Table rows this session has read from the tables of the Price path, whatever scan returned them. */
const rowsRead = (transaction: PricingTransaction, tables: readonly string[]) =>
  readCount(
    transaction,
    sql`select coalesce(sum(seq_tup_read + coalesce(idx_tup_fetch, 0)), 0)::text as rows
          from pg_catalog.pg_stat_xact_user_tables
         where schemaname = 'pricing' and relname in (${sql.join(
           tables.map((table) => sql`${table}`),
           sql`, `,
         )})`,
  );

const importTables = ['prices', 'price_candidate_set_roots', 'price_source_assertions'];

/**
 * Runs one owner routine in its own transaction and reports the rows it read. A small table never seq-scans here.
 * The counter moves with two things that are no read of the routine, so neither happens here: weighing a merge join
 * fetches the first and last row of its index whenever a pooled connection plans anew, and an index-only scan counts a
 * row only until a vacuum marks its page visible.
 */
const measured = <Value, Failure>(
  database: PricingTestDatabase,
  tables: readonly string[],
  operation: (scoped: ScopedTransaction) => Effect.Effect<Value, Failure>,
) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* measureOperation() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true),
                   set_config('enable_seqscan', 'off', true),
                   set_config('enable_mergejoin', 'off', true),
                   set_config('enable_indexonlyscan', 'off', true)`,
        'objects',
      );
      const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
      const before = yield* rowsRead(transaction, tables);
      const value = yield* operation(scoped);
      const rows = (yield* rowsRead(transaction, tables)) - before;
      const locks = yield* transaction.execute(
        sql`select classid::text || ':' || objid::text as key from pg_catalog.pg_locks
             where locktype = 'advisory' and pid = pg_catalog.pg_backend_pid() order by 1`,
        'objects',
      );
      const lockKeys = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ key: Schema.String })))(locks);
      return { lockKeys: lockKeys.map(({ key }) => key), rows, value };
    }),
  );

const define = (database: PricingTestDatabase, input: Parameters<typeof command>[0]) =>
  measured(database, importTables, (transaction) =>
    pricePersistenceForScope(transaction, scope).pipe(Effect.flatMap((prices) => prices.define(command(input)))),
  );

const sourcePricesRequest = {
  limit: 2,
  offset: 1,
  priceGroupRef: listRef(1),
  sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'abra' },
};
const sourcePricesPage = (database: PricingTestDatabase) =>
  measured(database, ['price_revisions'], (transaction) =>
    priceGroupSourcePricesPersistenceForScope(transaction, scope).pipe(
      Effect.flatMap((service) => service.list(sourcePricesRequest)),
    ),
  );

/**
 * Index pages of the schedule entries one list page reads when PostgreSQL joins Price by Price, as it does wherever it
 * expects few Prices in a list. Rows would not show it: an index walked for one entry still returns one row.
 */
const scheduleIndexPages = (transaction: PricingTransaction) =>
  readCount(
    transaction,
    sql`select coalesce(sum(pg_catalog.pg_stat_get_xact_blocks_fetched(indexrelid)), 0)::text as rows
          from pg_catalog.pg_index where indrelid = 'pricing.price_schedule_entries'::regclass`,
  );
const sourcePricesSchedulePages = (database: PricingTestDatabase) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* measureSchedulePages() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true),
                   set_config('enable_hashjoin', 'off', true),
                   set_config('enable_mergejoin', 'off', true)`,
        'objects',
      );
      const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
      const before = yield* scheduleIndexPages(transaction);
      const service = yield* priceGroupSourcePricesPersistenceForScope(scoped, scope);
      yield* service.list(sourcePricesRequest);
      return (yield* scheduleIndexPages(transaction)) - before;
    }),
  );

const withTenant = Effect.gen(function* cleanTenant() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const cleanup = deletePriceSourceRows(admin, tenantId);
  yield* cleanup;
  yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));
  return { admin, runtime };
});

const importVariants = (database: PricingTestDatabase, from: number, to: number) =>
  Effect.forEach(
    EffectArray.range(from, to),
    (variant) =>
      define(database, { call: variant, variant }).pipe(
        Effect.tap(({ value }) => Effect.sync(() => expect(value.outcome).toBe('CREATED'))),
      ),
    { concurrency: 4, discard: true },
  );

/** The exact-key lookup of the routines before the identity hash, as the routine role that row-level security binds. */
const plainKeyRead = (admin: PricingTestDatabase, variant: number) =>
  admin.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* readByPlainKey() {
      const key = identityKey(variant, 1);
      const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      const selection = yield* encode(key.catalogSelection);
      const selector = yield* encode(key.priceGroupSelector);
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true),
                   set_config('enable_seqscan', 'off', true)`,
        'objects',
      );
      yield* transaction.execute(sql`set local role pricing_management_routine_writer`, 'objects');
      const before = yield* rowsRead(transaction, ['prices']);
      yield* transaction.execute(
        sql`select price_id from pricing.prices
             where tenant_id = ${tenantId}::uuid and legal_entity_id = ${legalEntityId}::uuid
               and catalog_selection = ${selection}::jsonb and price_group_selector = ${selector}::jsonb`,
        'objects',
      );
      return (yield* rowsRead(transaction, ['prices'])) - before;
    }),
  );

/** The bound holds once the tables have statistics. Until their first ANALYZE, PostgreSQL still reads the whole Tenant. */
const analyzePrices = (admin: PricingTestDatabase) =>
  admin.execute(
    sql`analyze pricing.prices, pricing.price_candidate_set_roots, pricing.price_source_assertions,
                pricing.price_schedule_entries, pricing.price_schedule_heads, pricing.price_revisions`,
    'objects',
  );

it.live('reads the same few rows for an imported Price however many Prices the Tenant holds', () =>
  Effect.scoped(
    Effect.gen(function* constantDefineCost() {
      const { admin, runtime } = yield* withTenant;
      const costOf = Effect.fn('PriceImportCost.costOf')(function* costOf(round: number) {
        yield* analyzePrices(admin);
        const created = yield* define(runtime, { call: 1000 + round, variant: 1000 + round });
        const resent = yield* define(runtime, { call: 2000 + round, variant: round });
        const changed = yield* define(runtime, {
          amount: '12.500000000',
          call: 3000 + round,
          effectiveFrom: '2026-06-01T00:00:00.000Z',
          variant: round,
        });
        const page = yield* sourcePricesPage(runtime);
        expect([created.value.outcome, changed.value.outcome]).toEqual(['CREATED', 'CREATED']);
        expect(page.value.prices).toHaveLength(2);
        return {
          changed: changed.rows,
          count: page.value.count,
          created: created.rows,
          page: page.rows,
          resent: resent.rows,
        };
      });

      // Below about a hundred rows PostgreSQL rightly reads a whole Tenant instead of several indexes.
      yield* importVariants(runtime, 1, 300);
      expect(yield* plainKeyRead(admin, 1)).toBe(300);
      const small = yield* costOf(1);
      yield* importVariants(runtime, 301, 600);
      expect(yield* plainKeyRead(admin, 1)).toBe(601);
      const large = yield* costOf(2);

      expect([small.count, large.count]).toEqual([301, 602]);
      // Equal to the row: each lookup names a Price, a Revision or a unique key. A changed Price has two assertions, and
      // no lookup of one may walk both: which it met first would hang on the random id of the new Revision.
      expect([large.created, large.changed, large.resent]).toEqual([small.created, small.changed, small.resent]);
      expect(Math.max(large.created, large.changed, large.resent)).toBeLessThan(30);
      // Two documents of two reads each, plus the superseded Revision a changed Price keeps.
      expect(Math.max(small.page, large.page)).toBeLessThan(10);
      // One descent of an index for each Price of the list, never a walk of all its entries.
      expect((yield* sourcePricesSchedulePages(runtime)) / large.count).toBeLessThan(5);
    }),
  ),
);

it.live('locks two Prices of one list, and one Variant in two lists, under no shared key', () =>
  Effect.scoped(
    Effect.gen(function* disjointLocks() {
      const { runtime } = yield* withTenant;
      const first = yield* define(runtime, { call: 1, variant: 1 });
      const otherVariant = yield* define(runtime, { call: 2, variant: 2 });
      const otherList = yield* define(runtime, { call: 3, list: 2, variant: 1 });

      // The invocation twice (result and receipt), the Price, its exact key and its first Revision's source.
      expect(first.lockKeys).toHaveLength(5);
      expect(new Set([...first.lockKeys, ...otherVariant.lockKeys, ...otherList.lockKeys]).size).toBe(15);
    }),
  ),
);

it.live('defines sixteen Prices at once, and orders sixteen amounts of one key by their effective time', () =>
  Effect.scoped(
    Effect.gen(function* concurrentDefines() {
      const { admin, runtime } = yield* withTenant;
      const together = yield* Effect.forEach(
        EffectArray.range(1, 16),
        // Four Variants in four lists: the lists of one Variant also share its fee-set root.
        (call) => define(runtime, { call, list: 1 + (call % 4), variant: 1 + Math.floor((call - 1) / 4) }),
        { concurrency: 16 },
      );
      expect(together.map(({ value }) => value.outcome)).toEqual(EffectArray.replicate('CREATED', 16));

      const competing = yield* Effect.forEach(
        EffectArray.range(1, 16),
        (call) =>
          define(runtime, {
            amount: `${call}.000000000`,
            call: 100 + call,
            effectiveFrom: `2026-02-${String(call).padStart(2, '0')}T00:00:00.000Z`,
            variant: 100,
          }),
        { concurrency: 16 },
      );
      const refused = competing.flatMap(({ value }) => (value.outcome === 'CONFLICT' ? [value.reason] : []));
      // An amount older than what is in force is held; it neither replaces nor reorders the schedule.
      const stale: ReadonlySet<string> = new Set(['EXACT_KEY_ALREADY_BOUND', 'UNVERIFIABLE_CURRENTNESS']);
      expect(refused.every((reason) => stale.has(reason))).toBe(true);

      const revisions = yield* admin.execute(
        sql`select revision.revision_number::int as number, revision.effective_from = max(revision.effective_from)
                     over (order by revision.revision_number) as ordered, revision.amount::int as amount
              from pricing.price_revisions as revision
              join pricing.prices as price using (tenant_id, legal_entity_id, price_id)
             where price.tenant_id = ${tenantId}::uuid
               and price.catalog_selection #>> '{variantRef,resourceId}' = ${id(4, 100)}
             order by revision.revision_number`,
        'objects',
      );
      expect(revisions).toHaveLength(16 - refused.length);
      // The newest amount always lands: nothing effective later can refuse it.
      expect(revisions.at(-1)).toMatchObject({ amount: 16, ordered: true });
      expect(revisions.every((revision) => revision['ordered'] === true)).toBe(true);
    }),
  ),
);
