import { DATABASE_POOLS, DatabaseConfig, OwnerDatabasePool, loadDatabaseConnectionPair } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Console, Array as EffectArray, Effect, Layer, Order, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { ContentDatabase, ContentDatabaseLive, ContentPgClientLive } from '../src/database/client.ts';
import {
  CONTENT_SCHEMA_NAME,
  CONTENT_TABLES,
  CONTENT_TABLE_INVENTORY,
  gatewayAssertionRedemptions,
} from '../src/database/schema.ts';

class ContentVerificationError extends Schema.TaggedError<ContentVerificationError>()('ContentVerificationError', {
  reason: Schema.String,
}) {}

const redemptionTable = getTableConfig(gatewayAssertionRedemptions).name;

/** The only columns the lifecycle rewrites. Every other column stays as inserted. */
const UPDATABLE_COLUMNS = {
  change_position: ['position'],
  content: ['internal_name', 'version'],
  content_variant: [
    'draft_slug',
    'head_revision_id',
    'publication_state',
    'publication_version',
    'published_revision_id',
  ],
  external_host: ['allowed', 'version'],
  use_selection: ['choice', 'storefront_application_id', 'variant_id', 'version'],
} satisfies Partial<Record<(typeof CONTENT_TABLE_INVENTORY)[number], readonly string[]>>;

const updatableColumns = new Map<string, readonly string[]>(Object.entries(UPDATABLE_COLUMNS));

const APPEND_ONLY_TABLES = [
  'content_change',
  'content_revision',
  'external_host_event',
  'publication_event',
  'selection_event',
] as const;

const NULL_SAFE_KEYS = ['content_variant_scope_uk', 'use_selection_key_uk'] as const;

/** The two foreign keys typed Drizzle cannot declare, because a variant and its revisions reference each other. */
const POINTER_FOREIGN_KEYS = ['head', 'published'].map(
  (pointer) =>
    `content_variant.content_variant_${pointer}_fk FOREIGN KEY (tenant_id, id, ${pointer}_revision_id) REFERENCES content.content_revision(tenant_id, variant_id, id) ON DELETE RESTRICT`,
);

const appendOnly = (table: string) => [
  `CREATE TRIGGER ${table}_append_only BEFORE DELETE OR UPDATE ON content.${table} FOR EACH ROW EXECUTE FUNCTION content.reject_immutable_mutation()`,
  `CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON content.${table} FOR EACH STATEMENT EXECUTE FUNCTION content.reject_immutable_mutation()`,
];

/** The only triggers, each exactly as PostgreSQL prints it. */
const TRIGGERS = [
  ...APPEND_ONLY_TABLES.flatMap(appendOnly),
  'CREATE TRIGGER change_position_forward_only BEFORE UPDATE ON content.change_position FOR EACH ROW WHEN ((new."position" < old."position")) EXECUTE FUNCTION content.reject_backward_change()',
  'CREATE TRIGGER change_position_no_removal BEFORE DELETE OR TRUNCATE ON content.change_position FOR EACH STATEMENT EXECUTE FUNCTION content.reject_backward_change()',
  "CREATE TRIGGER content_variant_forward_only BEFORE UPDATE ON content.content_variant FOR EACH ROW WHEN (((new.publication_version < old.publication_version) OR ((new.publication_state = 'NEVER_PUBLISHED'::text) AND (old.publication_state <> 'NEVER_PUBLISHED'::text)))) EXECUTE FUNCTION content.reject_backward_change()",
];

const sorted = (values: readonly string[]): readonly string[] => EffectArray.sort(values, Order.String);

const expectedTables = sorted([...CONTENT_TABLE_INVENTORY, redemptionTable]);
const expectedColumns = sorted(
  [...CONTENT_TABLES, gatewayAssertionRedemptions].flatMap((table) => {
    const config = getTableConfig(table);
    return config.columns.map((column) => `${config.name}.${column.name}`);
  }),
);
/** Every privilege any non-owner holds on a Content table or column: exactly these and no other. */
const expectedPrivileges = sorted([
  ...CONTENT_TABLE_INVENTORY.flatMap((table) => [
    `${table}:ontos_runtime:INSERT`,
    `${table}:ontos_runtime:SELECT`,
    ...(updatableColumns.get(table) ?? []).map((column) => `${table}.${column}:ontos_runtime:UPDATE`),
  ]),
  `${redemptionTable}:ontos_runtime:DELETE`,
  `${redemptionTable}:ontos_runtime:INSERT`,
  `${redemptionTable}:ontos_runtime:SELECT`,
]);
const expectedPolicies = sorted(
  CONTENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.policies.map((policy) => `${config.name}.${policy.name}`);
  }),
);
const expectedChecks = sorted(
  CONTENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.checks.map((check) => `${config.name}.${check.name}`);
  }),
);
const expectedForeignKeys = sorted([
  ...POINTER_FOREIGN_KEYS,
  ...CONTENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.foreignKeys.map((foreignKey) => {
      const { columns, foreignColumns, foreignTable } = foreignKey.reference();
      const names = (list: typeof columns) => list.map((column) => column.name).join(', ');
      return `${config.name}.${foreignKey.getName()} FOREIGN KEY (${names(columns)}) REFERENCES ${CONTENT_SCHEMA_NAME}.${getTableConfig(foreignTable).name}(${names(foreignColumns)}) ON DELETE ${foreignKey.onDelete?.toUpperCase() ?? 'NO ACTION'}`;
    });
  }),
]);

/** Every unique key as the typed schema declares it, such as the revision sequence and the history positions. */
const expectedUniqueKeys = sorted(
  CONTENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.uniqueConstraints.map(({ columns, name, nullsNotDistinct }) => {
      const nulls = nullsNotDistinct ? 'NULLS NOT DISTINCT ' : '';
      return `${config.name}.${name} UNIQUE ${nulls}(${columns.map((column) => column.name).join(', ')})`;
    });
  }),
);

const sameList = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

/** One catalog query whose single `entry` column must equal the expected list exactly. */
const requireCatalogEntries = Effect.fn('ContentVerifier.requireCatalogEntries')(function* requireEntries(
  subject: string,
  query: SQL,
  expected: readonly string[],
) {
  const database = yield* ContentDatabase;
  const rows = yield* database.executor
    .execute<{ readonly entry: string }>(query, 'objects')
    .pipe(Effect.mapError(() => new ContentVerificationError({ reason: `Unable to read Content ${subject}` })));
  const actual = sorted(rows.map((row) => row.entry));
  if (!sameList(actual, expected)) {
    const expectedEntries = new Set(expected);
    const actualEntries = new Set(actual);
    const unexpected = actual.filter((entry) => !expectedEntries.has(entry));
    const missing = expected.filter((entry) => !actualEntries.has(entry));
    return yield* new ContentVerificationError({
      reason: `Content ${subject} mismatch; unexpected: ${unexpected.join(', ')}; missing: ${missing.join(', ')}`,
    });
  }
  return yield* Effect.void;
});

const ownerTables = sql`pg_catalog.pg_class as relation
  inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
  where namespace.nspname = ${CONTENT_SCHEMA_NAME} and relation.relkind in ('r', 'p')`;

const verification = Effect.gen(function* verifyContentDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  yield* requireCatalogEntries(
    'table catalog',
    sql`select relation.relname::text as entry from ${ownerTables}`,
    expectedTables,
  );
  yield* requireCatalogEntries(
    'column catalog',
    sql`select table_name || '.' || column_name as entry from information_schema.columns
      where table_schema = ${CONTENT_SCHEMA_NAME}`,
    expectedColumns,
  );
  yield* requireCatalogEntries(
    'forced row-level security',
    sql`select relation.relname::text as entry from ${ownerTables}
      and relation.relrowsecurity and relation.relforcerowsecurity`,
    sorted(CONTENT_TABLE_INVENTORY),
  );
  yield* requireCatalogEntries(
    'tenant policies',
    sql`select tablename || '.' || policyname as entry from pg_catalog.pg_policies
      where schemaname = ${CONTENT_SCHEMA_NAME} and roles = '{ontos_runtime}'::name[]
        and coalesce(qual, with_check) like '%ontos.tenant_id%'`,
    expectedPolicies,
  );
  yield* requireCatalogEntries(
    'privileges',
    sql`select relation.relname || ':' || coalesce(grantee.rolname, 'PUBLIC') || ':' || acl.privilege_type as entry
        from pg_catalog.pg_class as relation
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        cross join lateral pg_catalog.aclexplode(relation.relacl) as acl
        left join pg_catalog.pg_roles as grantee on grantee.oid = acl.grantee
        where namespace.nspname = ${CONTENT_SCHEMA_NAME} and acl.grantee <> relation.relowner
      union all
      select relation.relname || '.' || attribute.attname || ':' || coalesce(grantee.rolname, 'PUBLIC') || ':'
          || acl.privilege_type as entry
        from pg_catalog.pg_attribute as attribute
        inner join pg_catalog.pg_class as relation on relation.oid = attribute.attrelid
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        cross join lateral pg_catalog.aclexplode(attribute.attacl) as acl
        left join pg_catalog.pg_roles as grantee on grantee.oid = acl.grantee
        where namespace.nspname = ${CONTENT_SCHEMA_NAME} and acl.grantee <> relation.relowner`,
    expectedPrivileges,
  );
  yield* requireCatalogEntries(
    'enabled triggers',
    sql`select pg_catalog.pg_get_triggerdef(trigger_record.oid) as entry
      from pg_catalog.pg_trigger as trigger_record
      inner join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CONTENT_SCHEMA_NAME} and not trigger_record.tgisinternal
        and trigger_record.tgenabled = 'O'`,
    sorted(TRIGGERS),
  );
  yield* requireCatalogEntries(
    'validated check constraints',
    sql`select relation.relname || '.' || constraint_record.conname as entry
      from pg_catalog.pg_constraint as constraint_record
      inner join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CONTENT_SCHEMA_NAME} and constraint_record.contype = 'c'
        and constraint_record.convalidated`,
    expectedChecks,
  );
  yield* requireCatalogEntries(
    'foreign keys',
    sql`select relation.relname || '.' || constraint_record.conname || ' '
        || replace(pg_catalog.pg_get_constraintdef(constraint_record.oid), '"', '') as entry
      from pg_catalog.pg_constraint as constraint_record
      inner join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CONTENT_SCHEMA_NAME} and constraint_record.contype = 'f'`,
    expectedForeignKeys,
  );
  yield* requireCatalogEntries(
    'unique keys',
    sql`select relation.relname || '.' || constraint_record.conname || ' '
        || replace(pg_catalog.pg_get_constraintdef(constraint_record.oid), '"', '') as entry
      from pg_catalog.pg_constraint as constraint_record
      inner join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CONTENT_SCHEMA_NAME} and constraint_record.contype = 'u'
        and relation.relname <> ${redemptionTable}`,
    expectedUniqueKeys,
  );
  yield* requireCatalogEntries(
    'null-safe unique keys',
    sql`select constraint_record.conname::text as entry from pg_catalog.pg_constraint as constraint_record
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = constraint_record.connamespace
      where namespace.nspname = ${CONTENT_SCHEMA_NAME} and constraint_record.contype = 'u'
        and pg_catalog.pg_get_constraintdef(constraint_record.oid) like 'UNIQUE NULLS NOT DISTINCT %'`,
    sorted(NULL_SAFE_KEYS),
  );
  yield* requireCatalogEntries(
    'replay ledger identity',
    sql`select pg_catalog.pg_get_constraintdef(constraint_record.oid) as entry
        from pg_catalog.pg_constraint as constraint_record
        where constraint_record.conrelid = 'content.gateway_assertion_redemptions'::regclass
          and constraint_record.contype = 'u'
      union all
      select 'expiry index' as entry from pg_catalog.pg_indexes
        where schemaname = ${CONTENT_SCHEMA_NAME} and tablename = ${redemptionTable}
          and indexdef like '% USING btree (expires_at)'`,
    sorted(['UNIQUE (issuer, audience, jti)', 'expiry index']),
  );
  yield* requireCatalogEntries(
    'Search owner reads',
    sql`select p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')'
        || case when p.prosecdef then ' definer' else ' invoker' end
        || case when p.provolatile = 's' then ' stable' else '' end
        || case when p.proconfig = array['search_path=pg_catalog, pg_temp'] then ' pinned' else '' end
        || case when has_function_privilege('ontos_runtime', p.oid, 'EXECUTE') then ' runtime' else '' end
        || case when exists (select 1 from pg_catalog.aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) as acl
          where acl.grantee = 0) then ' public' else '' end as entry
      from pg_catalog.pg_proc as p
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = p.pronamespace
      where namespace.nspname = ${CONTENT_SCHEMA_NAME}
        and p.proname in ('published_page_hits', 'published_search_changes', 'published_search_documents')`,
    sorted([
      'published_page_hits(p_language text, p_use_keys text[], p_variant_ids uuid[], p_revision_ids uuid[], p_covered_position bigint) invoker stable pinned runtime',
      'published_page_hits(p_language text, p_publication_scopes text[], p_use_keys text[], p_variant_ids uuid[], p_revision_ids uuid[], p_covered_position bigint, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid) invoker stable pinned runtime',
      'published_search_changes(p_tenant_id uuid, p_after_position bigint, p_limit integer) invoker stable pinned runtime',
      'published_search_changes(p_tenant_id uuid, p_after_position bigint, p_limit integer, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid) invoker stable pinned runtime',
      'published_search_documents(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[], p_limit integer) invoker stable pinned runtime',
      'published_search_documents(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[], p_limit integer, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid) invoker stable pinned runtime',
    ]),
  );
  yield* requireCatalogEntries(
    'role, schema and journal contract',
    sql`select 'runtime usage' as entry where has_schema_privilege('ontos_runtime', ${CONTENT_SCHEMA_NAME}, 'USAGE')
      union all
      select 'runtime create' where has_schema_privilege('ontos_runtime', ${CONTENT_SCHEMA_NAME}, 'CREATE')
      union all
      select 'public schema privilege' from pg_catalog.pg_namespace as namespace
        cross join lateral pg_catalog.aclexplode(namespace.nspacl) as acl
        where namespace.nspname = ${CONTENT_SCHEMA_NAME} and acl.grantee = 0
      union all
      select 'runtime bypasses isolation' from pg_catalog.pg_roles
        where rolname = 'ontos_runtime' and (rolsuper or rolbypassrls)
      union all
      select 'migration journal' from pg_catalog.pg_tables
        where schemaname = 'drizzle' and tablename = '__drizzle_migrations_content'`,
    sorted(['migration journal', 'runtime usage']),
  );
  return { adminUser: connections.admin.user, typedTableCount: expectedTables.length };
});

const ContentVerifierLive = ContentDatabaseLive.pipe(
  Layer.provide(ContentPgClientLive),
  Layer.provide(Layer.succeed(OwnerDatabasePool, DATABASE_POOLS.operator)),
  Layer.provide(
    Layer.mergeAll(
      Layer.effect(DatabaseConfig, loadDatabaseConnectionPair().pipe(Effect.map(({ admin }) => admin))),
      Reactivity.layer,
    ),
  ),
);

// The operator entry point: the composed layers are built once for the verification and released after it.
const program = Effect.scoped(
  Effect.gen(function* runContentVerifier() {
    const services = yield* Layer.build(ContentVerifierLive);
    const { typedTableCount } = yield* verification.pipe(Effect.provideContext(services));
    yield* Console.log(`Verified ${typedTableCount} typed tables in PostgreSQL schema ${CONTENT_SCHEMA_NAME}`);
  }),
);

export const databaseVerification = Layer.effectDiscard(program);
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
