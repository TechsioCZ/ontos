/// <reference types="node" />
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Console, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Reactivity } from 'effect/reactivity';

import { FinanceStateSchema } from '../shared/apis/records.ts';
import { financeDocumentContents, financeRelations, ledgerRevisions, scopedKeys } from '../src/database/schema.ts';

const OWNER_SCHEMA = 'finance_billing';
const DEMO_TENANT = '70000000-0000-4000-8000-000000000020';
const DEMO_LEGAL_ENTITY = '71000000-0000-4000-8000-000000000020';
const OTHER_TENANT = '70000000-0000-4000-8000-000000000021';
const OTHER_LEGAL_ENTITY = '71000000-0000-4000-8000-000000000021';
const ColumnNameSchema = Schema.String.pipe(Schema.brand('PostgreSQLColumnName'));
export const CatalogSchema = Schema.Struct({
  checks: Schema.Array(Schema.String),
  forceRls: Schema.Boolean,
  owner: Schema.String,
  policies: Schema.Array(Schema.String),
  primaryKey: Schema.Array(ColumnNameSchema),
  rowSecurity: Schema.Boolean,
  runtimeDelete: Schema.Boolean,
  runtimeInsert: Schema.Boolean,
  runtimeSelect: Schema.Boolean,
  runtimeTruncate: Schema.Boolean,
  runtimeUpdate: Schema.Boolean,
  tableName: Schema.String,
});
const InfrastructureSchema = Schema.Struct({
  expiryIndex: Schema.Boolean,
  externalForeignKeys: Schema.Int,
  migrationJournal: Schema.Boolean,
  runtimeBypass: Schema.Boolean,
  runtimeCreate: Schema.Boolean,
  runtimeRole: Schema.String,
  runtimeSuper: Schema.Boolean,
  runtimeUsage: Schema.Boolean,
});
class FinanceDatabaseVerificationError extends Schema.TaggedError<
  FinanceDatabaseVerificationError,
  { readonly brand: unique symbol }
>()('FinanceDatabaseVerificationError', { reason: Schema.String }) {}
const failure = (reason: string) => new FinanceDatabaseVerificationError({ reason });
const hasRuntimeGrants = (table: typeof CatalogSchema.Type, adminOwner: string) =>
  table.owner === adminOwner &&
  table.runtimeSelect &&
  (table.tableName === 'finance_states'
    ? !table.runtimeInsert && !table.runtimeDelete && !table.runtimeUpdate && !table.runtimeTruncate
    : table.runtimeInsert &&
      table.runtimeDelete &&
      table.runtimeUpdate === (table.tableName !== 'gateway_assertion_redemptions'));
const hasScopedRls = (table: typeof CatalogSchema.Type) =>
  table.rowSecurity && table.forceRls && table.policies.join(',') === 'a,d,r,w';
export const verifyTables = Effect.fn('Finance.verifyTableCatalog')(function* verifyTableCatalog(
  tables: readonly (typeof CatalogSchema.Type)[],
  adminOwner: string,
) {
  const byName = new Map(tables.map((table) => [table.tableName, table]));
  const redemption = byName.get('gateway_assertion_redemptions');
  const retired = byName.get('finance_states');
  if (
    retired?.rowSecurity !== true ||
    !retired.forceRls ||
    retired.policies.join(',') !== 'r' ||
    retired.primaryKey.join(',') !== 'tenant_id,legal_entity_id'
  ) {
    return yield* failure('Retired finance recovery copy must remain scoped and read-only');
  }
  if (
    tables.length !== Object.keys(scopedKeys).length + 2 ||
    tables.some((table) => !hasRuntimeGrants(table, adminOwner)) ||
    redemption === undefined ||
    redemption.rowSecurity ||
    redemption.forceRls ||
    redemption.primaryKey.join(',') !== 'issuer,audience,jti'
  ) {
    return yield* failure('Finance owner tables, ownership, CRUD or immutable replay receipt grants do not match');
  }
  for (const [name, tail] of Object.entries(scopedKeys)) {
    const table = byName.get(name);
    if (
      table === undefined ||
      !hasScopedRls(table) ||
      table.primaryKey.join(',') !== ['tenant_id', 'legal_entity_id', tail].filter(Boolean).join(',') ||
      (name === 'ledger_revisions' && !table.checks.some((check) => check.includes('revision >= 0')))
    ) {
      return yield* failure(`Finance forced scope RLS, primary key or revision constraint missing: ${name}`);
    }
  }
  return yield* Effect.void;
});
interface SnapshotRow {
  readonly revision: number;
  readonly state: unknown;
}
// Readiness checks every present record set; --require-seed also requires the demo row.
export const verifySnapshot = Effect.fn('Finance.verifySnapshot')(function* verifySnapshot(
  rows: readonly SnapshotRow[],
  requireSeed: boolean,
) {
  const snapshot = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        state: FinanceStateSchema,
      }),
    ),
  )(rows);
  if (snapshot.length > 1 || (requireSeed && snapshot.length !== 1)) {
    return yield* failure('Finance exact scope must contain at most one record set; --require-seed requires one');
  }
  for (const { state } of snapshot) {
    const references = [
      ...state.invoices.flatMap((invoice) => [
        invoice.ref,
        invoice.counterpartyRef,
        invoice.propertyRef,
        invoice.unitRef,
        invoice.contractRef,
        invoice.occupancyRef,
        invoice.taskRef,
      ]),
      ...state.financialPlanEntries.flatMap((entry) => [entry.ref, entry.propertyRef]),
    ];
    if (references.some((ref) => ref !== undefined && ref.tenantId !== DEMO_TENANT)) {
      return yield* failure('Finance persisted state contains a reference outside its tenant scope');
    }
  }
  return yield* Effect.void;
});
const runtimePgLive = PgClient.layerFrom(
  Effect.gen(function* runtimeConnection() {
    const pair = yield* loadDatabaseConnectionPair();
    return yield* PgClient.makeClient({ url: Redacted.make(pair.runtime.connectionString) });
  }),
).pipe(Layer.provide(Reactivity.layer));

const main = (requireSeed: boolean) =>
  Effect.gen(function* verifyFinanceDatabase() {
    const connections = yield* loadDatabaseConnectionPair();
    const client = yield* PgClient.PgClient;
    const db = yield* makeWithDefaults({ relations: financeRelations });
    // PostgreSQL catalogs have no owner Drizzle table. These queries only inspect
    // the actual deployment schema, migration journal, constraints and grants.
    const rawTables = yield* client.unsafe<typeof CatalogSchema.Encoded>(`
    select c.relname as "tableName", pg_get_userbyid(c.relowner) as owner,
      c.relrowsecurity as "rowSecurity", c.relforcerowsecurity as "forceRls",
      array(select p.polcmd::text from pg_catalog.pg_policy p where p.polrelid=c.oid order by p.polcmd) as policies,
      array(select a.attname::text from pg_catalog.pg_constraint k
        cross join lateral unnest(k.conkey) with ordinality as key(attnum, position)
        join pg_catalog.pg_attribute a on a.attrelid=k.conrelid and a.attnum=key.attnum
        where k.conrelid=c.oid and k.contype='p' order by key.position) as "primaryKey",
      array(select pg_get_constraintdef(k.oid) from pg_catalog.pg_constraint k
        where k.conrelid=c.oid and k.contype='c' order by k.conname) as checks,
      has_table_privilege(current_user,c.oid,'TRUNCATE') as "runtimeTruncate",
      has_table_privilege(current_user,c.oid,'SELECT') as "runtimeSelect",
      has_table_privilege(current_user,c.oid,'INSERT') as "runtimeInsert",
      has_table_privilege(current_user,c.oid,'UPDATE') as "runtimeUpdate",
      has_table_privilege(current_user,c.oid,'DELETE') as "runtimeDelete"
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='finance_billing' and c.relkind='r' order by c.relname
  `);
    const tables = yield* Schema.decodeEffect(Schema.Array(CatalogSchema))(rawTables);
    yield* verifyTables(tables, connections.admin.user);
    const rawInfrastructure = yield* client.unsafe<typeof InfrastructureSchema.Encoded>(`
    select current_user as "runtimeRole", r.rolsuper as "runtimeSuper", r.rolbypassrls as "runtimeBypass",
      has_schema_privilege(current_user,'finance_billing','USAGE') as "runtimeUsage",
      has_schema_privilege(current_user,'finance_billing','CREATE') as "runtimeCreate",
      exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        where n.nspname='drizzle' and c.relname='__drizzle_migrations_finance_billing' and c.relkind='r') as "migrationJournal",
      exists(select 1 from pg_catalog.pg_indexes where schemaname='finance_billing'
        and tablename='gateway_assertion_redemptions' and indexname='finance_billing_redemption_expiry') as "expiryIndex",
      (select count(*)::int from pg_catalog.pg_constraint k
        join pg_catalog.pg_class c on c.oid=k.conrelid join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        join pg_catalog.pg_class target on target.oid=k.confrelid join pg_catalog.pg_namespace target_n on target_n.oid=target.relnamespace
        where n.nspname='finance_billing' and k.contype='f' and target_n.nspname<>'finance_billing') as "externalForeignKeys"
    from pg_catalog.pg_roles r where r.rolname=current_user
  `);
    const [infrastructure] = yield* Schema.decodeEffect(Schema.Array(InfrastructureSchema))(rawInfrastructure);
    if (
      infrastructure === undefined ||
      infrastructure.runtimeRole !== connections.runtime.user ||
      infrastructure.runtimeSuper ||
      infrastructure.runtimeBypass ||
      infrastructure.runtimeCreate ||
      !infrastructure.runtimeUsage ||
      !infrastructure.migrationJournal ||
      !infrastructure.expiryIndex ||
      infrastructure.externalForeignKeys !== 0
    ) {
      return yield* failure('Finance runtime role, owner schema privileges or migration catalog do not match');
    }
    const unscoped = yield* db.select().from(ledgerRevisions).limit(1);
    const unscopedDocuments = yield* db
      .select({ documentId: financeDocumentContents.documentId })
      .from(financeDocumentContents)
      .limit(1);
    if (unscoped.length !== 0 || unscopedDocuments.length !== 0) {
      return yield* failure('Unscoped runtime read bypassed Finance RLS');
    }
    const readDemoWithScope = Effect.fn('Finance.verifyScopedRead')(function* readDemoWithScope(
      tenantId: string,
      legalEntityId: string,
    ) {
      return yield* client.withTransaction(
        Effect.gen(function* readInTransaction() {
          // Only transaction-local context changes; no business rows or privileges are mutated.
          yield* client`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`;
          return yield* client<{
            readonly revision: number;
            readonly state: unknown;
          }>`select revision,state from finance_billing.read_records(${DEMO_TENANT},${DEMO_LEGAL_ENTITY})`;
        }),
      );
    });
    const readDemoDocumentsWithScope = (tenantId: string, legalEntityId: string) =>
      client.withTransaction(
        Effect.gen(function* readDocumentsInTransaction() {
          yield* client`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`;
          return yield* db
            .select({ documentId: financeDocumentContents.documentId })
            .from(financeDocumentContents)
            .where(
              and(
                eq(financeDocumentContents.tenantId, DEMO_TENANT),
                eq(financeDocumentContents.legalEntityId, DEMO_LEGAL_ENTITY),
              ),
            )
            .limit(1);
        }),
      );
    for (const [tenantId, legalEntityId] of [
      ['', DEMO_LEGAL_ENTITY],
      [OTHER_TENANT, DEMO_LEGAL_ENTITY],
      [DEMO_TENANT, OTHER_LEGAL_ENTITY],
      [DEMO_TENANT, ''],
    ] as const) {
      const denied = yield* readDemoWithScope(tenantId, legalEntityId);
      const deniedDocuments = yield* readDemoDocumentsWithScope(tenantId, legalEntityId);
      if (denied.length !== 0 || deniedDocuments.length !== 0) {
        return yield* failure('Wrong tenant, wrong legal entity or missing legal entity exposed the Finance demo row');
      }
    }
    yield* verifySnapshot(yield* readDemoWithScope(DEMO_TENANT, DEMO_LEGAL_ENTITY), requireSeed);
    return yield* Console.log(
      `${OWNER_SCHEMA} database verification passed (catalog, grants, RLS, scope isolation, existing state; ${requireSeed ? 'seed required' : 'migration readiness'})`,
    );
  });
const cli = Command.make(
  'verify-db-schema',
  {
    requireSeed: Flag.Boolean('require-seed').pipe(Flag.withDefault(false)),
  },
  ({ requireSeed }) => main(requireSeed),
);
export const databaseVerification = Layer.effectDiscard(main(false)).pipe(
  Layer.provide(runtimePgLive),
  Layer.provide(NodeServices.layer),
);
const mainLive = Layer.effectDiscard(Command.run(cli, { version: '1.0.0' })).pipe(
  Layer.provide(runtimePgLive),
  Layer.provide(NodeServices.layer),
);
if (import.meta.main) {
  const result = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(mainLive)).pipe(
      Effect.tapCause((cause) =>
        Console.error(
          'Finance database verification failed',
          cause.reasons.map((reason) => reason._tag),
        ),
      ),
    ),
  );
  if (Exit.isFailure(result)) {
    process.exitCode = 1;
  }
}
