import { isTable } from 'drizzle-orm';
import { getTableConfig, pgSchema, uuid } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import { principals } from '../../src/db/schema.ts';

/** Every table the Core schema module exports, so a new table cannot escape the check. */
const coreTables: readonly PgTable[] = Object.values(await import('../../src/db/schema.ts')).flatMap((value) =>
  isTable(value) ? [value] : [],
);

const TENANT_COLUMN = 'tenant_id';

/**
 * A reference between two tenant-owned tables must carry the tenant on both sides, so the database itself rejects a
 * row that points into another tenant even when application validation is bypassed.
 */
const crossTenantReferences = (tables: readonly PgTable[]): readonly string[] =>
  tables.flatMap((table) => {
    const config = getTableConfig(table);
    if (!config.columns.some((column) => column.name === TENANT_COLUMN)) {
      return [];
    }
    return config.foreignKeys.flatMap((foreignKey) => {
      const reference = foreignKey.reference();
      const target = getTableConfig(reference.foreignTable);
      if (!target.columns.some((column) => column.name === TENANT_COLUMN)) {
        return [];
      }
      const pairsTenant = reference.columns.some(
        (column, index) => column.name === TENANT_COLUMN && reference.foreignColumns[index]?.name === TENANT_COLUMN,
      );
      return pairsTenant
        ? []
        : [
            `${config.name}(${reference.columns.map(({ name }) => name).join(', ')}) -> ${target.name}(${reference.foreignColumns.map(({ name }) => name).join(', ')})`,
          ];
    });
  });

it('pairs tenant_id in every foreign key between tenant-owned Core tables', () => {
  expect(coreTables.length).toBeGreaterThan(0);
  expect(crossTenantReferences(coreTables)).toEqual([]);
});

it('reports a tenant-owned reference that omits the tenant', () => {
  const unscoped = pgSchema('core').table('unscoped_reference_fixture', {
    principalId: uuid('principal_id').references(() => principals.principalId),
    tenantId: uuid('tenant_id').notNull(),
  });
  expect(crossTenantReferences([unscoped])).toEqual([
    'unscoped_reference_fixture(principal_id) -> principals(principal_id)',
  ]);
});
