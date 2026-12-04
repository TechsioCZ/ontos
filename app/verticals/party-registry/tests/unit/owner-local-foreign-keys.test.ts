import { isTable } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import * as contactsSchemaExports from '../../src/db/engagement-schema.ts';
import { CONTACTS_SCHEMA_NAME } from '../../src/db/engagement-schema.ts';
import * as partySchemaExports from '../../src/db/schema.ts';
import { PARTY_SCHEMA_NAME } from '../../src/db/schema.ts';

const ownedSchemas: ReadonlySet<string> = new Set([PARTY_SCHEMA_NAME, CONTACTS_SCHEMA_NAME]);

/** Every table the two Drizzle schema modules export, so a new table cannot escape the check. */
const ownedTables: ReadonlySet<PgTable> = new Set(
  [...Object.values(partySchemaExports), ...Object.values(contactsSchemaExports)].flatMap((value) =>
    isTable(value) ? [value] : [],
  ),
);

it('keeps every Party Registry foreign key inside the schemas this MicroVertical owns', () => {
  expect(ownedTables.size).toBeGreaterThan(0);
  const crossOwnerReferences = [...ownedTables].flatMap((table) => {
    const config = getTableConfig(table);
    return config.foreignKeys.flatMap((foreignKey) => {
      const target = getTableConfig(foreignKey.reference().foreignTable);
      return ownedSchemas.has(target.schema ?? 'public')
        ? []
        : [`${config.schema}.${config.name} -> ${target.schema ?? 'public'}.${target.name}`];
    });
  });
  expect(crossOwnerReferences).toEqual([]);
});
