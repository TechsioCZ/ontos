import { sql } from 'drizzle-orm';
import type { SQLWrapper } from 'drizzle-orm';

import { accessCatalogEntries, accessCatalogFieldPaths } from '../../db/schema.ts';
import type { CatalogSnapshotEntry } from '../model.ts';

// A single-table select drops the table prefix of the columns at the top level of an expression, which
// would turn this correlation into a comparison of the inner table with itself. Nesting keeps the prefix.
const pathsOfEntry = sql`(
  select jsonb_agg(${accessCatalogFieldPaths.fieldPath} order by ${accessCatalogFieldPaths.fieldPath})
  from ${accessCatalogFieldPaths}
  where ${accessCatalogFieldPaths.catalogSnapshotId} = ${accessCatalogEntries.catalogSnapshotId}
    and ${accessCatalogFieldPaths.capabilityKey} = ${accessCatalogEntries.capabilityKey}
)`;

/** The paths an operator recorded beside an entry whose release was published before releases carried them. */
export const recordedFieldPaths = sql<CatalogSnapshotEntry['fields'] | null>`${pathsOfEntry}`;

/** A point read supplies a correlated lookup; a bulk read supplies the paths grouped by the same two keys. */
export const reviewedEntryWithPaths = (paths: SQLWrapper) => sql<CatalogSnapshotEntry>`case
  when ${accessCatalogEntries.entryJson} -> 'fields' is not null then ${accessCatalogEntries.entryJson}
  else ${accessCatalogEntries.entryJson} || jsonb_strip_nulls(jsonb_build_object('fields', ${paths}))
end`;

/**
 * The stored entry as it was reviewed, for every reader that decides what a grant covers: the recorded
 * paths are read as its own. Only the check of the release's identity reads the stored row.
 */
export const reviewedEntryJson = sql<CatalogSnapshotEntry>`${reviewedEntryWithPaths(pathsOfEntry)}`;
