import { DATABASE_POOLS, loadDatabaseConnectionPair, openDatabasePool } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Effect, Layer, Order, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import {
  COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES,
  COMMERCE_SEARCH_SCHEMA_NAME,
  COMMERCE_SEARCH_TENANT_TABLES,
} from '../src/database/schema.ts';

import { configurationLaneRoutines } from '../src/configuration/lifecycle/lane-routines.ts';
import { runRoutines } from '../src/projection/run/routines.sql.ts';

class CommerceSearchSchemaInvalid extends Schema.TaggedError<CommerceSearchSchemaInvalid>()(
  'CommerceSearchSchemaInvalid',
  { reason: Schema.String },
) {}

interface Verdict {
  readonly valid: boolean;
}

const requireValid = (result: Verdict | undefined, reason: string) =>
  result?.valid === true ? Effect.void : Effect.fail(new CommerceSearchSchemaInvalid({ reason }));

interface PolicyRow {
  readonly command: string;
  readonly name: string;
  readonly permissive: string;
  readonly reading: string | null;
  readonly relation: string;
  readonly roles: string;
  readonly writing: string | null;
}

const LINE_BREAK = '\n';
const SQL_LITERAL_QUOTE = "'";
const RUNTIME_ROLE = 'ontos_runtime';
const TENANT_PREDICATE = "tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid";

const qualified = (table: string) => `${COMMERCE_SEARCH_SCHEMA_NAME}.${table}`;
const commaList = (values: readonly string[]) => EffectArray.sort(values, Order.String).join(',');
const lineList = (values: readonly string[]) => EffectArray.sort(values, Order.String).join(LINE_BREAK);
const columnNames = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name).join(', ');

/**
 * A predicate as PostgreSQL deparses it, without its added casts, brackets and keyword case. The
 * contents of string literals are kept exactly.
 */
const normalizePredicate = (predicate: string | null | undefined): string =>
  (predicate ?? '')
    .split(SQL_LITERAL_QUOTE)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replaceAll('"', '')
            .replaceAll('(', '')
            .replaceAll(')', '')
            .replaceAll('::text', '')
            .replaceAll(/\s+/gu, ' ')
            .toLowerCase(),
    )
    .join(SQL_LITERAL_QUOTE)
    .trim();

const policyLine = (policy: PolicyRow) =>
  [
    policy.relation,
    policy.name,
    policy.command.toUpperCase(),
    policy.permissive,
    policy.roles,
    normalizePredicate(policy.reading),
    normalizePredicate(policy.writing),
  ].join('|');

const tenantTableConfigs = COMMERCE_SEARCH_TENANT_TABLES.map((table) => getTableConfig(table));
const tenantTableNames = tenantTableConfigs.map(({ name }) => name);
const expectedColumns = commaList(
  tenantTableConfigs.flatMap((config) =>
    config.columns.map((column) => `${config.name}.${column.name}:${column.getSQLType()}:${column.notNull}`),
  ),
);
/**
 * The stored constants that let a composite foreign key pin a property of the referenced row. They
 * are stated here, not read from the table definitions, so a lost generation expression is caught.
 */
const GENERATED_CONSTANTS = [
  { column: 'validation_outcome', table: 'configuration_activations', value: 'READY' },
  { column: 'lexicon_kind', table: 'configuration_revisions', value: 'LEXICON' },
  { column: 'merchandising_kind', table: 'configuration_revisions', value: 'MERCHANDISING' },
  { column: 'options_kind', table: 'configuration_revisions', value: 'OPTIONS' },
] as const;
/** Each constant as PostgreSQL stores it: a STORED generated column with a text literal expression. */
const expectedGeneratedColumns = commaList(
  GENERATED_CONSTANTS.map(({ column, table, value }) => `${table}.${column}:s:'${value}'::text`),
);
const expectedTables = commaList(COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES.map(({ table }) => table));
const SELLER_PREDICATE = `${TENANT_PREDICATE} and selling_legal_entity_id = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
const childPredicate = (child: string, parent: string, parentKey: string) =>
  `${TENANT_PREDICATE} and exists (select 1 from ${qualified(parent)} where ${parent}.tenant_id = ${child}.tenant_id and ${parent}.${parentKey} = ${child}.${parentKey})`;
const projectionPredicates = new Map([
  ['discovery_group_units', SELLER_PREDICATE],
  ['discovery_slices', SELLER_PREDICATE],
  ['projection_runners', SELLER_PREDICATE],
  ['slice_lanes', childPredicate('slice_lanes', 'discovery_slices', 'slice_id')],
  ['slice_run_pages', childPredicate('slice_run_pages', 'slice_runs', 'run_id')],
  ['slice_runs', childPredicate('slice_runs', 'slice_lanes', 'lane_id')],
]);
/** Every policy by name, command and role; USING and WITH CHECK are compared separately. */
const expectedPolicies = lineList([
  ...tenantTableConfigs.flatMap((config) =>
    projectionPredicates.has(config.name)
      ? []
      : config.policies.map((policy) =>
          policyLine({
            command: policy.for ?? '',
            name: policy.name,
            permissive: 'PERMISSIVE',
            reading: policy.using === undefined ? null : TENANT_PREDICATE,
            relation: config.name,
            roles: RUNTIME_ROLE,
            writing: policy.withCheck === undefined ? null : TENANT_PREDICATE,
          }),
        ),
  ),
  ...Array.from(projectionPredicates, ([relation, reading]) =>
    policyLine({
      command: 'SELECT',
      name: `commerce_search_${relation}_seller_select`,
      permissive: 'PERMISSIVE',
      reading,
      relation,
      roles: RUNTIME_ROLE,
      writing: null,
    }),
  ),
]);
/** Every declared key and reference by definition, and every declared check by name (the slices' group pointers too). */
const expectedConstraints = new Set(
  tenantTableConfigs.flatMap((config) => [
    ...config.columns.flatMap(({ name, primary }) => (primary ? [`${config.name}:PRIMARY KEY (${name})`] : [])),
    ...config.primaryKeys.map(({ columns }) => `${config.name}:PRIMARY KEY (${columnNames(columns)})`),
    ...config.uniqueConstraints.map(
      ({ columns, nullsNotDistinct }) =>
        `${config.name}:UNIQUE ${nullsNotDistinct ? 'NULLS NOT DISTINCT ' : ''}(${columnNames(columns)})`,
    ),
    ...config.foreignKeys.map((foreignKey) => {
      const reference = foreignKey.reference();
      const target = `${getTableConfig(reference.foreignTable).name}(${columnNames(reference.foreignColumns)})`;
      return `${config.name}:FOREIGN KEY (${columnNames(reference.columns)}) REFERENCES ${target} ON DELETE RESTRICT`;
    }),
    ...config.checks.map(({ name }) => `${config.name}:CHECK ${name}`),
  ]),
);

/** The Guest slice is B2C and names no company; a company slice is B2B and names exactly one. */
const DISCOVERY_AUDIENCE_CHECK = normalizePredicate(
  "CHECK (channel = 'B2C' and subject_class = 'GUEST' and counterparty_id is null)" +
    " or (channel = 'B2B' and subject_class = 'COUNTERPARTY' and counterparty_id is not null)",
);

const verifyReplayTable = Effect.gen(function* verifyCommerceSearchReplayTable() {
  const sql = yield* PgClient.PgClient;
  const [result] = yield* sql<Verdict>`
    select (
      not relation.relrowsecurity and not relation.relforcerowsecurity
      and exists (
        select from pg_constraint
        where conrelid = relation.oid and contype = 'u'
          and pg_get_constraintdef(oid) = 'UNIQUE (issuer, audience, jti)'
      )
      and exists (
        select from pg_indexes
        where schemaname = 'commerce_search' and tablename = 'gateway_assertion_redemptions'
          and indexdef like '% USING btree (expires_at)'
      )
      and has_schema_privilege('ontos_runtime', 'commerce_search', 'USAGE')
      and has_table_privilege('ontos_runtime', relation.oid, 'SELECT')
      and has_table_privilege('ontos_runtime', relation.oid, 'INSERT')
      and has_table_privilege('ontos_runtime', relation.oid, 'DELETE')
      and not exists (
        select from aclexplode(coalesce(relation.relacl, acldefault('r', relation.relowner))) as acl
        where acl.grantee = 0 or (
          acl.grantee = 'ontos_runtime'::regrole and acl.privilege_type not in ('SELECT', 'INSERT', 'DELETE')
        )
      )
      and 4 = (
        select count(*) from pg_attribute where attrelid = relation.oid and attnum > 0 and not attisdropped and attnotnull
          and (attname, atttypid) in (
            ('issuer', 'text'::regtype), ('audience', 'text'::regtype),
            ('jti', 'uuid'::regtype), ('expires_at', 'timestamp with time zone'::regtype)
          )
      )
    ) as valid
    from pg_class as relation where relation.oid = to_regclass('commerce_search.gateway_assertion_redemptions')
  `;
  return yield* requireValid(result, 'Commerce Search assertion replay table or grants mismatch');
});

/** The schema holds exactly the declared tables; the tenant tables hold exactly the declared typed columns. */
const verifyInventory = Effect.gen(function* verifyCommerceSearchInventory() {
  const sql = yield* PgClient.PgClient;
  const [result] = yield* sql<Verdict>`
    select (
      ${expectedTables} = (
        select string_agg(relation.relname::text, ',' order by relation.relname::text collate "C")
        from pg_class as relation join pg_namespace as namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = ${COMMERCE_SEARCH_SCHEMA_NAME} and relation.relkind in ('r', 'p')
      )
      and ${expectedColumns} = (
        select string_agg(described.line, ',' order by described.line collate "C")
        from (
          select relation.relname::text || '.' || attribute.attname::text || ':'
            || format_type(attribute.atttypid, attribute.atttypmod) || ':' || attribute.attnotnull::text as line
          from pg_attribute as attribute
            join pg_class as relation on relation.oid = attribute.attrelid
            join pg_namespace as namespace on namespace.oid = relation.relnamespace
          where namespace.nspname = ${COMMERCE_SEARCH_SCHEMA_NAME} and relation.relkind in ('r', 'p')
            and relation.relname <> 'gateway_assertion_redemptions'
            and attribute.attnum > 0 and not attribute.attisdropped
        ) as described
      )
      and array['projection_runners:0', 'slice_runs:<none>'] = (
        select array_agg(relation.relname::text || ':' || coalesce(pg_get_expr(defaults.adbin, defaults.adrelid), '<none>')
          order by relation.relname)
        from pg_attribute as attribute
          join pg_class as relation on relation.oid = attribute.attrelid
          join pg_namespace as namespace on namespace.oid = relation.relnamespace
          left join pg_attrdef as defaults on defaults.adrelid = relation.oid and defaults.adnum = attribute.attnum
        where namespace.nspname = ${COMMERCE_SEARCH_SCHEMA_NAME}
          and relation.relname in ('projection_runners', 'slice_runs')
          and attribute.attname = 'recovery_epoch' and not attribute.attisdropped
      )
      and not has_schema_privilege('ontos_runtime', ${COMMERCE_SEARCH_SCHEMA_NAME}, 'CREATE')
      and not exists (select from pg_roles where rolname = 'ontos_runtime' and (rolsuper or rolbypassrls))
    ) as valid
  `;
  return yield* requireValid(result, 'Commerce Search table or typed column inventory mismatch');
});

/**
 * Exactly the declared constant columns are generated, each one STORED with its exact literal: an
 * activation can cite only a READY validation and a revision slot only a section of its own kind.
 */
const verifyGeneratedConstants = Effect.gen(function* verifyCommerceSearchGeneratedConstants() {
  const sql = yield* PgClient.PgClient;
  const [result] = yield* sql<Verdict>`
    select (
      ${expectedGeneratedColumns} = (
        select string_agg(described.line, ',' order by described.line collate "C")
        from (
          select relation.relname::text || '.' || attribute.attname::text || ':' || attribute.attgenerated::text
            || ':' || coalesce(pg_get_expr(generation.adbin, generation.adrelid), '') as line
          from pg_attribute as attribute
            join pg_class as relation on relation.oid = attribute.attrelid
            join pg_namespace as namespace on namespace.oid = relation.relnamespace
            left join pg_attrdef as generation
              on generation.adrelid = attribute.attrelid and generation.adnum = attribute.attnum
          where namespace.nspname = ${COMMERCE_SEARCH_SCHEMA_NAME} and relation.relkind in ('r', 'p')
            and attribute.attnum > 0 and not attribute.attisdropped and attribute.attgenerated <> ''
        ) as described
      )
    ) as valid
  `;
  return yield* requireValid(result, 'Commerce Search generated constant column mismatch');
});

/** Every tenant table decodes through its typed definition. */
const verifyTypedReads = Effect.gen(function* verifyCommerceSearchTypedReads() {
  const executor = yield* makeWithDefaults();
  return yield* Effect.forEach(
    COMMERCE_SEARCH_TENANT_TABLES,
    (table) =>
      executor
        .select()
        .from(table)
        .limit(0)
        .pipe(
          Effect.mapError(
            () =>
              new CommerceSearchSchemaInvalid({
                reason: `Commerce Search typed read failed on ${getTableConfig(table).name}`,
              }),
          ),
        ),
    { discard: true },
  );
});

/** Forced RLS, the tenant key leading the primary key, and no access for PUBLIC. */
const verifyTenantTable = Effect.fn('CommerceSearch.verifyTenantTable')(function* verifyTenantTable(table: string) {
  const sql = yield* PgClient.PgClient;
  const [result] = yield* sql<Verdict>`
    select (
      relation.relrowsecurity and relation.relforcerowsecurity
      and exists (
        select from pg_attribute
        where attrelid = relation.oid and attname = 'tenant_id' and atttypid = 'uuid'::regtype and attnotnull
      )
      and exists (
        select from pg_index as key join pg_attribute as lead
          on lead.attrelid = key.indrelid and lead.attnum = key.indkey[0]
        where key.indrelid = relation.oid and key.indisprimary and key.indisvalid and lead.attname = 'tenant_id'
      )
      and not exists (
        select from aclexplode(coalesce(relation.relacl, acldefault('r', relation.relowner))) as acl
        where acl.grantee = 0
      )
    ) as valid
    from pg_class as relation where relation.oid = to_regclass(${qualified(table)})
  `;
  return yield* requireValid(result, `Commerce Search tenant RLS mismatch on ${table}`);
});

/**
 * Exactly the declared policies exist in the schema. Each one is compared by table, name, command
 * and role, with the expected tenant or seller predicate and no extra permissive paths.
 */
const verifyTenantPolicies = Effect.gen(function* verifyCommerceSearchTenantPolicies() {
  const sql = yield* PgClient.PgClient;
  const policies = yield* sql.withTransaction(
    Effect.gen(function* readPolicies() {
      // Force schema-qualified ancestry relations in PostgreSQL's deparsed policy expressions.
      yield* sql`set local search_path = pg_catalog`;
      return yield* sql<PolicyRow>`
    select policy.tablename::text as relation, policy.policyname::text as name, policy.cmd as command,
      policy.permissive, array_to_string(policy.roles, ',') as roles, policy.qual as reading,
      policy.with_check as writing
    from pg_policies as policy
    where policy.schemaname = ${COMMERCE_SEARCH_SCHEMA_NAME}
    `;
    }),
  );
  return yield* requireValid(
    { valid: lineList(policies.map(policyLine)) === expectedPolicies },
    'Commerce Search tenant policy name, command, role or predicate mismatch',
  );
});

/**
 * The runtime role holds exactly the declared privileges, directly and effectively: a privilege
 * inherited from another role (MAINTAIN included) or granted on a column of immutable history fails
 * the verification. PUBLIC holds nothing on the table and nothing on any of its columns.
 */
const verifyRuntimePrivileges = Effect.fn('CommerceSearch.verifyRuntimePrivileges')(function* verifyRuntimePrivileges(
  table: string,
  privileges: readonly string[],
) {
  const sql = yield* PgClient.PgClient;
  const expected = commaList(privileges);
  const [result] = yield* sql<Verdict>`
    with privilege_sets as (
      select
        array['DELETE', 'INSERT', 'MAINTAIN', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'] as table_ops,
        array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as column_ops
    )
    select (
      ${expected} = (
        select string_agg(acl.privilege_type, ',' order by acl.privilege_type collate "C")
        from aclexplode(coalesce(relation.relacl, acldefault('r', relation.relowner))) as acl
        where acl.grantee = 'ontos_runtime'::regrole
      )
      and not exists (
        select from aclexplode(coalesce(relation.relacl, acldefault('r', relation.relowner))) as acl
        where acl.grantee = 0
      )
      and not exists (
        select from pg_attribute as attribute cross join lateral aclexplode(attribute.attacl) as acl
        where attribute.attrelid = relation.oid and attribute.attnum > 0 and not attribute.attisdropped
          and attribute.attacl is not null and acl.grantee = 0
      )
      and ${expected} = (
        select string_agg(operation, ',' order by operation collate "C")
        from unnest(privilege_sets.table_ops) as operation
        where has_table_privilege('ontos_runtime', relation.oid, operation)
      )
      and has_any_column_privilege('ontos_runtime', relation.oid, 'INSERT') = (${expected} like '%INSERT%')
      and has_any_column_privilege('ontos_runtime', relation.oid, 'UPDATE') = (${expected} like '%UPDATE%')
      and not has_any_column_privilege('ontos_runtime', relation.oid, 'REFERENCES')
      and not exists (
        select from unnest(privilege_sets.table_ops) as operation
        where has_table_privilege('ontos_runtime', relation.oid, operation || ' WITH GRANT OPTION')
      )
      and not exists (
        select from unnest(privilege_sets.column_ops) as operation
        where has_any_column_privilege('ontos_runtime', relation.oid, operation || ' WITH GRANT OPTION')
      )
    ) as valid
    from pg_class as relation cross join privilege_sets where relation.oid = to_regclass(${qualified(table)})
  `;
  return yield* requireValid(result, `Commerce Search runtime privileges mismatch on ${table}`);
});

/**
 * Replay keys, the linear generation chain, kind-bound sections, revision-bound READY validations
 * and tenant-bound references: every declared constraint exists, is validated and nothing else does.
 * The discovery slice natural key keeps NULLS NOT DISTINCT and its audience check ties channel,
 * subject and company. A mismatch names each differing constraint.
 */
const verifyLifecycleConstraints = Effect.gen(function* verifyCommerceSearchLifecycleConstraints() {
  const sql = yield* PgClient.PgClient;
  const constraints = yield* sql<{
    readonly definition: string;
    readonly kind: string;
    readonly name: string;
    readonly relation: string;
    readonly validated: boolean;
  }>`
    select relation.relname::text as relation, constraint_record.conname::text as name,
      constraint_record.contype::text as kind, constraint_record.convalidated as validated,
      pg_get_constraintdef(constraint_record.oid) as definition
    from pg_constraint as constraint_record
      join pg_class as relation on relation.oid = constraint_record.conrelid
      join pg_namespace as namespace on namespace.oid = relation.relnamespace
    where namespace.nspname = ${COMMERCE_SEARCH_SCHEMA_NAME}
      and relation.relname <> 'gateway_assertion_redemptions'
      and constraint_record.contype in ('c', 'f', 'p', 'u')
  `;
  const schemaPrefix = `${COMMERCE_SEARCH_SCHEMA_NAME}.`;
  const described = new Set(
    constraints.map(({ definition, kind, name, relation }) =>
      [relation, kind === 'c' ? 'CHECK '.concat(name) : definition.replaceAll(schemaPrefix, '')].join(':'),
    ),
  );
  const definitionOf = (name: string) => constraints.find((constraint) => constraint.name === name)?.definition ?? '';
  const replayKeyTables = commaList(
    constraints.flatMap(({ definition, kind, relation }) =>
      kind === 'u' && definition === 'UNIQUE (tenant_id, action_invocation_id)' ? [relation] : [],
    ),
  );
  const targetChecks = constraints.filter(
    ({ definition, name }) =>
      /^commerce_search_configuration_.*_target_ck$/u.test(name) &&
      definition.includes('jsonb_build_object(') &&
      definition.includes('IS TRUE'),
  );
  const mismatches = [
    ...[...expectedConstraints].flatMap((line) => (described.has(line) ? [] : [`missing ${line}`])),
    ...[...described].flatMap((line) => (expectedConstraints.has(line) ? [] : [`unexpected ${line}`])),
    ...constraints.flatMap(({ name, validated }) => (validated ? [] : [`not validated ${name}`])),
    ...(replayKeyTables === 'configuration_activations,configuration_revisions,configuration_validations'
      ? []
      : [`replay keys on ${replayKeyTables}`]),
    ...(definitionOf('commerce_search_configuration_activations_chain_ck').includes(
      'previous_generation = (generation - 1)',
    )
      ? []
      : ['commerce_search_configuration_activations_chain_ck definition']),
    ...(definitionOf('commerce_search_configuration_activations_source_ck').includes('source_generation < generation')
      ? []
      : ['commerce_search_configuration_activations_source_ck definition']),
    ...(targetChecks.length === 2 ? [] : [`${targetChecks.length} configuration target checks, expected 2`]),
    ...(normalizePredicate(definitionOf('commerce_search_discovery_slices_audience_ck')) === DISCOVERY_AUDIENCE_CHECK
      ? []
      : ['commerce_search_discovery_slices_audience_ck definition']),
  ];
  return yield* requireValid(
    { valid: mismatches.length === 0 },
    `Commerce Search configuration lifecycle constraints mismatch: ${mismatches.join('; ')}`,
  );
});

const verifyProjectionIndexes = Effect.gen(function* verifyCommerceSearchProjectionIndexes() {
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{ readonly columns: string; readonly name: string; readonly predicate: string }>`
    select index_relation.relname::text as name, pg_get_expr(key.indpred, key.indrelid) as predicate,
      (select string_agg(attribute.attname::text, ',' order by position.ordinality)
       from unnest(key.indkey) with ordinality as position(attnum, ordinality)
       join pg_attribute as attribute on attribute.attrelid = key.indrelid and attribute.attnum = position.attnum
      ) as columns
    from pg_index as key
    join pg_class as index_relation on index_relation.oid = key.indexrelid
    where key.indrelid in (
        to_regclass(${qualified('discovery_group_units')}),
        to_regclass(${qualified('slice_lanes')}),
        to_regclass(${qualified('slice_runs')})
      )
      and key.indisunique and key.indisvalid and key.indisready and key.indimmediate
      and key.indpred is not null and key.indexprs is null and key.indnatts = key.indnkeyatts
  `;
  const expected = lineList([
    "commerce_search_discovery_group_units_non_retired_uk:tenant_id,selling_legal_entity_id,storefront_app_id,language_tag,group_kind,profile_fingerprint:state <> 'RETIRED'",
    "commerce_search_slice_lanes_non_retired_uk:tenant_id,slice_id,profile_fingerprint,attribute_role_bindings:state <> 'RETIRED'",
    "commerce_search_slice_runs_running_uk:tenant_id,lane_id:status = 'RUNNING'",
  ]);
  const actual = lineList(
    rows.map(({ columns, name, predicate }) => `${name}:${columns}:${normalizePredicate(predicate)}`),
  );
  return yield* requireValid(
    { valid: actual === expected },
    'Commerce Search projection partial unique indexes mismatch',
  );
});

const verifyLaneCoreBasis = Effect.gen(function* verifyCommerceSearchLaneCoreBasis() {
  const sql = yield* PgClient.PgClient;
  const [result] = yield* sql<Verdict>`
    select exists (
      select from pg_constraint
      where conrelid = to_regclass(${qualified('slice_lanes')})
        and conname = 'commerce_search_slice_lanes_serving_stamps_ck'
        and contype = 'c' and convalidated
        and lower(pg_get_constraintdef(oid)) like '%core_active_revision is null%core_invalidation_revision is null%'
        and lower(pg_get_constraintdef(oid)) like '%core_active_revision is not null%core_active_revision >= 0%'
        and lower(pg_get_constraintdef(oid)) like '%core_invalidation_revision is not null%core_invalidation_revision >= 0%'
        and lower(pg_get_constraintdef(oid)) like '%release_deadline is null%'
    ) and 3 = (
      select count(*) from pg_attribute a
      where a.attrelid = to_regclass(${qualified('slice_lanes')})
        and not a.attnotnull and not a.atthasdef and not a.attisdropped
        and (
          (a.attname in ('core_active_revision', 'core_invalidation_revision') and a.atttypid = 'bigint'::regtype)
          or (a.attname = 'release_deadline' and a.atttypid = 'timestamptz'::regtype)
        )
    ) as valid
  `;
  yield* requireValid(result, 'Commerce Search lane Core basis constraint or defaults mismatch');
});

const verifyProjectionRoutines = Effect.gen(function* verifyCommerceSearchProjectionRoutines() {
  const sql = yield* PgClient.PgClient;
  const routines = [...Object.values(runRoutines), ...Object.values(configurationLaneRoutines)];
  const [inventory] = yield* sql<Verdict>`
    select count(*) = ${routines.length}
      and count(*) filter (where p.proname = 'commerce_search_seal_lane') = 1 as valid
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'commerce_search'
  `;
  yield* requireValid(inventory, 'Unexpected Commerce Search routine signature');
  yield* Effect.forEach(
    routines,
    (routine) => {
      const { name, parameters, result: resultType } = routine;
      const signature = `commerce_search.${name}(${parameters.map(({ type }) => type).join(', ')})`;
      // The pre-freshness routines have exactly the same signatures and grants.
      return sql<Verdict>`
      select pg_get_function_result(p.oid) = ${`TABLE(${resultType.replaceAll(/\s+/gu, ' ')})`}
        and p.prosrc = ${routine.source}
        and p.pronargdefaults = 0 and p.prosecdef and p.proconfig = array['search_path=pg_catalog, pg_temp']
        and has_function_privilege('ontos_runtime', p.oid, 'EXECUTE')
        and not has_function_privilege('ontos_runtime', p.oid, 'EXECUTE WITH GRANT OPTION')
        and exists (
          select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          where a.grantee = to_regrole('ontos_runtime') and a.grantee <> p.proowner
            and a.privilege_type = 'EXECUTE' and not a.is_grantable
        )
        and not exists (
          select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner
            and (a.grantee <> to_regrole('ontos_runtime') or a.is_grantable)
        ) as valid
      from pg_proc p where p.oid = to_regprocedure(${signature})
    `.pipe(Effect.flatMap(([result]) => requireValid(result, `Commerce Search routine scope mismatch: ${signature}`)));
    },
    { discard: true },
  );
});

export const verifyCommerceSearchSchema = Effect.gen(function* verifyCommerceSearchSchema() {
  yield* verifyReplayTable;
  yield* verifyInventory;
  yield* verifyGeneratedConstants;
  yield* verifyTypedReads;
  yield* Effect.forEach(tenantTableNames, verifyTenantTable, { discard: true });
  yield* verifyTenantPolicies;
  yield* Effect.forEach(
    COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES,
    ({ privileges, table }) => verifyRuntimePrivileges(table, privileges),
    { discard: true },
  );
  yield* verifyLifecycleConstraints;
  yield* verifyProjectionIndexes;
  yield* verifyLaneCoreBasis;
  return yield* verifyProjectionRoutines;
});

/** The verifier's own operator pool on the admin login. */
const verifierLive = PgClient.layerFrom(
  loadDatabaseConnectionPair().pipe(
    Effect.flatMap(({ admin }) => openDatabasePool(Redacted.make(admin.connectionString), DATABASE_POOLS.operator)),
  ),
).pipe(Layer.provide(Reactivity.layer));
export const databaseVerification = Layer.effectDiscard(verifyCommerceSearchSchema).pipe(Layer.provide(verifierLive));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
