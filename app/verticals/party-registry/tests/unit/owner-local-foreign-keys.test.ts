import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import { CONTACTS_SCHEMA_NAME, CONTACTS_TABLES } from '../../src/db/engagement-schema.ts';
import { PARTY_SCHEMA_NAME, PARTY_TABLES } from '../../src/db/schema.ts';

const ownedSchemas: ReadonlySet<string> = new Set([PARTY_SCHEMA_NAME, CONTACTS_SCHEMA_NAME]);

it('keeps every Party Registry foreign key inside the schemas this MicroVertical owns', () => {
  const crossOwnerReferences = [...PARTY_TABLES, ...CONTACTS_TABLES].flatMap((table) => {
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
