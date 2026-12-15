import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import { coreSearchDocumentConstraintMatches } from '../../src/db/search-document-constraint.ts';
import { searchIndexEntries } from '../../src/db/schema.ts';

it('the verifier accepts the schema-owned document bound but not changed, missing or unbounded variants', () => {
  const check = getTableConfig(searchIndexEntries).checks.find(
    ({ name }) => name === 'core_search_index_entries_document_ck',
  );
  if (check === undefined) {
    throw new Error('Missing schema-owned search document constraint');
  }
  const definition = new PgDialect().sqlToQuery(check.value).sql;
  expect(coreSearchDocumentConstraintMatches(definition)).toBe(true);
  for (const invalid of [
    definition.replace('40000', '10818202'),
    definition.replace('40000', '40001'),
    definition.replace('300', '301'),
    definition.replace('btrim', 'ltrim'),
    definition.replace('> 0', '>= 0'),
    `${definition} or true`,
    '',
  ]) {
    expect(invalid).not.toBe(definition);
    expect(coreSearchDocumentConstraintMatches(invalid)).toBe(false);
  }
});
