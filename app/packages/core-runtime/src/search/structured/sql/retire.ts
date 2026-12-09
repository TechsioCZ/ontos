import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import {
  searchIndexEntries,
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeyedSetSegments,
  searchStructuredKeyedSets,
  searchStructuredKeys,
  searchStructuredMemberPostings,
  searchStructuredMembers,
  searchStructuredOccurrences,
  searchStructuredScopes,
  searchStructuredStaffVersions,
  searchStructuredTextSegments,
  searchStructuredTypoTerms,
  searchStructuredUnits,
  searchStructuredValueSegments,
  searchStructuredValueSummaries,
  STRUCTURED_CORPUS_KINDS,
} from '../../../db/schema.ts';
import { structuredScopePredicate } from './candidates.ts';
import type { StructuredSqlScope } from './candidates.ts';
import { structuredUnitPredicate } from './write.ts';
import type { StructuredUnitColumns } from './write.ts';

/*
 * Bounded retirement of superseded and abandoned generations, and of dead staff unit epochs.
 *
 * One public retirement transaction deletes at most `maxRows` physical rows. Every delete picks its
 * rows by ctid from a limited subquery and reports how many it removed (column `deleted`), so the
 * caller can spend the remaining budget on the next step and stop when it is used up. The steps of
 * one generation run in `STRUCTURED_RETIRE_TABLES` order, then the index rows of the generation,
 * then the scope row: a table is reached only when the tables before it are empty for the scope,
 * so no delete cascades into rows outside its own limit.
 */

/**
 * The structured tables of a scope in deletion order: children before the rows they reference.
 * Occurrences reference codes; level-3 value segments reference their summary and keyed-set
 * segments their set; every child of an entry (occurrences, codes, members, text and value
 * segments, value summaries, keyed-set segments and keyed sets, member postings) goes before the
 * entries.
 */
export const STRUCTURED_RETIRE_TABLES = [
  'occurrences',
  'codes',
  'members',
  'text-segments',
  'value-segments',
  'value-summaries',
  'keyed-set-segments',
  'keyed-sets',
  'member-postings',
  'typo-terms',
  'keys',
  'entries',
] as const;
export type StructuredRetireTable = (typeof STRUCTURED_RETIRE_TABLES)[number];

const RETIRE_TABLES = {
  codes: searchStructuredCodes,
  entries: searchStructuredEntries,
  'keyed-set-segments': searchStructuredKeyedSetSegments,
  'keyed-sets': searchStructuredKeyedSets,
  keys: searchStructuredKeys,
  'member-postings': searchStructuredMemberPostings,
  members: searchStructuredMembers,
  occurrences: searchStructuredOccurrences,
  'text-segments': searchStructuredTextSegments,
  'typo-terms': searchStructuredTypoTerms,
  'value-segments': searchStructuredValueSegments,
  'value-summaries': searchStructuredValueSummaries,
} satisfies Record<StructuredRetireTable, PgTable>;

const SQL_AND = sql` and `;
const [, STAFF_CORPUS] = STRUCTURED_CORPUS_KINDS;

const countDeleted = (deletion: SQL): SQL =>
  sql`with removed as (${deletion} returning 1) select count(*)::integer as deleted from removed`;

/** Deletes up to `limit` rows of one structured table of a retired scope. Column: `deleted`. */
export const structuredRetireTableStatement = (
  table: StructuredRetireTable,
  scope: StructuredSqlScope,
  limit: number,
): SQL => {
  const relation = RETIRE_TABLES[table];
  return countDeleted(
    sql`delete from ${relation} t where ${structuredScopePredicate(scope, 't')} and t.ctid = any(array(select v.ctid from ${relation} v where ${structuredScopePredicate(scope, 'v')} limit ${limit}::integer))`,
  );
};

/**
 * Deletes up to `limit` index rows of one retired generation of the unit. Column: `deleted`. Run
 * it after the structured tables of the generation's scope are empty.
 */
export const structuredRetireIndexEntriesStatement = (
  unit: StructuredUnitColumns,
  generationKey: string,
  limit: number,
): SQL =>
  countDeleted(
    sql`delete from ${searchIndexEntries} t where ${structuredUnitPredicate(unit, 't')} and t.generation_key = ${generationKey}::text and t.ctid = any(array(select v.ctid from ${searchIndexEntries} v where ${structuredUnitPredicate(unit, 'v')} and v.generation_key = ${generationKey}::text limit ${limit}::integer))`,
  );

/** No row of the structured table belongs to the scope row `t`. */
const scopeTableEmpty = (table: StructuredRetireTable): SQL =>
  sql`not exists (select 1 from ${RETIRE_TABLES[table]} c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id)`;

/**
 * Deletes the scope row of a retired generation once nothing references it. Column: `deleted`.
 * The index rows of the generation reference the scope without a cascade and every structured
 * table references it with one, so a scope that still has rows in any of them is not deleted and
 * the statement reports zero: the delete of the scope row never cascades. The index probe names
 * the unit and the generation of the scope row, the key of
 * `core_search_index_entries_generation_idx`, so it reads the index rows of that one generation
 * only.
 */
export const structuredRetireScopeStatement = (scope: StructuredSqlScope): SQL =>
  countDeleted(
    sql`delete from ${searchStructuredScopes} t where ${structuredScopePredicate(scope, 't')} and not exists (select 1 from ${searchIndexEntries} i where i.tenant_id = t.tenant_id and i.source_module_key = t.source_module_key and i.source_resource_type = t.source_resource_type and i.writer_module_key = t.writer_module_key and i.projection_key = t.projection_key and i.slice_key = t.slice_key and i.generation_key = t.generation_key and i.structured_scope_id = t.scope_id) and ${sql.join(STRUCTURED_RETIRE_TABLES.map(scopeTableEmpty), SQL_AND)}`,
  );

/**
 * The epochs of the ledger rows `v` of unit `u` that are neither serving nor building, as three
 * ranges of the ledger key around the live epochs, so a lookup never walks the live rows.
 */
const deadEpochSql = sql`(v.unit_epoch < least(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch)) or (v.unit_epoch > least(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch)) and v.unit_epoch < greatest(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch))) or v.unit_epoch > greatest(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch)))`;

/**
 * Deletes up to `limit` version ledger rows of a staff corpus scope whose epoch is neither the
 * serving nor the building epoch of their unit (an abandoned rebuild, or the epoch a flip
 * replaced). Column: `deleted`, the ledger rows deleted. The delete cascades to the epoch's entry
 * of the resource and its child rows; the limit counts ledger records, each with its cascade. The
 * shared runtime may delete exactly these rows and no live one. Readers never see such rows (they
 * filter on the serving epoch), so retirement is only storage work.
 */
export const structuredRetireStaffEpochsStatement = (scope: StructuredSqlScope, limit: number): SQL =>
  countDeleted(
    sql`delete from ${searchStructuredStaffVersions} t where ${structuredScopePredicate(scope, 't')} and t.ctid = any(array(select v.ctid from ${searchStructuredUnits} u join ${searchStructuredStaffVersions} v on v.tenant_id = u.tenant_id and v.scope_id = u.scope_id and v.unit_id = u.unit_id and ${deadEpochSql} where ${structuredScopePredicate(scope, 'u')} limit ${limit}::integer))`,
  );

/**
 * The staff corpus scopes of the tenant that hold a dead epoch (a ledger row of an epoch that is
 * neither serving nor building), the rediscovery of cleanup a crash or an interrupted retirement
 * left pending. One bounded probe per unit, by the ledger key. Column: `scope_id` (decimal text).
 */
export const structuredStaffRetirableScopesStatement = (tenantId: string): SQL =>
  sql`select s.scope_id::text as scope_id from ${searchStructuredScopes} s where s.tenant_id = ${tenantId}::uuid and s.corpus_kind = ${STAFF_CORPUS}::text and exists (select 1 from ${searchStructuredUnits} u where u.tenant_id = s.tenant_id and u.scope_id = s.scope_id and exists (select 1 from ${searchStructuredStaffVersions} v where v.tenant_id = u.tenant_id and v.scope_id = u.scope_id and v.unit_id = u.unit_id and ${deadEpochSql})) order by s.scope_id`;
