import { getTableName, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { CoreDatabase } from '../src/db/client.ts';
import { SHARED_RUNTIME_IDENTITY } from '../src/db/database-identities.ts';
import { CORE_SCHEMA_NAME, searchRepresentationSources, searchRepresentations } from '../src/db/schema.ts';

/*
 * The representation-storage step of the Core schema verifier, without side effects so that a PostgreSQL proof can
 * run it against deliberately drifted catalogs inside a rolled-back transaction.
 */

export class DatabaseVerificationError extends Schema.TaggedError<DatabaseVerificationError>()(
  'DatabaseVerificationError',
  {
    reason: Schema.String,
  },
) {}

const SHARED_ROLE = SHARED_RUNTIME_IDENTITY.role;

export const sqlTextArray = (values: readonly string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

export const TENANT_COLUMN = 'tenant_id';
export const BTREE = 'btree';

export const sameList = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

export const structuredStorageFailure = (reason: string) => () => new DatabaseVerificationError({ reason });

const SQL_LITERAL_QUOTE = "'";

/**
 * A predicate as PostgreSQL deparses it, without its added casts, brackets and keyword case. The
 * contents of string literals are kept exactly: `'PARTY.REGISTRY'` is not `'party.registry'`.
 */
const normalizeStructuredPredicate = (predicate: string | null): string | null =>
  predicate === null
    ? null
    : predicate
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

export const hasStructuredPredicate = (expression: string | null, expected: string | null): boolean =>
  normalizeStructuredPredicate(expression) === normalizeStructuredPredicate(expected);

export const REPRESENTATION_SOURCE_TABLE = getTableName(searchRepresentationSources);
export const REPRESENTATION_TABLE = getTableName(searchRepresentations);
const REPRESENTATION_TENANT_SOURCE_KEY = [TENANT_COLUMN, 'source_key'];
const REPRESENTATION_PARENT_FK = 'core_search_representations_source_fk';
const REPRESENTATION_LOOKUP_INDEX = 'core_search_representations_source_idx';
export const LEGAL_ENTITY_COLUMN = 'legal_entity_id';

const REPRESENTATION_ADMISSION_COLUMN = 'admission';
const REPRESENTATION_FENCE_COLUMN = 'fence';
const REPRESENTATION_IDENTITY_COLUMN = 'identity_key';
const REPRESENTATION_SNAPSHOT_COLUMN = 'snapshot';
const REPRESENTATION_SOURCE_KEY_COLUMN = 'source_key';
const REPRESENTATION_STATUS_COLUMN = 'status';
const representationDigestCheck = (column: string) => `${column} ~ '^[0-9a-f]{64}$'`;
const representationStatesCheck = (column: string, values: readonly string[]) => {
  const literals = values.map((value) => `'${value}'`).join(', ');
  return `${column} = any (array[${literals}])`;
};
const REPRESENTATION_STORAGE = [
  {
    checks: [
      [
        'core_search_representation_sources_admission_ck',
        representationStatesCheck(REPRESENTATION_ADMISSION_COLUMN, [
          'current',
          'unavailable',
          'invalidated',
          'restricted',
        ]),
      ],
      ['core_search_representation_sources_fence_ck', `${REPRESENTATION_FENCE_COLUMN} >= 0`],
      ['core_search_representation_sources_key_ck', representationDigestCheck(REPRESENTATION_SOURCE_KEY_COLUMN)],
    ],
    columns: [
      [REPRESENTATION_ADMISSION_COLUMN, 'text', true, true],
      [REPRESENTATION_FENCE_COLUMN, 'bigint', true, true],
      [LEGAL_ENTITY_COLUMN, 'uuid', false, false],
      [REPRESENTATION_SNAPSHOT_COLUMN, 'text', true, true],
      [REPRESENTATION_SOURCE_KEY_COLUMN, 'text', true, false],
      [TENANT_COLUMN, 'uuid', true, false],
    ],
    primaryKey: REPRESENTATION_TENANT_SOURCE_KEY,
    stateColumn: REPRESENTATION_ADMISSION_COLUMN,
    table: REPRESENTATION_SOURCE_TABLE,
  },
  {
    checks: [
      ['core_search_representations_identity_ck', representationDigestCheck(REPRESENTATION_IDENTITY_COLUMN)],
      [
        'core_search_representations_status_ck',
        representationStatesCheck(REPRESENTATION_STATUS_COLUMN, [
          'pending',
          'processing',
          'ready',
          'unsupported',
          'failed',
          'invalidated',
        ]),
      ],
    ],
    columns: [
      [REPRESENTATION_IDENTITY_COLUMN, 'text', true, false],
      [REPRESENTATION_SNAPSHOT_COLUMN, 'text', true, true],
      [REPRESENTATION_SOURCE_KEY_COLUMN, 'text', true, false],
      [REPRESENTATION_STATUS_COLUMN, 'text', true, true],
      [TENANT_COLUMN, 'uuid', true, false],
    ],
    primaryKey: [TENANT_COLUMN, REPRESENTATION_IDENTITY_COLUMN],
    stateColumn: REPRESENTATION_STATUS_COLUMN,
    table: REPRESENTATION_TABLE,
  },
] as const;

export const verifyRepresentationStorage = Effect.gen(function* verifyRepresentationStorageEffect() {
  const database = yield* CoreDatabase;
  for (const { checks, columns, primaryKey, stateColumn, table } of REPRESENTATION_STORAGE) {
    const [storage] = yield* database.executor
      .execute<{
        grants_match: boolean;
        primary_key: string[];
        source_link_matches: boolean;
      }>(
        sql`
      select
        pg_catalog.has_table_privilege(${SHARED_ROLE}, relation.oid, 'SELECT')
          and pg_catalog.has_table_privilege(${SHARED_ROLE}, relation.oid, 'INSERT')
          and not pg_catalog.has_table_privilege(${SHARED_ROLE}, relation.oid,
            'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
          and not pg_catalog.has_any_column_privilege(${SHARED_ROLE}, relation.oid, 'REFERENCES')
          as grants_match,
        array(select attribute.attname::text
          from pg_catalog.pg_constraint as key_constraint
          cross join lateral unnest(key_constraint.conkey) with ordinality as key(attnum, position)
          join pg_catalog.pg_attribute as attribute on attribute.attrelid = relation.oid and attribute.attnum = key.attnum
          where key_constraint.conrelid = relation.oid and key_constraint.contype = 'p'
            and not key_constraint.condeferrable
          order by key.position) as primary_key,
        (${table === REPRESENTATION_SOURCE_TABLE} or (
          exists (select 1 from pg_catalog.pg_constraint as link
            join pg_catalog.pg_class as parent on parent.oid = link.confrelid
            where link.conrelid = relation.oid and link.conname = ${REPRESENTATION_PARENT_FK}
              and link.contype = 'f' and link.convalidated and link.confdeltype = 'r'
              and parent.relname = ${REPRESENTATION_SOURCE_TABLE} and parent.relnamespace = namespace.oid
              and array(select a.attname::text from unnest(link.conkey) with ordinality as k(attnum, position)
                join pg_catalog.pg_attribute as a on a.attrelid = relation.oid and a.attnum = k.attnum
                order by k.position) = ${sqlTextArray(REPRESENTATION_TENANT_SOURCE_KEY)}
              and array(select a.attname::text from unnest(link.confkey) with ordinality as k(attnum, position)
                join pg_catalog.pg_attribute as a on a.attrelid = parent.oid and a.attnum = k.attnum
                order by k.position) = ${sqlTextArray(REPRESENTATION_TENANT_SOURCE_KEY)})
          and exists (select 1 from pg_catalog.pg_index as lookup
            join pg_catalog.pg_class as idx on idx.oid = lookup.indexrelid
            join pg_catalog.pg_am as method on method.oid = idx.relam
            where lookup.indrelid = relation.oid and idx.relname = ${REPRESENTATION_LOOKUP_INDEX}
              and method.amname = ${BTREE} and lookup.indisvalid and lookup.indisready and not lookup.indisunique
              and lookup.indnkeyatts = 2 and lookup.indpred is null and lookup.indexprs is null
              and array(select a.attname::text from unnest(lookup.indkey) with ordinality as k(attnum, position)
                join pg_catalog.pg_attribute as a on a.attrelid = relation.oid and a.attnum = k.attnum
                order by k.position) = ${sqlTextArray(REPRESENTATION_TENANT_SOURCE_KEY)}))) as source_link_matches
      from pg_catalog.pg_class as relation
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME} and relation.relname = ${table}
    `,
        'objects',
      )
      .pipe(Effect.mapError(structuredStorageFailure(`Unable to verify Core ${table} relations and grants`)));
    if (
      storage === undefined ||
      !storage.grants_match ||
      !sameList(storage.primary_key, primaryKey) ||
      !storage.source_link_matches
    ) {
      return yield* new DatabaseVerificationError({
        reason: `Core ${table} has incompatible keys, lookup index or runtime grants`,
      });
    }

    const attributes = yield* database.executor
      .execute<{
        column_name: string;
        column_type: string;
        not_null: boolean;
        runtime_update: boolean;
      }>(
        sql`
      select attribute.attname::text as column_name,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) as column_type,
        attribute.attnotnull as not_null,
        pg_catalog.has_column_privilege(${SHARED_ROLE}, relation.oid, attribute.attnum, 'UPDATE') as runtime_update
      from pg_catalog.pg_attribute as attribute
      join pg_catalog.pg_class as relation on relation.oid = attribute.attrelid
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME} and relation.relname = ${table}
        and attribute.attnum > 0 and not attribute.attisdropped
    `,
        'objects',
      )
      .pipe(Effect.mapError(structuredStorageFailure(`Unable to verify Core ${table} columns`)));
    if (
      attributes.length !== columns.length ||
      !columns.every(([name, type, notNull, runtimeUpdate]) =>
        attributes.some(
          (attribute) =>
            attribute.column_name === name &&
            attribute.column_type === type &&
            attribute.not_null === notNull &&
            attribute.runtime_update === runtimeUpdate,
        ),
      )
    ) {
      return yield* new DatabaseVerificationError({
        reason: `Core ${table} has incompatible columns or column UPDATE grants`,
      });
    }

    const constraints = yield* database.executor
      .execute<{ constraint_name: string; expression: string; involves_state: boolean; validated: boolean }>(
        sql`
      select check_constraint.conname::text as constraint_name,
        pg_catalog.pg_get_expr(check_constraint.conbin, check_constraint.conrelid) as expression,
        exists (select 1 from pg_catalog.pg_attribute as attribute
          where attribute.attrelid = check_constraint.conrelid and attribute.attname = ${stateColumn}
            and attribute.attnum = any(check_constraint.conkey)) as involves_state,
        check_constraint.convalidated as validated
      from pg_catalog.pg_constraint as check_constraint
      join pg_catalog.pg_class as relation on relation.oid = check_constraint.conrelid
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME} and relation.relname = ${table}
        and check_constraint.contype = 'c'
    `,
        'objects',
      )
      .pipe(Effect.mapError(structuredStorageFailure(`Unable to verify Core ${table} check expressions`)));
    if (
      !checks.every(([name, expression]) =>
        constraints.some(
          (constraint) =>
            constraint.constraint_name === name &&
            constraint.validated &&
            hasStructuredPredicate(constraint.expression, expression),
        ),
      ) ||
      constraints.some(
        (constraint) => constraint.involves_state && !checks.some(([name]) => name === constraint.constraint_name),
      )
    ) {
      return yield* new DatabaseVerificationError({
        reason: `Core ${table} has incompatible digest, fence or state checks`,
      });
    }
  }
  return yield* Effect.void;
});
