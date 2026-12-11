import type { Column, SQL } from 'drizzle-orm';
import { Effect } from 'effect';

import { sellableStaffEntryRevisions } from '../../src/database/schema.ts';

/** The read of a Variant or Package Definition for its staff entry, answered with no record. */
const noSellableRecord = {
  from: () => {
    const ordered = { orderBy: () => ({ limit: () => Effect.succeed([]) }) };
    const joined = { leftJoin: () => joined, where: () => ordered };
    return joined;
  },
};

/** The raise of a staff entry revision, answered as done. */
const raisedRevision = { values: () => ({ onConflictDoUpdate: () => Effect.void }) };

/**
 * A partially mocked Catalog transaction that also answers the two statements a Variant or Package Definition staff
 * entry write starts with: raising the record's staff entry revision succeeds, and reading the record finds none, so
 * the change writes no staff entry. Every other statement reaches the mock. The staff entry itself is proved on
 * PostgreSQL (`sellable-staff-index-postgres.test.ts`).
 */
export const withSellableStaffStatements = <InsertedTable, Inserted, Selected, Updated>(transaction: {
  readonly insert: (table: InsertedTable) => Inserted;
  readonly select: () => Selected;
  readonly update: Updated;
}) => ({
  ...transaction,
  insert: (table: InsertedTable) =>
    Object.is(table, sellableStaffEntryRevisions) ? raisedRevision : transaction.insert(table),
  select: (fields?: Readonly<Record<string, SQL | Column>>) =>
    fields?.['staffEntryRevision'] === undefined ? transaction.select() : noSellableRecord,
});
