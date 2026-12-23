import { fileURLToPath } from 'node:url';

import { NodeFileSystem } from '@effect/platform-node';
import { DATABASE_POOLS, DatabaseConfig, OwnerDatabasePool, loadDatabaseConnectionPair } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Config, Console, Array as EffectArray, Effect, Layer, Order, Schema } from 'effect';
import { FileSystem } from 'effect/FileSystem';
import { Reactivity } from 'effect/reactivity';

import {
  ChannelPublicationDatabase,
  ChannelPublicationDatabaseLive,
  ChannelPublicationPgClientLive,
} from '../src/database/client.ts';
import {
  CHANNEL_PUBLICATION_SCHEMA_NAME,
  CHANNEL_PUBLICATION_TENANT_TABLES,
  databaseSchema,
  gatewayAssertionRedemptions,
} from '../src/database/schema.ts';

class ChannelPublicationVerificationError extends Schema.TaggedError<ChannelPublicationVerificationError>()(
  'ChannelPublicationVerificationError',
  { reason: Schema.String },
) {}

const SCHEMA = CHANNEL_PUBLICATION_SCHEMA_NAME;

const sorted = (values: readonly string[]): readonly string[] => EffectArray.sort(values, Order.String);
const ledgerTable = getTableConfig(gatewayAssertionRedemptions).name;
const ALL_TABLES: readonly PgTable[] = Object.values(databaseSchema);
const CONFIGS = ALL_TABLES.map((table) => getTableConfig(table));
const TENANT_CONFIGS = CONFIGS.filter((config) => config.name !== ledgerTable);

/**
 * What the runtime role may rewrite, independently of the grants migration: the columns of each table whose lifecycle
 * updates it. Every other column stays as inserted. A table that is absent here is never updated at all.
 */
const UPDATABLE_COLUMNS = {
  change_signal: ['handled_at'],
  configuration_entry: ['retired_version'],
  generation_attempt: [
    'build_report',
    'failure_detail',
    'failure_reason',
    'fencing_token',
    'finished_at',
    'lease_expires_at',
    'lease_holder',
    'state',
  ],
  owner_position: ['handled_sequence', 'resume_cursors', 'updated_at'],
  publication_target: [
    'activation_epoch',
    'current_configuration_version',
    'generation_sequence',
    'intent_state',
    'invalidation_sequence',
    'version',
  ],
  published_revision: ['activation_epoch', 'issuance_id', 'previous_revision_id', 'revision_id', 'switched_at'],
  recipient_offer_key: ['released_at', 'state'],
  recipient_registration_claim: ['attested_by_principal_id', 'release_attestation_ref', 'released_at', 'state'],
  refresh_intent: ['resolved_at', 'satisfied_by_attempt_id', 'state'],
  refresh_schedule: ['interval_seconds', 'next_due_at', 'updated_at', 'version'],
  withdrawal: ['state'],
  withdrawal_path_effect: ['effect', 'evidence_ref', 'recorded_at'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

const updatableColumns = new Map<string, readonly string[]>(Object.entries(UPDATABLE_COLUMNS));
/**
 * Tables whose rows the runtime role may also delete: chunks of a superseded candidate, the replaced pointer and the
 * per-item rows no Read compares any more.
 */
const DELETABLE_TABLES = ['artifact_chunk', 'attempt_item', 'published_revision'] as const;

/** Facts that are written once; no role may update or delete them, the owner included. */
const APPEND_ONLY_TABLES = [
  'configuration_version',
  'context_evidence',
  'intent_event',
  'invalidation',
  'issuance',
  'publication_item',
  'publication_revision',
  'recipient_acknowledgement',
  'revision_artifact',
  'revision_evidence',
  'source_evidence',
] as const;

/** Tables that hold lifecycle state: updated within guards, never truncated. */
const GUARDED_TABLES = ['artifact_chunk', 'generation_attempt', 'publication_target', 'published_revision'] as const;

/** Tables the public routines read as the table owner, through one explicit SELECT policy each. */
const PUBLIC_ROUTINE_TABLES = [
  'artifact_chunk',
  'issuance',
  'publication_revision',
  'publication_target',
  'published_revision',
  'revision_artifact',
] as const;

const PUBLIC_ROUTINES = [
  'find_public_document(p_public_key text, p_artifact_name text)',
  'probe_public_serving(p_tenant_id uuid, p_target_id uuid)',
  'public_revision_admissible(p_public_key text, p_revision_id uuid)',
  'read_public_document_chunk(p_public_key text, p_revision_id uuid, p_artifact_id uuid, p_chunk_number integer)',
] as const;

const ON_INSERT = 'BEFORE INSERT';
const ON_UPDATE = 'BEFORE UPDATE';

/** Transition and guard triggers by table: each trigger carries the name of the function it runs, and when it fires. */
const GUARD_TRIGGERS = {
  artifact_chunk: [
    ['artifact_chunk_guard', ON_INSERT],
    ['artifact_chunk_immutable', ON_UPDATE],
    ['artifact_chunk_removal', 'BEFORE DELETE'],
  ],
  change_signal: [['change_signal_guard', ON_UPDATE]],
  configuration_entry: [['configuration_entry_guard', ON_UPDATE]],
  generation_attempt: [
    ['generation_attempt_guard', ON_UPDATE],
    ['generation_attempt_start', ON_INSERT],
  ],
  intent_event: [['intent_event_bind', ON_INSERT]],
  invalidation: [['invalidation_sequence_assign', ON_INSERT]],
  owner_position: [['owner_position_guard', ON_UPDATE]],
  publication_revision: [['publication_revision_guard', ON_INSERT]],
  publication_target: [
    ['publication_target_guard', ON_UPDATE],
    ['publication_target_start', ON_INSERT],
  ],
  published_revision: [
    ['published_revision_removal', 'BEFORE DELETE'],
    ['published_revision_switch', 'BEFORE INSERT OR UPDATE'],
  ],
  recipient_offer_key: [
    ['recipient_offer_key_bind', ON_INSERT],
    ['recipient_offer_key_guard', ON_UPDATE],
  ],
  recipient_registration_claim: [['recipient_registration_claim_guard', ON_UPDATE]],
  refresh_intent: [['refresh_intent_guard', ON_UPDATE]],
  refresh_schedule: [['refresh_schedule_guard', ON_UPDATE]],
  revision_artifact: [['revision_artifact_bind', ON_INSERT]],
  revision_evidence: [['revision_evidence_bind', ON_INSERT]],
  withdrawal: [
    ['withdrawal_bind', ON_INSERT],
    ['withdrawal_guard', ON_UPDATE],
  ],
  withdrawal_path_effect: [['withdrawal_path_effect_guard', ON_UPDATE]],
} as const satisfies Readonly<Record<string, readonly (readonly [string, string])[]>>;

const guardTriggers = Object.entries(GUARD_TRIGGERS).flatMap(([table, triggers]) =>
  triggers.map(([name, when]) => ({ name, table, when })),
);

const rejectTrigger = (table: string, name: string, events: string, level: 'ROW' | 'STATEMENT') =>
  `CREATE TRIGGER ${name} BEFORE ${events} ON ${SCHEMA}.${table} FOR EACH ${level} EXECUTE FUNCTION ${SCHEMA}.reject_immutable_mutation()`;

/** The only triggers, each exactly as PostgreSQL prints it. */
const TRIGGERS = [
  ...APPEND_ONLY_TABLES.flatMap((table) => [
    rejectTrigger(table, `${table}_append_only`, 'DELETE OR UPDATE', 'ROW'),
    rejectTrigger(table, `${table}_no_truncate`, 'TRUNCATE', 'STATEMENT'),
  ]),
  ...GUARDED_TABLES.map((table) => rejectTrigger(table, `${table}_no_truncate`, 'TRUNCATE', 'STATEMENT')),
  ...guardTriggers.map(
    ({ name, table, when }) =>
      `CREATE TRIGGER ${name} ${when} ON ${SCHEMA}.${table} FOR EACH ROW EXECUTE FUNCTION ${SCHEMA}.${name}()`,
  ),
];

/**
 * Every routine in the schema, each with its security mode, its pinned search path, its owner (the table owner) and
 * every grantee but the owner. The runtime role executes the public routines (which alone run with the owner's rights),
 * `switch_refusals` (called by the pointer trigger it fires) and `canonical_key` (called by the offer key trigger).
 */
const routine = (signature: string, security: 'DEFINER' | 'INVOKER', executors: 'none' | 'ontos_runtime') =>
  `${signature}|${security}|search_path=pg_catalog, pg_temp|OWNER|${executors}`;

const EXPECTED_ROUTINES = sorted([
  ...[...new Set(['reject_immutable_mutation', ...guardTriggers.map(({ name }) => name)])].map((name) =>
    routine(`${name}()`, 'INVOKER', 'none'),
  ),
  routine('assert_no_operational_scope()', 'INVOKER', 'none'),
  routine('public_serving_decision(p_digest bytea)', 'DEFINER', 'none'),
  routine(
    'switch_refusals(p_tenant_id uuid, p_target_id uuid, p_revision_id uuid, p_expected_previous uuid)',
    'INVOKER',
    'ontos_runtime',
  ),
  routine('canonical_key(p_components text[])', 'INVOKER', 'ontos_runtime'),
  ...PUBLIC_ROUTINES.map((signature) => routine(signature, 'DEFINER', 'ontos_runtime')),
]);

const expectedTables = sorted(CONFIGS.map((config) => config.name));
const expectedColumns = sorted(
  CONFIGS.flatMap((config) => config.columns.map((column) => `${config.name}.${column.name}`)),
);

/** Every privilege any non-owner holds on a table or column: exactly these and no other. */
const expectedPrivileges = sorted([
  ...TENANT_CONFIGS.flatMap(({ name }) => [
    `${name}:ontos_runtime:INSERT`,
    `${name}:ontos_runtime:SELECT`,
    ...(updatableColumns.get(name) ?? []).map((column) => `${name}.${column}:ontos_runtime:UPDATE`),
    ...(DELETABLE_TABLES.some((table) => table === name) ? [`${name}:ontos_runtime:DELETE`] : []),
  ]),
  ...['DELETE', 'INSERT', 'SELECT'].map((privilege) => `${ledgerTable}:ontos_runtime:${privilege}`),
]);

/** Tenant policies as the typed schema declares them; the owner's explicit public-routine reads are pinned apart. */
const expectedPolicies = sorted(
  TENANT_CONFIGS.flatMap((config) => config.policies.map((policy) => `${config.name}.${policy.name}`)),
);
const expectedOwnerPolicies = sorted(PUBLIC_ROUTINE_TABLES.map((table) => `${table}.${table}_public_routines_select`));

const expectedChecks = sorted(
  CONFIGS.flatMap((config) => config.checks.map((check) => `${config.name}.${check.name}`)),
);

const columnList = (columns: readonly { readonly name: string }[]) => columns.map((column) => column.name).join(', ');

/** The deferred configuration pointer, which typed Drizzle cannot declare because versions reference their target. */
const POINTER_FOREIGN_KEYS = [
  `publication_target.publication_target_configuration_fk FOREIGN KEY (tenant_id, id, current_configuration_version) REFERENCES ${SCHEMA}.configuration_version(tenant_id, target_id, version) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`,
];

const expectedForeignKeys = sorted([
  ...POINTER_FOREIGN_KEYS,
  ...CONFIGS.flatMap((config) =>
    config.foreignKeys.map((foreignKey) => {
      const { columns, foreignColumns, foreignTable } = foreignKey.reference();
      const onDelete = foreignKey.onDelete === undefined ? '' : ` ON DELETE ${foreignKey.onDelete.toUpperCase()}`;
      return `${config.name}.${foreignKey.getName()} FOREIGN KEY (${columnList(columns)}) REFERENCES ${SCHEMA}.${getTableConfig(foreignTable).name}(${columnList(foreignColumns)})${onDelete}`;
    }),
  ),
]);

const expectedPrimaryKeys = sorted(
  CONFIGS.flatMap((config) => {
    const inline = config.columns.filter((column) => column.primary);
    return [
      ...config.primaryKeys.map((key) => `${config.name}.${key.getName()} PRIMARY KEY (${columnList(key.columns)})`),
      ...(inline.length === 0 ? [] : [`${config.name}.${config.name}_pkey PRIMARY KEY (${columnList(inline)})`]),
    ];
  }),
);

/** Every unique key as the typed schema declares it, such as the revision sequence and the history positions. */
const expectedUniqueKeys = sorted(
  CONFIGS.flatMap((config) =>
    config.uniqueConstraints.map(
      ({ columns, name, nullsNotDistinct }) =>
        `${config.name}.${name} UNIQUE ${nullsNotDistinct ? 'NULLS NOT DISTINCT ' : ''}(${columnList(columns)})`,
    ),
  ),
);

/** Every non-constraint index, with whether it is unique and whether it is partial: the scope rules live in these. */
const expectedIndexes = sorted(
  CONFIGS.flatMap((config) =>
    config.indexes.map(
      ({ config: index }) => `${config.name}.${index.name} unique=${index.unique} partial=${index.where !== undefined}`,
    ),
  ),
);

const sameList = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

/** The sorted `entry` column of one catalog query. */
const readCatalogEntries = Effect.fn('ChannelPublicationVerifier.readCatalogEntries')(function* readEntries(
  subject: string,
  query: SQL,
) {
  const database = yield* ChannelPublicationDatabase;
  const rows = yield* database.executor
    .execute<{ readonly entry: string }>(query, 'objects')
    .pipe(
      Effect.mapError(
        () => new ChannelPublicationVerificationError({ reason: `Unable to read Channel Publication ${subject}` }),
      ),
    );
  return sorted(rows.map((row) => row.entry));
});

/** One catalog query whose single `entry` column must equal the expected list exactly. */
const requireCatalogEntries = Effect.fn('ChannelPublicationVerifier.requireCatalogEntries')(function* requireEntries(
  subject: string,
  query: SQL,
  expected: readonly string[],
) {
  const actual = yield* readCatalogEntries(subject, query);
  if (!sameList(actual, expected)) {
    const expectedEntries = new Set(expected);
    const actualEntries = new Set(actual);
    const unexpected = actual.filter((entry) => !expectedEntries.has(entry));
    const missing = expected.filter((entry) => !actualEntries.has(entry));
    return yield* new ChannelPublicationVerificationError({
      reason: `Channel Publication ${subject} mismatch; unexpected: ${unexpected.join(', ')}; missing: ${missing.join(', ')}`,
    });
  }
  return yield* Effect.void;
});

/**
 * The definitions a name alone cannot pin: the body and volatility of every routine, the text of every CHECK, the
 * type, nullability and default of every column, the command, roles and predicates of every row-level security
 * policy, the definition of every index (columns, uniqueness and partial predicate) and every relation that is not a
 * table or an index. The expected list is committed in `db-definitions.json`; regenerate it with
 * `CHANNEL_PUBLICATION_PRINT_DEFINITIONS=true` after a deliberate change and review the diff. Function bodies are
 * compared by md5. The table owner appears as `OWNER`, so the manifest does not depend on the name of the role that
 * migrated.
 */
const definitionsQuery = sql`select 'function ' || routine.proname || '(' || pg_catalog.pg_get_function_identity_arguments(routine.oid)
        || ') volatility=' || routine.provolatile::text || ' body=' || pg_catalog.md5(routine.prosrc) as entry
      from pg_catalog.pg_proc as routine
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
      where namespace.nspname = ${SCHEMA}
    union all
    select 'check ' || relation.relname || '.' || constraint_record.conname || ' '
        || pg_catalog.pg_get_constraintdef(constraint_record.oid) as entry
      from pg_catalog.pg_constraint as constraint_record
      inner join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${SCHEMA} and constraint_record.contype = 'c'
    union all
    select 'column ' || relation.relname || '.' || attribute.attname || ' type='
        || pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) || ' notnull=' || attribute.attnotnull
        || ' default=' || coalesce(pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid), 'none') as entry
      from pg_catalog.pg_attribute as attribute
      inner join pg_catalog.pg_class as relation on relation.oid = attribute.attrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      left join pg_catalog.pg_attrdef as default_record
        on default_record.adrelid = attribute.attrelid and default_record.adnum = attribute.attnum
      where namespace.nspname = ${SCHEMA} and relation.relkind in ('r', 'p') and attribute.attnum > 0
        and not attribute.attisdropped
    union all
    select 'policy ' || policy.tablename || '.' || policy.policyname || ' cmd=' || policy.cmd
        || ' permissive=' || policy.permissive || ' roles='
        || (select pg_catalog.string_agg(
              case when policy_role = pg_catalog.pg_get_userbyid(relation.relowner) then 'OWNER' else policy_role::text end,
              ',' order by policy_role::text)
            from pg_catalog.unnest(policy.roles) as policy_role)
        || ' using=' || coalesce(policy.qual, 'none') || ' check=' || coalesce(policy.with_check, 'none') as entry
      from pg_catalog.pg_policies as policy
      inner join pg_catalog.pg_class as relation on relation.relname = policy.tablename
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        and namespace.nspname = policy.schemaname
      where policy.schemaname = ${SCHEMA}
    union all
    select 'index ' || index_record.tablename || ' ' || index_record.indexdef as entry
      from pg_catalog.pg_indexes as index_record
      where index_record.schemaname = ${SCHEMA}
    union all
    select 'relation ' || relation.relname || ' kind=' || relation.relkind::text as entry
      from pg_catalog.pg_class as relation
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${SCHEMA} and relation.relkind not in ('r', 'p', 'i')`;

const DEFINITIONS_PATH = new URL('db-definitions.json', import.meta.url);

const DefinitionsManifest = Schema.Struct({
  definitions: Schema.Array(Schema.String),
  postgresMajor: Schema.Number,
});

const DefinitionsManifestJson = Schema.fromJsonString(DefinitionsManifest);

const readDefinitionsManifest = Effect.fn('ChannelPublicationVerifier.readDefinitionsManifest')(
  function* readManifest() {
    const fs = yield* FileSystem;
    const text = yield* fs.readFileString(fileURLToPath(DEFINITIONS_PATH));
    return yield* Schema.decodeUnknownEffect(DefinitionsManifestJson)(text);
  },
  Effect.mapError(
    () =>
      new ChannelPublicationVerificationError({
        reason: 'db-definitions.json is missing or is not a definitions manifest',
      }),
  ),
);

const readPostgresMajor = Effect.fn('ChannelPublicationVerifier.readPostgresMajor')(function* readMajor() {
  const database = yield* ChannelPublicationDatabase;
  const rows = yield* database.executor
    .execute<{ readonly major: string }>(
      sql`select (current_setting('server_version_num')::int / 10000)::text as major`,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () => new ChannelPublicationVerificationError({ reason: 'Unable to read the PostgreSQL major version' }),
      ),
    );
  return Number(rows[0]?.major);
});

const printDefinitions = Effect.gen(function* printChannelPublicationDefinitions() {
  const definitions = yield* readCatalogEntries('definitions', definitionsQuery);
  const postgresMajor = yield* readPostgresMajor();
  // The output is compact JSON; the repository formatter lays the regenerated file out.
  yield* Console.log(yield* Schema.encodeEffect(DefinitionsManifestJson)({ definitions, postgresMajor }));
});

const ownerTables = sql`pg_catalog.pg_class as relation
  inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
  where namespace.nspname = ${SCHEMA} and relation.relkind in ('r', 'p')`;

const constraintsOfKind = (kind: string) => sql`select relation.relname || '.' || constraint_record.conname || ' '
    || replace(pg_catalog.pg_get_constraintdef(constraint_record.oid), '"', '') as entry
  from pg_catalog.pg_constraint as constraint_record
  inner join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
  inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
  where namespace.nspname = ${SCHEMA} and constraint_record.contype = ${kind}`;

const verification = Effect.gen(function* verifyChannelPublicationDatabase() {
  yield* requireCatalogEntries(
    'table catalog',
    sql`select relation.relname::text as entry from ${ownerTables}`,
    expectedTables,
  );
  yield* requireCatalogEntries(
    'column catalog',
    sql`select table_name || '.' || column_name as entry from information_schema.columns
      where table_schema = ${SCHEMA}`,
    expectedColumns,
  );
  yield* requireCatalogEntries(
    'forced row-level security',
    sql`select relation.relname::text as entry from ${ownerTables}
      and relation.relrowsecurity and relation.relforcerowsecurity`,
    sorted(CHANNEL_PUBLICATION_TENANT_TABLES),
  );
  yield* requireCatalogEntries(
    'tenant policies',
    sql`select tablename || '.' || policyname as entry from pg_catalog.pg_policies
      where schemaname = ${SCHEMA} and roles = '{ontos_runtime}'::name[]
        and coalesce(qual, with_check) like '%ontos.tenant_id%'`,
    expectedPolicies,
  );
  yield* requireCatalogEntries(
    'public routine owner policies',
    sql`select policy.tablename || '.' || policy.policyname as entry
      from pg_catalog.pg_policies as policy
      inner join pg_catalog.pg_class as relation on relation.relname = policy.tablename
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        and namespace.nspname = policy.schemaname
      where policy.schemaname = ${SCHEMA} and policy.roles = array[pg_catalog.pg_get_userbyid(relation.relowner)]::name[]
        and policy.cmd = 'SELECT' and policy.qual = 'true'`,
    expectedOwnerPolicies,
  );
  yield* requireCatalogEntries(
    'routine owner write policies (it has none)',
    sql`select policy.tablename || '.' || policy.policyname || ' ' || policy.cmd as entry
      from pg_catalog.pg_policies as policy
      inner join pg_catalog.pg_class as relation on relation.relname = policy.tablename
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        and namespace.nspname = policy.schemaname
      where policy.schemaname = ${SCHEMA} and policy.roles = array[pg_catalog.pg_get_userbyid(relation.relowner)]::name[]
        and policy.cmd <> 'SELECT'`,
    [],
  );
  yield* requireCatalogEntries(
    'every policy',
    sql`select tablename || '.' || policyname as entry from pg_catalog.pg_policies where schemaname = ${SCHEMA}`,
    sorted([...expectedPolicies, ...expectedOwnerPolicies]),
  );
  /** Every privilege any non-owner holds on a table or column: exactly these and no other. */
  yield* requireCatalogEntries(
    'privileges',
    sql`select relation.relname || ':' || coalesce(grantee.rolname, 'PUBLIC') || ':' || acl.privilege_type as entry
        from pg_catalog.pg_class as relation
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        cross join lateral pg_catalog.aclexplode(relation.relacl) as acl
        left join pg_catalog.pg_roles as grantee on grantee.oid = acl.grantee
        where namespace.nspname = ${SCHEMA} and acl.grantee <> relation.relowner
      union all
      select relation.relname || '.' || attribute.attname || ':' || coalesce(grantee.rolname, 'PUBLIC') || ':'
          || acl.privilege_type as entry
        from pg_catalog.pg_attribute as attribute
        inner join pg_catalog.pg_class as relation on relation.oid = attribute.attrelid
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        cross join lateral pg_catalog.aclexplode(attribute.attacl) as acl
        left join pg_catalog.pg_roles as grantee on grantee.oid = acl.grantee
        where namespace.nspname = ${SCHEMA} and acl.grantee <> relation.relowner`,
    expectedPrivileges,
  );
  yield* requireCatalogEntries(
    'enabled triggers',
    sql`select pg_catalog.pg_get_triggerdef(trigger_record.oid) as entry
      from pg_catalog.pg_trigger as trigger_record
      inner join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${SCHEMA} and not trigger_record.tgisinternal
        and trigger_record.tgenabled = 'O'`,
    sorted(TRIGGERS),
  );
  /** Security mode, pinned search path, owner and every executor but the owner; a routine with no ACL is PUBLIC. */
  yield* requireCatalogEntries(
    'routines',
    sql`select routine.proname || '(' || pg_catalog.pg_get_function_identity_arguments(routine.oid) || ')|'
        || case when routine.prosecdef then 'DEFINER' else 'INVOKER' end || '|'
        || coalesce(pg_catalog.array_to_string(routine.proconfig, ','), 'no search_path') || '|'
        || case when routine.proowner = table_owner.relowner then 'OWNER'
          else pg_catalog.pg_get_userbyid(routine.proowner) end || '|'
        || coalesce((select pg_catalog.string_agg(coalesce(grantee.rolname, 'PUBLIC'), ',' order by grantee.rolname)
          from pg_catalog.aclexplode(coalesce(routine.proacl, pg_catalog.acldefault('f', routine.proowner))) as acl
          left join pg_catalog.pg_roles as grantee on grantee.oid = acl.grantee
          where acl.grantee <> routine.proowner), 'none') as entry
      from pg_catalog.pg_proc as routine
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
      cross join (select relowner from pg_catalog.pg_class
        where oid = ${`${SCHEMA}.${ledgerTable}`}::regclass) as table_owner
      where namespace.nspname = ${SCHEMA}`,
    EXPECTED_ROUTINES,
  );
  yield* requireCatalogEntries(
    'validated check constraints',
    sql`select relation.relname || '.' || constraint_record.conname as entry
      from pg_catalog.pg_constraint as constraint_record
      inner join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${SCHEMA} and constraint_record.contype = 'c' and constraint_record.convalidated`,
    expectedChecks,
  );
  yield* requireCatalogEntries('primary keys', constraintsOfKind('p'), expectedPrimaryKeys);
  /** Includes the deferred configuration pointer and the completeness key that backs the revision trigger. */
  yield* requireCatalogEntries('foreign keys', constraintsOfKind('f'), expectedForeignKeys);
  yield* requireCatalogEntries('unique keys', constraintsOfKind('u'), expectedUniqueKeys);
  yield* requireCatalogEntries(
    'unique and partial indexes',
    sql`select relation.relname || '.' || index_relation.relname || ' unique=' || index_record.indisunique
        || ' partial=' || (index_record.indpred is not null) as entry
      from pg_catalog.pg_index as index_record
      inner join pg_catalog.pg_class as index_relation on index_relation.oid = index_record.indexrelid
      inner join pg_catalog.pg_class as relation on relation.oid = index_record.indrelid
      inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${SCHEMA}
        and not exists (select 1 from pg_catalog.pg_constraint as backing
          where backing.conindid = index_record.indexrelid)`,
    expectedIndexes,
  );
  yield* requireCatalogEntries(
    'replay ledger identity',
    sql`select pg_catalog.pg_get_constraintdef(constraint_record.oid) as entry
        from pg_catalog.pg_constraint as constraint_record
        where constraint_record.conrelid = ${`${SCHEMA}.${ledgerTable}`}::regclass
          and constraint_record.contype = 'u'
      union all
      select 'expiry index' as entry from pg_catalog.pg_indexes
        where schemaname = ${SCHEMA} and tablename = ${ledgerTable}
          and indexdef like '% USING btree (expires_at)'`,
    sorted(['UNIQUE (issuer, audience, jti)', 'expiry index']),
  );
  /** No type of the schema's own (an enum, a domain, a composite or a range) and no rewrite rule: tables are all it holds. */
  yield* requireCatalogEntries(
    'types and rewrite rules',
    sql`select 'type ' || type_record.typname as entry
        from pg_catalog.pg_type as type_record
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = type_record.typnamespace
        where namespace.nspname = ${SCHEMA} and type_record.typcategory <> 'A'
          and (type_record.typtype <> 'c'
            or (select relation.relkind from pg_catalog.pg_class as relation where relation.oid = type_record.typrelid) = 'c')
      union all
      select 'rule ' || rule_record.tablename || '.' || rule_record.rulename as entry
        from pg_catalog.pg_rules as rule_record
        where rule_record.schemaname = ${SCHEMA}`,
    [],
  );
  yield* requireCatalogEntries(
    'role, schema and journal contract',
    sql`select 'runtime usage' as entry
        where has_schema_privilege('ontos_runtime', ${SCHEMA}, 'USAGE')
      union all
      select 'runtime create'
        where has_schema_privilege('ontos_runtime', ${SCHEMA}, 'CREATE')
      union all
      select 'public schema privilege' from pg_catalog.pg_namespace as namespace
        cross join lateral pg_catalog.aclexplode(namespace.nspacl) as acl
        where namespace.nspname = ${SCHEMA} and acl.grantee = 0
      union all
      select 'runtime bypasses isolation' from pg_catalog.pg_roles
        where rolname = 'ontos_runtime' and (rolsuper or rolbypassrls)
      union all
      select 'migration journal' from pg_catalog.pg_tables
        where schemaname = 'drizzle' and tablename = '__drizzle_migrations_channel_publication'`,
    sorted(['migration journal', 'runtime usage']),
  );
  const manifest = yield* readDefinitionsManifest();
  const postgresMajor = yield* readPostgresMajor();
  if (postgresMajor !== manifest.postgresMajor) {
    return yield* new ChannelPublicationVerificationError({
      reason: `db-definitions.json records PostgreSQL ${manifest.postgresMajor}, the database is ${postgresMajor}; regenerate it with CHANNEL_PUBLICATION_PRINT_DEFINITIONS=true`,
    });
  }
  yield* requireCatalogEntries('definitions', definitionsQuery, sorted(manifest.definitions));
  return { typedTableCount: expectedTables.length };
});

const ChannelPublicationVerifierLive = ChannelPublicationDatabaseLive.pipe(
  Layer.provide(ChannelPublicationPgClientLive),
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
  Effect.gen(function* runChannelPublicationVerifier() {
    const services = yield* Layer.build(ChannelPublicationVerifierLive);
    const printOnly = yield* Config.Boolean('CHANNEL_PUBLICATION_PRINT_DEFINITIONS').pipe(Config.withDefault(false));
    if (printOnly) {
      yield* printDefinitions.pipe(Effect.provideContext(services));
    } else {
      const { typedTableCount } = yield* verification.pipe(Effect.provideContext(services));
      yield* Console.log(`Verified ${typedTableCount} typed tables in PostgreSQL schema ${SCHEMA}`);
    }
  }),
);

export const databaseVerification = Layer.effectDiscard(program).pipe(Layer.provide(NodeFileSystem.layer));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
