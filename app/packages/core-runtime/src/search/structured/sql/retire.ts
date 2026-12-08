import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import {
  searchIndexEntries,
  searchStructuredCodes,
  searchStructuredEntries,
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
} from '../../../db/schema.ts';
import { structuredScopePredicate, structuredTextArray } from './candidates.ts';
import type { StructuredSqlScope } from './candidates.ts';
import { structuredUnitPredicate } from './write.ts';
import type { StructuredUnitColumns } from './write.ts';

/*
 * Bounded retirement of superseded and abandoned generations.
 *
 * One retirement transaction deletes at most `maxRows` rows. Every delete picks its rows by ctid
 * from a limited subquery and reports how many it removed (column `deleted`), so the caller can
 * spend the remaining budget on the next step and stop when it is used up. The steps of one
 * generation run in `STRUCTURED_RETIRE_TABLES` order, then the index rows of the generation,
 * then the scope row: a table is reached only when the tables before it are empty for the scope,
 * so no delete cascades into rows outside its own limit.
 */

/**
 * The structured tables of a scope in deletion order: children before the rows they reference.
 * Occurrences reference codes; every child of an entry (occurrences, codes, members, text and value
 * segments, member postings) goes before the entries.
 */
export const STRUCTURED_RETIRE_TABLES = [
  'occurrences',
  'codes',
  'members',
  'text-segments',
  'value-segments',
  'member-postings',
  'typo-terms',
  'keys',
  'entries',
] as const;
export type StructuredRetireTable = (typeof STRUCTURED_RETIRE_TABLES)[number];

const RETIRE_TABLES = {
  codes: searchStructuredCodes,
  entries: searchStructuredEntries,
  keys: searchStructuredKeys,
  'member-postings': searchStructuredMemberPostings,
  members: searchStructuredMembers,
  occurrences: searchStructuredOccurrences,
  'text-segments': searchStructuredTextSegments,
  'typo-terms': searchStructuredTypoTerms,
  'value-segments': searchStructuredValueSegments,
} satisfies Record<StructuredRetireTable, PgTable>;

const SQL_AND = sql` and `;

const countDeleted = (deletion: SQL): SQL =>
  sql`with removed as (${deletion} returning 1) select count(*)::integer as deleted from removed`;

/**
 * Generations of the unit that hold index rows and are not in `keep` (the active generation and
 * the staging one). Column: `generation_key`. Covers structured and unstructured projections.
 * The collated key is the selected expression itself: PostgreSQL orders a DISTINCT query only by
 * an expression of its select list.
 */
export const structuredRetirableGenerationsStatement = (unit: StructuredUnitColumns, keep: readonly string[]): SQL =>
  sql`select distinct i.generation_key collate "C" as generation_key from ${searchIndexEntries} i where ${structuredUnitPredicate(unit, 'i')} and i.generation_key <> all(${structuredTextArray(keep)}) order by 1`;

/**
 * Scopes of the unit whose generation is not in `keep`, oldest first. Columns: `scope_id`
 * (decimal text), `generation_key`. A scope can outlive its index rows, so it is listed apart.
 */
export const structuredRetirableScopesStatement = (unit: StructuredUnitColumns, keep: readonly string[]): SQL =>
  sql`select s.scope_id::text as scope_id, s.generation_key from ${searchStructuredScopes} s where ${structuredUnitPredicate(unit, 's')} and s.generation_key <> all(${structuredTextArray(keep)}) order by s.scope_id`;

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
 * Deletes up to `limit` version ledger rows of a staff corpus scope whose epoch is neither the
 * serving nor the building epoch of their unit (an abandoned rebuild, or the epoch a flip
 * replaced). Column: `deleted`. The delete cascades to the epoch's entry of the resource and its
 * child rows; the shared runtime may delete exactly these rows and no live one. Readers never see
 * such rows (they filter on the serving epoch), so retirement is only storage work.
 */
export const structuredRetireStaffEpochsStatement = (scope: StructuredSqlScope, limit: number): SQL =>
  countDeleted(
    sql`delete from ${searchStructuredStaffVersions} t where ${structuredScopePredicate(scope, 't')} and t.ctid = any(array(select v.ctid from ${searchStructuredStaffVersions} v join ${searchStructuredUnits} u on u.tenant_id = v.tenant_id and u.scope_id = v.scope_id and u.unit_id = v.unit_id where ${structuredScopePredicate(scope, 'v')} and v.unit_epoch <> u.serving_epoch and v.unit_epoch is distinct from u.building_epoch limit ${limit}::integer))`,
  );
