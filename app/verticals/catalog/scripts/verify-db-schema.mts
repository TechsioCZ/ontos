// @effect-diagnostics globalConsole:off nodeBuiltinImport:off -- Operator-only database verification adapts the PostgreSQL driver at the infrastructure edge; expires: 2027-03-31.
import { fileURLToPath } from 'node:url';
import { NodeFileSystem } from '@effect/platform-node';
import { FileSystem } from 'effect/FileSystem';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PgClient } from '@effect/sql-pg';
import { Array as EffectArray, Console, Effect, Exit, Layer, Order, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { compareCatalogTables } from '../src/database/catalog.ts';
import { CATALOG_SCHEMA_NAME, CATALOG_TABLES } from '../src/database/schema.ts';
import { CATALOG_DISCOVERY_FENCE_DEPENDENCIES } from '../src/persistence/discovery-fence-dependencies.ts';
import {
  CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION,
  CATALOG_DISCOVERY_FENCE_ADVANCE_TRIGGER,
  CATALOG_DISCOVERY_FENCE_BASIS_FUNCTION,
  CATALOG_DISCOVERY_FENCE_BOUNDARY_FUNCTION,
  CATALOG_DISCOVERY_FENCE_RESTORE_FUNCTION,
  catalogDiscoveryFenceFunctionName,
  catalogDiscoveryFenceStatements,
  catalogDiscoveryFenceTriggerName,
} from '../src/persistence/discovery-fence-sql.ts';

class CatalogSchemaVerificationError extends Schema.TaggedError<CatalogSchemaVerificationError>()(
  'CatalogSchemaVerificationError',
  { reason: Schema.String },
) {}

const expectedColumns = EffectArray.sort(
  CATALOG_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.columns.map((column) => `${config.name}.${column.name}`);
  }),
  Order.String,
);

const pointersAreCurrent = (pointers: {
  assignment_mismatch: number;
  attribute_definition_mismatch: number;
  attribute_value_mismatch: number;
  axis_mismatch: number;
  brand_mismatch: number;
  category_mismatch: number;
  commercial_gtin_mismatch: number;
  commercial_sku_mismatch: number;
  configuration_activation_mismatch: number;
  configuration_definition_mismatch: number;
  controlled_value_mismatch: number;
  counter_mismatch: number;
  manufacturer_mismatch: number;
  media_assignment_mismatch: number;
  media_set_mismatch: number;
  package_mismatch: number;
  package_option_mismatch: number;
  package_unit_mismatch: number;
  package_unit_reference_mismatch: number;
  product_brand_mismatch: number;
  product_locale_mismatch: number;
  product_size_usage_mismatch: number;
  relationship_mismatch: number;
  set_composition_mismatch: number;
  source_override_mismatch: number;
  type_mismatch: number;
  unit_rule_mismatch: number;
  variant_axis_integrity_mismatch: number;
  variant_locale_mismatch: number;
  variant_mismatch: number;
  variant_unit_mismatch: number;
}) => Object.values(pointers).every((count) => count === 0);

interface InfrastructureRow {
  readonly forced_rls: number;
  readonly foreign_key_count: number;
  readonly journal_count: number;
  readonly policy_count: number;
  readonly result_snapshot_guard_count: number;
  readonly trigger_count: number;
  readonly validated_combination_count: number;
}
const infrastructureCounts = (row: InfrastructureRow | undefined) =>
  row === undefined
    ? undefined
    : [
        row.forced_rls,
        row.journal_count,
        row.policy_count,
        row.result_snapshot_guard_count,
        row.trigger_count,
        row.validated_combination_count,
        row.foreign_key_count,
      ];
const sameInventory = (actual: readonly number[] | undefined, expected: readonly number[]) =>
  actual !== undefined &&
  actual.length === expected.length &&
  actual.every((value, index) => value === expected[index]);

const sourceEnter = 'enter_search_source_statement';
const sourceRejectTruncate = 'reject_search_source_truncate';
/** One change fence on each table a publication answer reads that no discovery trigger covers. */
const publicationFenceTriggerCount = 22;

const sourceTriggers = [
  ...CATALOG_DISCOVERY_FENCE_DEPENDENCIES.flatMap(({ table }) => [
    [table, 'catalog_search_source_enter', sourceEnter, 30, false],
    ...(['insert', 'update', 'delete'] as const).map((operation, index) => [
      table,
      catalogDiscoveryFenceTriggerName(table, operation),
      catalogDiscoveryFenceFunctionName(table),
      [4, 16, 8][index],
      false,
    ]),
  ]),
  ...[
    ...CATALOG_DISCOVERY_FENCE_DEPENDENCIES.map(({ table }) => table),
    'discovery_localized_label_revisions',
    'discovery_unit_binding_revisions',
  ].map((table) => [table, 'catalog_search_source_reject_truncate', sourceRejectTruncate, 34, false]),
  ['search_source_impacts', CATALOG_DISCOVERY_FENCE_ADVANCE_TRIGGER, CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION, 5, true],
];
const sourceRoutines = [
  ...CATALOG_DISCOVERY_FENCE_DEPENDENCIES.map(({ table }) => [
    catalogDiscoveryFenceFunctionName(table),
    '',
    true,
    false,
  ]),
  ...[
    sourceEnter,
    sourceRejectTruncate,
    CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION,
    CATALOG_DISCOVERY_FENCE_RESTORE_FUNCTION,
  ].map((name) => [name, '', true, false]),
  [CATALOG_DISCOVERY_FENCE_BASIS_FUNCTION, '', false, true],
  [CATALOG_DISCOVERY_FENCE_BOUNDARY_FUNCTION, 'uuid,timestamptz', false, true],
];

export const verifyDiscoverySourceFence = Effect.fn('verifyDiscoverySourceFence')(function* verifyDiscoverySourceFence(
  client: PgClient.PgClient,
) {
  const statements = catalogDiscoveryFenceStatements();
  const bodies = sourceRoutines.map(
    ([name]) =>
      statements
        .find((statement) => statement.includes(`CREATE FUNCTION "catalog"."${name}"(`))
        ?.split('$function$')[1] ?? null,
  );
  const [sourceFence] = yield* client
    .unsafe<{ index_valid: boolean; valid: boolean }>(
      `with expected_triggers(relation, trigger_name, routine, event_mask, deferred) as (values
      ${sourceTriggers
        .map(
          ([relation, name, routine, mask, deferred]) =>
            `('catalog.${relation}'::regclass, '${name}', 'catalog.${routine}()'::regprocedure, ${mask}, ${deferred})`,
        )
        .join(',\n      ')}
    ), expected_routines(routine, definer, runtime_execute, body) as (values
      ${sourceRoutines
        .map(
          ([name, args, definer, executable], index) =>
            `('catalog.${name}(${args})'::regprocedure, ${definer}, ${executable}, $${index + 1}::text)`,
        )
        .join(',\n      ')}
    ) select
      not exists (select 1 from expected_triggers e where not exists (
        select 1 from pg_trigger t where t.tgrelid=e.relation and t.tgname=e.trigger_name
          and t.tgfoid=e.routine and t.tgtype=e.event_mask and t.tgenabled='O' and not t.tgisinternal
          and t.tgdeferrable=e.deferred and t.tginitdeferred=e.deferred
          and t.tgoldtable is not distinct from case when e.event_mask in (8,16) then 'old_rows'::name end
          and t.tgnewtable is not distinct from case when e.event_mask in (4,16) then 'new_rows'::name end
          and case when e.deferred then
            regexp_replace(split_part(split_part(lower(pg_get_triggerdef(t.oid)), ' when ', 2), ' execute function ', 1), '[()[:space:]"]', '', 'g') = 'new.epochisnull'
            else t.tgqual is null end))
      and not exists (select 1 from expected_routines e where not exists (
        select 1 from pg_proc p where p.oid=e.routine and p.prosecdef=e.definer
          and p.proowner=(select relowner from pg_catalog.pg_class where oid='catalog.search_source_epochs'::regclass)
          and p.prosrc=e.body and p.proconfig=array['search_path=pg_catalog, pg_temp']
          and has_function_privilege('ontos_runtime',p.oid,'EXECUTE')=e.runtime_execute
          and e.runtime_execute = exists (
            select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            where a.grantee='ontos_runtime'::regrole and a.privilege_type='EXECUTE' and not a.is_grantable)
          and not exists (select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            where a.grantee<>p.proowner and not (
              e.runtime_execute and a.grantee='ontos_runtime'::regrole
                and a.privilege_type='EXECUTE' and not a.is_grantable)))) as valid,
      exists(select 1 from pg_index i join pg_class c on c.oid=i.indexrelid
        join pg_am am on am.oid=c.relam
        where i.indrelid='catalog.search_source_impacts'::regclass
          and c.relname='catalog_search_source_impacts_epoch_idx'
          and am.amname='btree' and i.indnkeyatts=3 and i.indnatts=3
          and i.indisvalid and not i.indisunique and i.indpred is null and i.indexprs is null
          and (select array_agg(a.attname::text order by key.ordinality)
            from unnest(i.indkey::int2[]) with ordinality as key(attnum, ordinality)
            join pg_attribute a on a.attrelid=i.indrelid and a.attnum=key.attnum)
            = array['tenant_id','epoch','impact_seq']::text[]) as index_valid`,
      bodies,
    )
    .pipe(
      Effect.mapError(
        () => new CatalogSchemaVerificationError({ reason: 'Unable to inspect Catalog discovery change fence' }),
      ),
    );
  if (sourceFence?.valid !== true) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Catalog discovery change fence triggers, definer configuration or execution grants mismatch',
    });
  }
  if (sourceFence?.index_valid !== true) {
    yield* new CatalogSchemaVerificationError({ reason: 'Catalog discovery source impact epoch index mismatch' });
  }
});

/**
 * The owner-published reads of Search's Category projection: keyed or paged, invoker rights, STABLE, a pinned
 * search path, executable by the shared runtime and by no one else.
 */
export const verifyPublicCategoryDocumentReads = Effect.fn('verifyPublicCategoryDocumentReads')(
  function* verifyPublicCategoryDocumentReads(client: PgClient.PgClient) {
    const [reads] = yield* client
      .unsafe<{ index_valid: boolean; valid: boolean }>(
        `select coalesce(array_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
            || case when p.prosecdef then ' definer' else ' invoker' end
            || case when p.provolatile = 's' then ' stable' else '' end
            || case when p.proconfig = array['search_path=pg_catalog, pg_temp'] then ' pinned' else '' end
            || case when has_function_privilege('ontos_runtime', p.oid, 'EXECUTE') then ' runtime' else '' end
            || case when exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
              where a.grantee = 0) then ' public' else '' end
            order by p.proname), '{}')
            = array[
              'public_category_changes(p_tenant_id uuid, p_after_epoch bigint, p_edges_after timestamp with time zone, p_limit integer) invoker stable pinned runtime',
              'public_category_documents(p_tenant_id uuid, p_locale text, p_after uuid, p_ids uuid[], p_limit integer) invoker stable pinned runtime',
              'public_category_hits(p_locale text, p_ids uuid[], p_label_revisions integer[], p_covered_epoch bigint) invoker stable pinned runtime'
            ] as valid,
          exists (select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
            join pg_am am on am.oid = c.relam
            where i.indrelid = 'catalog.search_source_impacts'::regclass
              and c.relname = 'catalog_search_source_impacts_category_epoch_idx'
              and am.amname = 'btree' and i.indnkeyatts = 3 and i.indnatts = 3
              and i.indisvalid and not i.indisunique and i.indexprs is null
              and pg_get_expr(i.indpred, i.indrelid) = '(shared_kind = ''CATEGORY''::text)'
              and (select array_agg(a.attname::text order by key.ordinality)
                from unnest(i.indkey::int2[]) with ordinality as key(attnum, ordinality)
                join pg_attribute a on a.attrelid = i.indrelid and a.attnum = key.attnum)
                = array['tenant_id', 'epoch', 'impact_seq']::text[]) as index_valid
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'catalog'
            and p.proname in ('public_category_changes', 'public_category_documents', 'public_category_hits')`,
      )
      .pipe(
        Effect.mapError(
          () => new CatalogSchemaVerificationError({ reason: 'Unable to inspect Catalog public Category reads' }),
        ),
      );
    if (reads?.valid !== true) {
      yield* new CatalogSchemaVerificationError({
        reason: 'Catalog public Category reads differ in signature, rights, volatility, search path or grants',
      });
    }
    if (reads?.index_valid !== true) {
      yield* new CatalogSchemaVerificationError({ reason: 'Catalog Category impact epoch index mismatch' });
    }
  },
);

const verification = Effect.gen(function* verifyCatalogDatabase() {
  const configuration = yield* loadDatabaseConnectionPair();
  const client = yield* PgClient.makeClient({ url: Redacted.make(configuration.admin.connectionString) }).pipe(
    Effect.mapError(() => new CatalogSchemaVerificationError({ reason: 'Unable to connect to the Catalog database' })),
  );
  const inspect = <Row extends object>(reason: string, statement: string) =>
    client.unsafe<Row>(statement).pipe(Effect.mapError(() => new CatalogSchemaVerificationError({ reason })));
  // Typed Drizzle definitions define the complete inventory; catalog queries verify deployment metadata only.
  for (const table of CATALOG_TABLES) {
    const config = getTableConfig(table);
    yield* inspect(`Catalog table ${config.name} is unavailable`, `select * from "catalog"."${config.name}" limit 0`);
  }
  const tables = yield* inspect<{ table_name: string }>(
    'Unable to inspect Catalog tables',
    "select table_name from information_schema.tables where table_schema = 'catalog' and table_type = 'BASE TABLE' order by table_name",
  );
  const difference = compareCatalogTables(tables.map((row) => `${CATALOG_SCHEMA_NAME}.${row.table_name}`));
  if (difference.missing.length > 0 || difference.unexpected.length > 0) {
    yield* new CatalogSchemaVerificationError({
      reason: `Catalog table mismatch; missing=[${difference.missing.join(', ')}], unexpected=[${difference.unexpected.join(', ')}]`,
    });
  }
  const columns = yield* inspect<{ column_name: string; table_name: string }>(
    'Unable to inspect Catalog columns',
    "select table_name, column_name from information_schema.columns where table_schema = 'catalog' order by table_name, column_name",
  );
  const actualColumns = EffectArray.sort(
    columns.map((row) => `${row.table_name}.${row.column_name}`),
    Order.String,
  );
  if (
    actualColumns.length !== expectedColumns.length ||
    actualColumns.some((column, index) => column !== expectedColumns[index])
  ) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Catalog column inventory does not match the typed schema',
    });
  }
  const [gateway] = yield* client.unsafe<{ readonly valid: boolean }>(`select (
  (select count(*) = 1 from pg_catalog.pg_class relation join pg_catalog.pg_namespace ns on ns.oid=relation.relnamespace
    where ns.nspname='catalog' and relation.relname='gateway_assertion_redemptions' and relation.relkind='r'
      and not relation.relrowsecurity and not relation.relforcerowsecurity)
  and (select count(*) = 5 from information_schema.columns where table_schema='catalog' and table_name='gateway_assertion_redemptions'
    and is_nullable='NO' and ((column_name in ('issuer','audience') and data_type='text')
      or (column_name='jti' and data_type='uuid')
      or (column_name in ('expires_at','redeemed_at') and data_type='timestamp with time zone')))
  and (select count(*) = 1 from pg_catalog.pg_constraint c join pg_catalog.pg_class t on t.oid=c.conrelid
    join pg_catalog.pg_namespace ns on ns.oid=t.relnamespace where ns.nspname='catalog' and t.relname='gateway_assertion_redemptions'
      and c.contype='u' and pg_catalog.pg_get_constraintdef(c.oid)='UNIQUE (issuer, audience, jti)')
  and (select count(*) = 1 from pg_catalog.pg_indexes where schemaname='catalog' and tablename='gateway_assertion_redemptions'
    and indexdef like '% USING btree (expires_at)')
  and has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','SELECT')
  and has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','INSERT')
  and has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','DELETE')
  and not has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','UPDATE')
  and not has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','REFERENCES')
  and not has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','TRUNCATE')
  and not has_table_privilege('ontos_runtime','catalog.gateway_assertion_redemptions','TRIGGER')
  and not exists(select 1 from pg_catalog.pg_class t join pg_catalog.pg_namespace ns on ns.oid=t.relnamespace,
    lateral pg_catalog.aclexplode(coalesce(t.relacl,pg_catalog.acldefault('r',t.relowner))) acl
    where ns.nspname='catalog' and t.relname='gateway_assertion_redemptions' and acl.grantee=0)
  and not exists(select 1 from pg_catalog.pg_roles where rolname='ontos_runtime' and (rolsuper or rolbypassrls))
) as valid`);
  if (gateway?.valid !== true) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Gateway assertion redemption shape, replay identity, expiry index or exact privileges mismatch',
    });
  }
  const infrastructure = yield* inspect<{
    forced_rls: number;
    foreign_key_count: number;
    journal_count: number;
    policy_count: number;
    result_snapshot_guard_count: number;
    trigger_count: number;
    validated_combination_count: number;
  }>(
    'Unable to inspect Catalog security metadata',
    `select
      (select count(*)::integer from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='catalog' and c.relkind='r' and c.relrowsecurity and c.relforcerowsecurity) forced_rls,
      (select count(*)::integer from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='drizzle' and c.relname='__drizzle_migrations_catalog') journal_count,
      (select count(*)::integer from pg_policy p join pg_class c on c.oid=p.polrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='catalog') policy_count,
      (select count(*)::integer from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='catalog' and not t.tgisinternal) trigger_count,
      (select count(*)::integer from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='catalog' and c.relname='catalog_result_snapshots'
          and t.tgname='catalog_result_snapshots_append_only' and t.tgenabled='O'
          and (t.tgtype & 16) = 16 and (t.tgtype & 8) = 8) result_snapshot_guard_count,
      (select count(*)::integer from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='catalog' and k.contype='f') foreign_key_count,
      (select count(*)::integer from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='catalog' and c.relname='product_variants' and k.conname='catalog_product_variants_combination_ck' and k.convalidated) validated_combination_count`,
  );
  const [row] = infrastructure;
  const expectedPolicyCount = CATALOG_TABLES.reduce((count, table) => count + getTableConfig(table).policies.length, 0);
  const expectedForeignKeyCount = CATALOG_TABLES.reduce(
    (count, table) => count + getTableConfig(table).foreignKeys.length,
    0,
  );
  // Existing guards, the Product creation classification fence, the two Package Option ledger append-only
  // guards (name and tax category), two commit-coupled inventory triggers and, for each of the three
  // discovery authority families: append-only and ordered decisions, immutable head identity and the
  // two commit-time head-names-latest-decision guards.
  // Supplementary facts add identity and append-only guards; Category source correlations add one more,
  // and so do the source fact heads.
  const expectedTriggerCount = 106 + sourceTriggers.length + publicationFenceTriggerCount;
  const tenantFreeTables = new Set(['gateway_assertion_redemptions', 'standard_symbol_conversions']);
  const expectedInfrastructure = [
    CATALOG_TABLES.filter((table) => !tenantFreeTables.has(getTableConfig(table).name)).length,
    1,
    expectedPolicyCount,
    1,
    expectedTriggerCount,
    1,
    expectedForeignKeyCount,
  ];
  if (!sameInventory(infrastructureCounts(row), expectedInfrastructure)) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Catalog RLS, journal, trigger, or foreign-key inventory differs from its migration',
    });
  }
  const [inventoryFence] = yield* inspect<{ valid: boolean }>(
    'Unable to inspect Catalog Product inventory fence',
    `select
      (select count(*)=2 from pg_trigger t
        where t.tgrelid='catalog.products'::regclass
          and t.tgname in ('catalog_products_inventory_insert','catalog_products_inventory_lifecycle')
          and t.tgdeferrable and t.tginitdeferred and t.tgenabled='O'
          and t.tgfoid='catalog.advance_product_inventory_epoch()'::regprocedure
          and ((t.tgname='catalog_products_inventory_insert' and t.tgtype=5)
            or (t.tgname='catalog_products_inventory_lifecycle' and t.tgtype=17
              and pg_get_triggerdef(t.oid) like '%lifecycle_state%'
              and pg_get_triggerdef(t.oid) not like '%current_revision%')))
      and (select p.prosecdef and p.proconfig=array['search_path=pg_catalog, pg_temp']
        and not exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE')
        from pg_proc p where p.oid='catalog.advance_product_inventory_epoch()'::regprocedure)
      and has_table_privilege('ontos_runtime','catalog.product_inventory_epochs','SELECT')
      and not has_table_privilege('ontos_runtime','catalog.product_inventory_epochs','INSERT,UPDATE,DELETE,TRUNCATE')
      and not has_table_privilege('ontos_runtime','catalog.products','TRUNCATE')
      and exists(select 1 from pg_trigger t where t.tgrelid='catalog.products'::regclass
        and t.tgname='catalog_products_identity_immutable' and t.tgenabled='O')
      and exists(select 1 from pg_trigger t where t.tgrelid='catalog.product_revisions'::regclass
        and t.tgname='catalog_product_creation_classification_fence' and t.tgenabled='O'
        and t.tgtype=5 and t.tgfoid='catalog.initialize_classification_fence()'::regprocedure)
      as valid`,
  );
  yield* Schema.decodeUnknownEffect(Schema.Struct({ valid: Schema.Literal(true) }))(inventoryFence).pipe(
    Effect.mapError(
      () =>
        new CatalogSchemaVerificationError({
          reason: 'Catalog Product inventory fence, classification fence or immutable identity guard differs',
        }),
    ),
  );
  // Catalog's standard symbol facts: tenant-free reference rows without RLS, exactly the two length
  // facts the migration records, readable by the runtime and writable by no one but a migration.
  const [standardSymbolConversions] = yield* inspect<{ valid: boolean }>(
    'Unable to inspect Catalog standard symbol conversions',
    `select
      (select count(*) = 1 from pg_catalog.pg_class relation join pg_catalog.pg_namespace ns on ns.oid=relation.relnamespace
        where ns.nspname='catalog' and relation.relname='standard_symbol_conversions' and relation.relkind='r'
          and not relation.relrowsecurity and not relation.relforcerowsecurity)
      and not exists(select 1 from pg_catalog.pg_policy p where p.polrelid='catalog.standard_symbol_conversions'::regclass)
      and (select count(*) = 1 from pg_catalog.pg_constraint c where c.conrelid='catalog.standard_symbol_conversions'::regclass
        and c.contype='p' and c.conname='catalog_standard_symbol_conversions_pk'
        and pg_catalog.pg_get_constraintdef(c.oid)='PRIMARY KEY (measured_quantity, from_symbol, to_symbol)')
      and (select count(*) = 2 from pg_catalog.pg_constraint c where c.conrelid='catalog.standard_symbol_conversions'::regclass
        and c.contype='c' and c.convalidated
        and c.conname in ('catalog_standard_symbol_conversions_text_ck','catalog_standard_symbol_conversions_ratio_ck'))
      and (select count(*) = 2 and bool_and(
          (s.measured_quantity, s.from_symbol, s.to_symbol, s.numerator, s.denominator)
            in (('length','cm','mm','10','1'), ('length','mm','cm','1','10')))
        from catalog.standard_symbol_conversions s)
      and has_table_privilege('ontos_runtime','catalog.standard_symbol_conversions','SELECT')
      and not has_table_privilege('ontos_runtime','catalog.standard_symbol_conversions','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      and not has_any_column_privilege('ontos_runtime','catalog.standard_symbol_conversions','INSERT,UPDATE,REFERENCES')
      and not exists(select 1 from pg_catalog.pg_class t,
        lateral pg_catalog.aclexplode(coalesce(t.relacl,pg_catalog.acldefault('r',t.relowner))) acl
        where t.oid='catalog.standard_symbol_conversions'::regclass and acl.grantee=0)
      as valid`,
  );
  yield* Schema.decodeUnknownEffect(Schema.Struct({ valid: Schema.Literal(true) }))(standardSymbolConversions).pipe(
    Effect.mapError(
      () =>
        new CatalogSchemaVerificationError({
          reason: 'Catalog standard symbol conversions differ in shape, rows, row security or exact privileges',
        }),
    ),
  );
  const [publicationFence] = yield* inspect<{ valid: boolean }>(
    'Unable to inspect Catalog publication source fence',
    `select
      (select count(*)=${publicationFenceTriggerCount} from pg_trigger t
        where t.tgname='catalog_publication_source_fence'
          and t.tgdeferrable and t.tginitdeferred and t.tgenabled='O' and t.tgtype=29
          and t.tgfoid='catalog.advance_publication_source_epoch()'::regprocedure
          and not has_table_privilege('ontos_runtime',t.tgrelid,'TRUNCATE'))
      and (select p.prosecdef and p.proconfig=array['search_path=pg_catalog, pg_temp']
        and not exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE')
        from pg_proc p where p.oid='catalog.advance_publication_source_epoch()'::regprocedure)
      and has_table_privilege('ontos_runtime','catalog.publication_source_epochs','SELECT')
      and not has_table_privilege('ontos_runtime','catalog.publication_source_epochs','INSERT,UPDATE,DELETE,TRUNCATE')
      as valid`,
  );
  yield* Schema.decodeUnknownEffect(Schema.Struct({ valid: Schema.Literal(true) }))(publicationFence).pipe(
    Effect.mapError(() => new CatalogSchemaVerificationError({ reason: 'Catalog publication source fence differs' })),
  );
  yield* verifyDiscoverySourceFence(client);
  yield* verifyPublicCategoryDocumentReads(client);
  const [discoveryAuthority] = yield* inspect<{ valid: boolean }>(
    'Unable to inspect Catalog discovery authority storage',
    `select
      (select count(*)=2 from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='catalog' and c.relkind='r'
          and c.relname in ('search_source_epochs','search_source_impacts')
          and has_table_privilege('ontos_runtime',c.oid,'SELECT')
          and not has_table_privilege('ontos_runtime',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
          and not has_any_column_privilege('ontos_runtime',c.oid,'INSERT,UPDATE'))
      and (select count(*)=3 from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='catalog' and c.relkind='r'
          and c.relname in ('discovery_field_grant_revisions','discovery_localized_label_revisions',
            'discovery_unit_binding_revisions')
          and has_table_privilege('ontos_runtime',c.oid,'SELECT')
          and has_table_privilege('ontos_runtime',c.oid,'INSERT')
          and not has_table_privilege('ontos_runtime',c.oid,'UPDATE,DELETE,TRUNCATE')
          and exists(select 1 from pg_trigger t
            where t.tgrelid=c.oid and t.tgname='catalog_'||c.relname||'_append_only' and t.tgenabled='O'
              and t.tgfoid='catalog.reject_ledger_mutation()'::regprocedure
              and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 8) = 8 and (t.tgtype & 16) = 16)
          and exists(select 1 from pg_trigger t
            where t.tgrelid=c.oid and t.tgname='catalog_'||c.relname||'_ordered_append' and t.tgenabled='O'
              and t.tgfoid='catalog.require_discovery_decision_successor()'::regprocedure
              and t.tgconstraint=0 and t.tgtype=7 and t.tgnargs=1)
          and exists(select 1 from pg_trigger t
            where t.tgrelid=c.oid and t.tgname='catalog_'||c.relname||'_head_advanced' and t.tgenabled='O'
              and t.tgfoid='catalog.validate_discovery_head_current()'::regprocedure
              and t.tgconstraint<>0 and t.tgdeferrable and t.tginitdeferred and t.tgtype=5))
      and (select count(*)=3 from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='catalog' and c.relkind='r'
          and c.relname in ('discovery_field_grants','discovery_localized_labels','discovery_unit_bindings')
          and exists(select 1 from pg_trigger t
            where t.tgrelid=c.oid and t.tgname='catalog_'||c.relname||'_identity_immutable' and t.tgenabled='O'
              and t.tgfoid='catalog.protect_discovery_head_identity()'::regprocedure
              and t.tgtype=31)
          and exists(select 1 from pg_trigger t
            where t.tgrelid=c.oid and t.tgname='catalog_'||c.relname||'_current_revision_valid'
              and t.tgenabled='O' and t.tgfoid='catalog.validate_discovery_head_current()'::regprocedure
              and t.tgconstraint<>0 and t.tgdeferrable and t.tginitdeferred and t.tgtype=21))
      and (select count(*)=3 and bool_and(not p.prosecdef and p.proconfig is null)
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='catalog'
          and p.proname in ('protect_discovery_head_identity','require_discovery_decision_successor',
            'validate_discovery_head_current'))
      and exists(select 1 from pg_constraint k join pg_index i on i.indexrelid=k.conindid
        where k.conrelid='catalog.discovery_field_grants'::regclass
          and k.conname='catalog_discovery_field_grants_head_uk' and k.contype='u' and k.convalidated
          and i.indisunique and i.indisvalid and i.indnullsnotdistinct
          and (select array_agg(a.attname::text order by key.ordinality)
            from unnest(k.conkey) with ordinality as key(attnum, ordinality)
            join pg_attribute a on a.attrelid=k.conrelid and a.attnum=key.attnum)
            = array['tenant_id','scope','field','resource_type','resource_id','attribute_definition_id',
              'member_variant_id','use','language']::text[])
      and (select array_agg(c.relname::text order by c.relname)
        from pg_index i join pg_class c on c.oid=i.indexrelid
        where i.indrelid='catalog.search_source_impacts'::regclass and i.indisvalid and not i.indisprimary)
        = array['catalog_search_source_impacts_category_epoch_idx','catalog_search_source_impacts_epoch_idx',
          'catalog_search_source_impacts_pending_idx','catalog_search_source_impacts_statement_idx']::text[]
      and (select a.attidentity='a' and a.atttypid='bigint'::regtype from pg_attribute a
        where a.attrelid='catalog.search_source_impacts'::regclass and a.attname='impact_seq')
      and (select a.attnotnull and not a.atthasdef and a.atttypid='bigint'::regtype from pg_attribute a
        where a.attrelid='catalog.search_source_impacts'::regclass and a.attname='statement_id'
          and not a.attisdropped)
      and (select not has_sequence_privilege('ontos_runtime',c.oid,'USAGE,SELECT,UPDATE')
          and not exists(select 1 from aclexplode(c.relacl) acl where acl.grantee=0)
        from pg_class c where c.oid='catalog.search_source_impacts_impact_seq_seq'::regclass and c.relkind='S')
      and not exists(select 1 from pg_constraint k
        where k.conrelid='catalog.search_source_epochs'::regclass and k.contype='f')
      and exists(select 1 from pg_constraint k
        where k.conrelid='catalog.search_source_epochs'::regclass and k.contype='c' and k.convalidated
          and k.conname='catalog_search_source_epochs_epoch_ck'
          and pg_get_expr(k.conbin,k.conrelid) = '(epoch > 0)')
      as valid`,
  );
  yield* Schema.decodeUnknownEffect(Schema.Struct({ valid: Schema.Literal(true) }))(discoveryAuthority).pipe(
    Effect.mapError(
      () =>
        new CatalogSchemaVerificationError({
          reason: 'Catalog discovery heads, immutable owner decisions or read-only source stamps differ',
        }),
    ),
  );
  const mediaPositionGuards = yield* inspect<{ valid: boolean }>(
    'Unable to inspect Catalog media commit-time position uniqueness',
    `select (
      k.contype = 'u' and k.condeferrable and k.condeferred and k.convalidated
      and i.indisunique and i.indisvalid and i.indisready and not i.indnullsnotdistinct
      and i.indpred is null
      and (select array_agg(a.attname::text order by key.ordinality)
        from unnest(k.conkey) with ordinality as key(attnum, ordinality)
        join pg_attribute a on a.attrelid=k.conrelid and a.attnum=key.attnum)
        = array['tenant_id','assignment_set_id','resource_kind','active_position']::text[]
      and exists (select 1 from pg_attribute a join pg_attrdef d
        on d.adrelid=a.attrelid and d.adnum=a.attnum
        where a.attrelid=k.conrelid and a.attname='active_position'
          and a.attgenerated='s' and not a.attnotnull and a.atttypid='integer'::regtype
          and translate(regexp_replace(pg_get_expr(d.adbin,d.adrelid), '[[:space:]]', '', 'g'), '()"', '')
            = 'CASEWHENstate=''ACTIVE''::textTHENpositionELSENULL::integerEND')
      and not exists (select 1 from pg_class old_index join pg_namespace old_ns
        on old_ns.oid=old_index.relnamespace
        where old_ns.nspname='catalog' and old_index.relname='catalog_media_assignments_active_position_uk')
    ) valid
    from pg_constraint k join pg_class c on c.oid=k.conrelid
      join pg_namespace n on n.oid=c.relnamespace join pg_index i on i.indexrelid=k.conindid
    where n.nspname='catalog' and c.relname='catalog_media_assignments'
      and k.conname='catalog_media_assignments_active_position_commit_uk'`,
  );
  if (mediaPositionGuards.length !== 1 || mediaPositionGuards[0]?.valid !== true) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Catalog media final-position uniqueness is not the expected deferred generated-key constraint',
    });
  }
  yield* Effect.gen(function* verifySetPublishedHeadGuard() {
    const fs = yield* FileSystem;
    const setHeadSql = yield* fs
      .readFileString(
        fileURLToPath(
          new URL('../drizzle/20261020103114_set_successor_publication_head/migration.sql', import.meta.url),
        ),
      )
      .pipe(
        Effect.mapError(
          () => new CatalogSchemaVerificationError({ reason: 'Catalog Set head migration is unreadable' }),
        ),
      );
    const expectedSetHeadBody = setHeadSql.split('AS $$')[1]?.split('$$;')[0];
    const setHeadGuards = yield* inspect<{ body: string; retained_trigger: boolean }>(
      'Unable to inspect the Catalog Set published-head guard',
      `select p.prosrc as body,
        (t.tgdeferrable and t.tginitdeferred and t.tgenabled='O' and t.tgtype=21
          and t.tgconstraint<>0 and not t.tgisinternal and not p.prosecdef
          and p.proconfig is null and p.prorettype='trigger'::regtype
          and p.pronargs=0 and l.lanname='plpgsql') as retained_trigger
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        join pg_language l on l.oid=p.prolang
        join pg_trigger t on t.tgfoid=p.oid
        join pg_class c on c.oid=t.tgrelid
        join pg_namespace tn on tn.oid=c.relnamespace
        where n.nspname='catalog' and p.proname='validate_set_composition_current'
          and tn.nspname='catalog' and c.relname='set_compositions'
          and t.tgname='catalog_set_compositions_current_revision_valid'`,
    );
    const [setHeadGuard] = setHeadGuards;
    if (
      expectedSetHeadBody === undefined ||
      setHeadGuards.length !== 1 ||
      setHeadGuard === undefined ||
      !setHeadGuard.retained_trigger ||
      setHeadGuard.body.trim() !== expectedSetHeadBody.trim()
    ) {
      yield* new CatalogSchemaVerificationError({
        reason: 'Catalog Set published-head function or deferred trigger differs',
      });
    }
  });
  const creationReasons = yield* inspect<{ definition: string; is_nullable: string; table_name: string }>(
    'Unable to inspect Catalog creation reason guards',
    `select col.table_name,col.is_nullable,pg_get_constraintdef(k.oid,true) as definition
       from information_schema.columns col
       join pg_namespace n on n.nspname=col.table_schema
       join pg_class c on c.relnamespace=n.oid and c.relname=col.table_name
       join pg_constraint k on k.conrelid=c.oid and k.conname='catalog_'||col.table_name||'_reason_ck'
       where col.table_schema='catalog' and col.table_name in ('product_revisions','product_variant_revisions')
         and col.column_name='reason'`,
  );
  if (
    creationReasons.length !== 2 ||
    creationReasons.some(
      (reasonGuard) =>
        reasonGuard.is_nullable !== 'YES' ||
        !reasonGuard.definition.includes("'CREATED'") ||
        !reasonGuard.definition.includes('reason IS NOT NULL') ||
        !reasonGuard.definition.includes('reason IS NULL'),
    )
  ) {
    yield* new CatalogSchemaVerificationError({ reason: 'Catalog CREATED-only nullable reason guards are absent' });
  }
  const skuIndex = yield* inspect<{ index_definition: string }>(
    'Unable to inspect Catalog SKU uniqueness',
    `select pg_get_indexdef(i.indexrelid) index_definition
        from pg_index i join pg_class c on c.oid=i.indexrelid
        join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='catalog' and c.relname='catalog_sku_reservations_binary_code_uk' and i.indisunique and i.indisvalid`,
  );
  if (
    skuIndex.length !== 1 ||
    skuIndex[0]?.index_definition.includes('(tenant_id, normalized_code COLLATE "C")') !== true
  ) {
    yield* new CatalogSchemaVerificationError({ reason: 'Catalog SKU tenant-wide binary uniqueness is absent' });
  }
  const skuCodes = yield* inspect<{ display_code: string; normalized_code: string }>(
    'Unable to inspect Catalog SKU normalization',
    `select display_code, normalized_code
        from catalog.commercial_sku_reservations
        union all
        select display_code, normalized_code from catalog.commercial_sku_assignment_revisions`,
  );
  if (skuCodes.some(({ display_code, normalized_code }) => display_code.trim().toUpperCase() !== normalized_code)) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Catalog SKU normalization differs from the application rule',
    });
  }
  const currentPointers = yield* inspect<{
    assignment_mismatch: number;
    attribute_definition_mismatch: number;
    attribute_value_mismatch: number;
    axis_mismatch: number;
    brand_mismatch: number;
    category_mismatch: number;
    commercial_gtin_mismatch: number;
    commercial_sku_mismatch: number;
    configuration_activation_mismatch: number;
    configuration_definition_mismatch: number;
    controlled_value_mismatch: number;
    counter_mismatch: number;
    manufacturer_mismatch: number;
    media_assignment_mismatch: number;
    media_set_mismatch: number;
    package_mismatch: number;
    package_option_mismatch: number;
    package_unit_mismatch: number;
    package_unit_reference_mismatch: number;
    product_brand_mismatch: number;
    product_locale_mismatch: number;
    product_size_usage_mismatch: number;
    relationship_mismatch: number;
    set_composition_mismatch: number;
    source_override_mismatch: number;
    type_mismatch: number;
    unit_rule_mismatch: number;
    variant_axis_integrity_mismatch: number;
    variant_locale_mismatch: number;
    variant_mismatch: number;
    variant_unit_mismatch: number;
  }>(
    'Unable to inspect Catalog revision pointers',
    `select
      (select count(*)::integer from catalog.commercial_sku_reservations s where not exists
        (select 1 from catalog.commercial_sku_assignment_revisions r
          where r.tenant_id=s.tenant_id and r.normalized_code=s.normalized_code
            and r.revision=s.current_revision and r.display_code=s.display_code
            and r.product_id=s.product_id and r.variant_id=s.variant_id
            and r.package_definition_id is not distinct from s.package_definition_id and r.state=s.state)
        or s.current_revision <> (select max(r.revision) from catalog.commercial_sku_assignment_revisions r
          where r.tenant_id=s.tenant_id and r.normalized_code=s.normalized_code)) commercial_sku_mismatch,
      (select count(*)::integer from catalog.commercial_gtin_assignments g where not exists
        (select 1 from catalog.commercial_gtin_assignment_revisions r
          where r.tenant_id=g.tenant_id and r.gtin=g.gtin and r.revision=g.current_revision
            and r.product_id=g.product_id and r.variant_id=g.variant_id
            and r.package_definition_id is not distinct from g.package_definition_id and r.state=g.state)
        or g.current_revision <> (select max(r.revision) from catalog.commercial_gtin_assignment_revisions r
          where r.tenant_id=g.tenant_id and r.gtin=g.gtin)) commercial_gtin_mismatch,
      (select count(*)::integer from catalog.brands b where not exists
        (select 1 from catalog.brand_revisions r where r.tenant_id=b.tenant_id and r.brand_id=b.brand_id
          and r.revision=b.current_revision and r.name=b.name and r.lifecycle_state=b.lifecycle_state)
        or b.current_revision <> (select max(r.revision) from catalog.brand_revisions r
          where r.tenant_id=b.tenant_id and r.brand_id=b.brand_id)) brand_mismatch,
      (select count(*)::integer from catalog.product_configuration_definitions d where not exists
        (select 1 from catalog.product_configuration_definition_revisions r
          where r.tenant_id=d.tenant_id and r.definition_id=d.definition_id
            and r.product_id=d.product_id and r.revision=d.current_revision)
        or d.current_revision <> (select max(r.revision) from catalog.product_configuration_definition_revisions r
          where r.tenant_id=d.tenant_id and r.definition_id=d.definition_id)) configuration_definition_mismatch,
      (select count(*)::integer from (
        select a.tenant_id, a.definition_id, a.revision, a.superseded_revision, a.effective_at,
          lag(a.revision) over (partition by a.tenant_id, a.definition_id order by a.effective_at) expected_predecessor
        from catalog.product_configuration_revision_activations a
      ) timeline
        join catalog.product_configuration_definition_revisions r
          on r.tenant_id=timeline.tenant_id and r.definition_id=timeline.definition_id
          and r.revision=timeline.revision
        where timeline.superseded_revision is distinct from timeline.expected_predecessor
          or timeline.effective_at <> r.effective_from)
      + (select count(*)::integer from catalog.product_configuration_definition_revisions r
        where not exists (select 1 from catalog.product_configuration_revision_activations a
          where a.tenant_id=r.tenant_id and a.definition_id=r.definition_id
            and a.revision=r.revision)) configuration_activation_mismatch,
      (select count(*)::integer from catalog.product_brand_assignments a where not exists
        (select 1 from catalog.product_brand_assignment_revisions r where r.tenant_id=a.tenant_id
          and r.product_id=a.product_id and r.revision=a.current_revision and r.claim_kind=a.claim_kind
          and r.brand_id is not distinct from a.brand_id and r.evidence_ref is not distinct from a.evidence_ref)
        or a.current_revision <> (select max(r.revision) from catalog.product_brand_assignment_revisions r
          where r.tenant_id=a.tenant_id and r.product_id=a.product_id)) product_brand_mismatch,
      (select count(*)::integer from catalog.manufacturer_relations m where not exists
        (select 1 from catalog.manufacturer_relation_revisions r where r.tenant_id=m.tenant_id
          and r.relation_id=m.relation_id and r.revision=m.current_revision
          and r.product_id is not distinct from m.product_id and r.variant_id is not distinct from m.variant_id
          and r.target_kind=m.target_kind and r.target_id=m.target_id and r.disposition=m.disposition
          and r.effective_from is not distinct from m.effective_from and r.effective_to is not distinct from m.effective_to
          and r.reason=m.reason and r.evidence_refs=m.evidence_refs)
        or m.current_revision <> (select max(r.revision) from catalog.manufacturer_relation_revisions r
          where r.tenant_id=m.tenant_id and r.relation_id=m.relation_id)) manufacturer_mismatch,
      (select count(*)::integer from catalog.product_type_assignments a
        where not exists (select 1 from catalog.product_type_assignment_events e
          where e.tenant_id=a.tenant_id and e.product_id=a.product_id
            and e.assignment_revision=a.assignment_revision
            and e.next_product_type_id=a.product_type_id
            and not exists (select 1 from catalog.product_type_assignment_events newer
              where newer.tenant_id=e.tenant_id and newer.product_id=e.product_id
                and newer.assignment_revision > e.assignment_revision)))
      + (select count(*)::integer from catalog.product_type_assignment_events e
        where e.next_product_type_id is not null
          and not exists (select 1 from catalog.product_type_assignment_events newer
            where newer.tenant_id=e.tenant_id and newer.product_id=e.product_id
              and newer.assignment_revision > e.assignment_revision)
          and not exists (select 1 from catalog.product_type_assignments a
            where a.tenant_id=e.tenant_id and a.product_id=e.product_id
              and a.assignment_revision=e.assignment_revision and a.product_type_id=e.next_product_type_id)) assignment_mismatch,
      (select count(*)::integer from catalog.product_types t
        where not exists (select 1 from catalog.product_type_revisions r
          where r.tenant_id=t.tenant_id and r.product_type_id=t.product_type_id and r.revision=t.current_revision)
          or t.current_revision <> (select max(r.revision) from catalog.product_type_revisions r
            where r.tenant_id=t.tenant_id and r.product_type_id=t.product_type_id)) type_mismatch,
      (select count(*)::integer from catalog.attribute_definitions d
        where not exists (select 1 from catalog.attribute_definition_revisions r
          where r.tenant_id=d.tenant_id and r.attribute_definition_id=d.attribute_definition_id
            and r.revision=d.current_revision and r.name=d.name and r.value_kind=d.value_kind
            and r.meaning=d.meaning and r.controlled_value_kind is not distinct from d.controlled_value_kind
            and r.multiplicity=d.multiplicity and r.applicable_levels=d.applicable_levels
            and r.measured_quantity is not distinct from d.measured_quantity
            and r.canonical_unit is not distinct from d.canonical_unit
            and r.minimum_value is not distinct from d.minimum_value
            and r.maximum_value is not distinct from d.maximum_value
            and r.decimal_places is not distinct from d.decimal_places
            and r.allows_unknown=d.allows_unknown and r.allows_not_applicable=d.allows_not_applicable
            and r.allows_none=d.allows_none)) attribute_definition_mismatch,
      (select count(*)::integer from catalog.controlled_attribute_values v
        where not exists (select 1 from catalog.controlled_attribute_value_revisions r
          where r.tenant_id=v.tenant_id and r.controlled_attribute_value_id=v.controlled_attribute_value_id
            and r.attribute_definition_id=v.attribute_definition_id and r.revision=v.current_revision
            and r.name=v.name and r.meaning=v.meaning and r.specialization=v.specialization
            and r.lifecycle_state=v.lifecycle_state
            and r.color_group is not distinct from v.color_group
            and r.swatch_system is not distinct from v.swatch_system
            and r.swatch_code is not distinct from v.swatch_code
            and r.preview_hex is not distinct from v.preview_hex
            and r.preview_evidence_ref is not distinct from v.preview_evidence_ref)) controlled_value_mismatch,
      (select count(*)::integer from catalog.attribute_value_sets s
        where not exists (select 1 from catalog.attribute_value_revisions r
          where r.tenant_id=s.tenant_id and r.attribute_value_set_id=s.attribute_value_set_id
            and r.revision=s.current_revision and r.change_kind=s.current_state)
          or s.current_revision <> (select max(r.revision) from catalog.attribute_value_revisions r
            where r.tenant_id=s.tenant_id and r.attribute_value_set_id=s.attribute_value_set_id)
          or (s.current_state='REMOVED' and exists (select 1 from catalog.attribute_value_items i
            where i.tenant_id=s.tenant_id and i.attribute_value_set_id=s.attribute_value_set_id))) attribute_value_mismatch,
      (select count(*)::integer from catalog.product_relationships p
        where not exists (select 1 from catalog.product_relationship_revisions r
          where r.tenant_id=p.tenant_id and r.relationship_id=p.relationship_id
            and r.revision=p.current_revision and r.relationship_type=p.relationship_type
            and r.source_product_id is not distinct from p.source_product_id
            and r.source_variant_id is not distinct from p.source_variant_id
            and r.target_product_id is not distinct from p.target_product_id
            and r.target_variant_id is not distinct from p.target_variant_id
            and r.effective_from is not distinct from p.effective_from
            and r.effective_to is not distinct from p.effective_to)
          or p.current_revision <> (select max(r.revision) from catalog.product_relationship_revisions r
            where r.tenant_id=p.tenant_id and r.relationship_id=p.relationship_id)) relationship_mismatch,
      (select count(*)::integer from catalog.set_compositions s
        where not exists (select 1 from catalog.set_composition_revisions r
          where r.tenant_id=s.tenant_id and r.composition_id=s.composition_id
            and r.product_id=s.product_id and r.variant_id=s.variant_id
            and r.revision=s.current_revision
            and (s.current_revision > 1 or (r.effective_from <= now()
              and (r.effective_to is null or r.effective_to > now()))))
          or exists (select 1 from catalog.set_composition_revisions r
            where r.tenant_id=s.tenant_id and r.composition_id=s.composition_id
              and r.revision=s.current_revision and r.lifecycle_state='ACTIVE'
              and (select count(*) from catalog.set_composition_components c
                where c.tenant_id=r.tenant_id and c.composition_id=r.composition_id
                  and c.revision=r.revision) < 2)) set_composition_mismatch,
      (select count(*)::integer from catalog.product_variants v
        where not exists (select 1 from catalog.product_variant_revisions r
          where r.tenant_id=v.tenant_id and r.variant_id=v.variant_id and r.revision=v.current_revision
            and r.product_id=v.product_id and r.lifecycle_state=v.lifecycle_state
            and r.combination_key is not distinct from v.combination_key
            and r.combination_axis_revision is not distinct from v.combination_axis_revision)
          or v.current_revision <> (select max(r.revision) from catalog.product_variant_revisions r
            where r.tenant_id=v.tenant_id and r.variant_id=v.variant_id)) variant_mismatch,
      (select count(*)::integer from catalog.product_variant_axes a
        where not exists (select 1 from catalog.product_variant_axis_events e
          where e.tenant_id=a.tenant_id and e.product_id=a.product_id and e.axis_revision=a.axis_revision
            and e.attribute_definition_ids[a.ordinal + 1] = a.attribute_definition_id)
          or a.axis_revision <> (select max(e.axis_revision) from catalog.product_variant_axis_events e
            where e.tenant_id=a.tenant_id and e.product_id=a.product_id)) axis_mismatch,
      (select count(*)::integer from catalog.product_variants v
        where v.lifecycle_state='ACTIVE' and (v.combination_key is null
          or v.combination_axis_revision is null or length(v.combination_key) <> 64
          or v.combination_key !~ '^[0-9a-f]{64}$'
          or v.combination_axis_revision is distinct from (
            select max(e.axis_revision) from catalog.product_variant_axis_events e
            where e.tenant_id=v.tenant_id and e.product_id=v.product_id)))
      + (select count(*)::integer from catalog.product_variant_axis_events e
        where array_position(e.attribute_definition_ids, null) is not null
          or cardinality(e.attribute_definition_ids) <> (
            select count(distinct x.id) from unnest(e.attribute_definition_ids) as x(id))
          or (e.axis_revision = (select max(later.axis_revision) from catalog.product_variant_axis_events later
            where later.tenant_id=e.tenant_id and later.product_id=e.product_id)
            and e.attribute_definition_ids is distinct from coalesce((
              select array_agg(a.attribute_definition_id order by a.ordinal)
              from catalog.product_variant_axes a
              where a.tenant_id=e.tenant_id and a.product_id=e.product_id), array[]::uuid[])))
      + (select count(*)::integer from catalog.product_variant_axes a
        where not exists (select 1 from catalog.product_variant_axis_events e
          where e.tenant_id=a.tenant_id and e.product_id=a.product_id
            and e.axis_revision=a.axis_revision)) variant_axis_integrity_mismatch,
      (select count(*)::integer from catalog.product_categories c
        where not exists (select 1 from catalog.product_category_events e
          where e.tenant_id=c.tenant_id and e.category_id=c.category_id
            and e.category_revision=c.current_revision
            and e.next_name=c.name and e.next_lifecycle_state=c.lifecycle_state
            and e.next_parent_category_id is not distinct from c.parent_category_id
            and coalesce(e.next_position,0)=c.position and coalesce(e.next_hidden,false)=c.hidden
            and e.change_kind in ('CREATED','RENAMED','REVISED','MOVED','RETIRED','REACTIVATED'))
          or c.current_revision <> (select max(e.category_revision) from catalog.product_category_events e
            where e.tenant_id=c.tenant_id and e.category_id=c.category_id
              and e.change_kind in ('CREATED','RENAMED','REVISED','MOVED','RETIRED','REACTIVATED'))) category_mismatch,
      (select count(*)::integer from catalog.package_definitions d
        where not exists (select 1 from catalog.package_content_revisions r
          where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id
            and r.revision=d.current_revision and r.product_id=d.product_id and r.variant_id=d.variant_id
            and r.lifecycle_state=d.lifecycle_state)
          or d.current_revision <> (select max(r.revision) from catalog.package_content_revisions r
            where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id)) package_mismatch,
      (select count(*)::integer from catalog.package_definitions d
        where (d.current_option_revision=0 and d.option_state<>'NOT_SELECTABLE')
          or (d.current_option_revision>0 and (
            not exists (select 1 from catalog.package_option_role_revisions r
              where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id
                and r.revision=d.current_option_revision and r.state=d.option_state
                and r.product_id=d.product_id and r.variant_id=d.variant_id)
            or d.current_option_revision <> (select max(r.revision) from catalog.package_option_role_revisions r
              where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id)))
          or (d.current_option_revision=0 and exists (select 1 from catalog.package_option_role_revisions r
            where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id))) package_option_mismatch,
      (select count(*)::integer from catalog.product_units u
        where not exists (select 1 from catalog.product_unit_rule_revisions r
          where r.tenant_id=u.tenant_id and r.unit_id=u.unit_id and r.revision=u.current_rule_revision
            and r.lifecycle_state=u.lifecycle_state)
          or u.current_rule_revision <> (select max(r.revision) from catalog.product_unit_rule_revisions r
            where r.tenant_id=u.tenant_id and r.unit_id=u.unit_id)) unit_rule_mismatch,
      (select count(*)::integer from catalog.variant_unit_divisibility d
        where not exists (select 1 from catalog.variant_unit_divisibility_revisions r
          where r.tenant_id=d.tenant_id and r.variant_id=d.variant_id and r.revision=d.current_revision
            and r.unit_id=d.unit_id and r.divisible=d.divisible)
          or d.current_revision <> (select max(r.revision) from catalog.variant_unit_divisibility_revisions r
            where r.tenant_id=d.tenant_id and r.variant_id=d.variant_id)) variant_unit_mismatch,
      (select count(*)::integer from catalog.catalog_local_override_heads h
        where not exists (select 1 from catalog.catalog_local_override_revisions r
          where r.tenant_id=h.tenant_id and r.target_kind=h.target_kind and r.target_id=h.target_id
            and r.fact_key=h.fact_key and r.revision=h.latest_revision and r.lifecycle=h.lifecycle)
          or h.latest_revision <> (select max(r.revision) from catalog.catalog_local_override_revisions r
            where r.tenant_id=h.tenant_id and r.target_kind=h.target_kind and r.target_id=h.target_id
              and r.fact_key=h.fact_key)
          or (h.lifecycle='ACTIVE' and h.active_revision is distinct from h.latest_revision)
          or (h.lifecycle='RELEASED' and h.active_revision is not null))
      + (select count(*)::integer from catalog.catalog_local_override_revisions r
        where not exists (select 1 from catalog.catalog_local_override_heads h
          where h.tenant_id=r.tenant_id and h.target_kind=r.target_kind and h.target_id=r.target_id
            and h.fact_key=r.fact_key)) source_override_mismatch,
      (select count(*)::integer from catalog.package_unit_divisibility d
        where not exists (select 1 from catalog.package_unit_divisibility_revisions r
          where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id
            and r.revision=d.current_revision and r.unit_id=d.unit_id and r.divisible=d.divisible)
          or d.current_revision <> (select max(r.revision) from catalog.package_unit_divisibility_revisions r
            where r.tenant_id=d.tenant_id and r.package_definition_id=d.package_definition_id)) package_unit_mismatch,
      (select count(*)::integer from catalog.package_content_revisions c
        where c.unit_resource_type <> 'commerce.catalog.product-unit'
          or not exists (select 1 from catalog.product_units u
            where u.tenant_id=c.tenant_id and u.unit_id=c.unit_resource_id)) package_unit_reference_mismatch,
      (select count(*)::integer from catalog.product_localized_facts f
        where not exists (select 1 from catalog.product_localized_fact_revisions r
          where r.tenant_id=f.tenant_id and r.product_id=f.product_id and r.locale=f.locale
            and r.revision=f.current_revision and r.state=f.state
            and r.name is not distinct from f.name and r.description is not distinct from f.description)
          or f.current_revision <> (select max(r.revision) from catalog.product_localized_fact_revisions r
            where r.tenant_id=f.tenant_id and r.product_id=f.product_id and r.locale=f.locale)) product_locale_mismatch,
      (select count(*)::integer from catalog.variant_localized_facts f
        where not exists (select 1 from catalog.variant_localized_fact_revisions r
          where r.tenant_id=f.tenant_id and r.product_id=f.product_id and r.variant_id=f.variant_id
            and r.locale=f.locale and r.revision=f.current_revision and r.state=f.state
            and r.name is not distinct from f.name and r.description is not distinct from f.description)
          or f.current_revision <> (select max(r.revision) from catalog.variant_localized_fact_revisions r
            where r.tenant_id=f.tenant_id and r.product_id=f.product_id and r.variant_id=f.variant_id
              and r.locale=f.locale)) variant_locale_mismatch,
      (select count(*)::integer from catalog.catalog_media_assignment_sets s
        where not exists (select 1 from catalog.catalog_media_assignment_set_revisions r
          where r.tenant_id=s.tenant_id and r.assignment_set_id=s.assignment_set_id
            and r.revision=s.current_revision)
          or s.current_revision <> (select max(r.revision) from catalog.catalog_media_assignment_set_revisions r
            where r.tenant_id=s.tenant_id and r.assignment_set_id=s.assignment_set_id)) media_set_mismatch,
      (select count(*)::integer from catalog.catalog_media_assignments a
        where not exists (select 1 from catalog.catalog_media_assignment_revisions r
          where r.tenant_id=a.tenant_id and r.assignment_id=a.assignment_id
            and r.assignment_set_id=a.assignment_set_id and r.revision=a.current_revision
            and r.resource_kind=a.resource_kind and r.owner_module_id=a.owner_module_id
            and r.owner_resource_type=a.owner_resource_type and r.owner_resource_id=a.owner_resource_id
            and r.owner_tenant_id=a.owner_tenant_id and r.purpose=a.purpose
            and r.position=a.position and r.state=a.state)
          or a.current_revision <> (select max(r.revision) from catalog.catalog_media_assignment_revisions r
            where r.tenant_id=a.tenant_id and r.assignment_id=a.assignment_id)) media_assignment_mismatch,
      (select count(*)::integer from catalog.product_size_usage_sets s
        where s.current_revision <> (select max(r.revision) from catalog.product_size_usage_revisions r
          where r.tenant_id=s.tenant_id and r.product_id=s.product_id)
          or exists (
            (select i.position, i.size_value_id from catalog.product_size_usage_items i
              where i.tenant_id=s.tenant_id and i.product_id=s.product_id
             except
             select ri.position, ri.size_value_id from catalog.product_size_usage_revision_items ri
              where ri.tenant_id=s.tenant_id and ri.product_id=s.product_id and ri.revision=s.current_revision)
            union all
            (select ri.position, ri.size_value_id from catalog.product_size_usage_revision_items ri
              where ri.tenant_id=s.tenant_id and ri.product_id=s.product_id and ri.revision=s.current_revision
             except
             select i.position, i.size_value_id from catalog.product_size_usage_items i
              where i.tenant_id=s.tenant_id and i.product_id=s.product_id)
          )) product_size_usage_mismatch,
      (select count(*)::integer from catalog.product_category_hierarchy_revisions h
        where h.hierarchy_revision <> coalesce((select max(e.hierarchy_revision)
          from catalog.product_category_events e where e.tenant_id=h.tenant_id
          and e.change_kind in ('CREATED','RENAMED','REVISED','MOVED','RETIRED','REACTIVATED')), 0)
        or h.assignment_revision <> coalesce((select max(e.assignment_revision)
          from catalog.product_category_events e where e.tenant_id=h.tenant_id
          and e.change_kind in ('ASSIGNED','UNASSIGNED')), 0)) counter_mismatch`,
  );
  const [pointers] = currentPointers;
  if (pointers === undefined || !pointersAreCurrent(pointers)) {
    yield* new CatalogSchemaVerificationError({
      reason: 'Catalog Current revision pointers or category counters differ from durable events',
    });
  }
  yield* Console.log('Verified Catalog database schema, columns, and security metadata');
}).pipe(Effect.scoped, Effect.tapError(Console.error));

export const databaseVerification = Layer.effectDiscard(verification).pipe(
  Layer.provide(Reactivity.layer),
  Layer.provide(NodeFileSystem.layer),
);
if (import.meta.main) {
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(databaseVerification)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
