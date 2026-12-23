// @effect-diagnostics nodeBuiltinImport:off -- Writer contract reads checked-in Market Catalog SQL; expires: 2027-03-31.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';
import { MARKET_CATALOG_COMPLETENESS_GENERATION_FUNCTION } from '../../shared/domain/storefront-search-read-functions.ts';

const drizzle = new URL('../../drizzle/', import.meta.url);
const migrations = readdirSync(drizzle)
  .toSorted()
  .map((directory) => readFileSync(new URL(`${directory}/migration.sql`, drizzle), 'utf-8'));

/** The last definition of every routine across the owner's migrations, by name. */
const routines = new Map<string, string>();
for (const migration of migrations) {
  for (const match of migration.matchAll(
    /create\s+(?:or\s+replace\s+)?function\s+"?commerce_market_catalog"?\."?(?<name>\w+)"?\s*\([\s\S]*?\$(?<tag>\w*)\$(?<body>[\s\S]*?)\$\k<tag>\$/giu,
  )) {
    routines.set(match.groups?.['name'] ?? '', match.groups?.['body'] ?? '');
  }
}

/** The facts a Guest admission reads through market resolution and eligible market tuples. */
const guestRelevant = [
  'markets',
  'market_definition_revisions',
  'market_lifecycle_periods',
  'storefront_associations',
  'storefront_association_revisions',
];
const writes = (body: string, table: string) =>
  new RegExp(
    `(?:insert\\s+into|update|delete\\s+from)\\s+(?:"?commerce_market_catalog"?\\.)?"?${table}"?\\b`,
    'iu',
  ).test(body);

it('advances the completeness generation in every routine that writes a market fact or storefront association', () => {
  const writers = [...routines].filter(([, body]) => guestRelevant.some((table) => writes(body, table)));
  expect(writers.length).toBeGreaterThan(0);
  for (const [name, body] of writers) {
    expect(body, name).toMatch(/commerce_market_catalog\.advance_completeness_generation\(/u);
  }
  expect(MARKET_CATALOG_COMPLETENESS_GENERATION_FUNCTION).toBe('"commerce_market_catalog"."completeness_generation"');
  expect(migrations.join('\n')).toContain(
    'GRANT EXECUTE ON FUNCTION "commerce_market_catalog"."completeness_generation"() TO ontos_runtime;',
  );
});

it('reads for a Guest admission only the facts whose writers advance the completeness generation', () => {
  // Market resolution and eligible tuples (and the Guest projection's market snapshot, which calls it) read one routine;
  // a retirement's own command ledger (`market_retirement_admissions`) is not among its facts: the retirement reaches a
  // Guest admission only as the lifecycle period it writes.
  const body = routines.get('read_market_eligibility_snapshot') ?? '';
  const read = new Set(
    [...body.matchAll(/(?:from|join)\s+"?commerce_market_catalog"?\."?(?<table>\w+)"?/giu)].map(
      (match) => match.groups?.['table'] ?? '',
    ),
  );
  read.delete('market_catalog_completeness_generations');
  expect([...read].filter((table) => !guestRelevant.includes(table))).toEqual([]);
  expect(read.has('market_lifecycle_periods')).toBe(true);
  expect(routines.get('read_guest_projection_market_snapshot')).toContain(
    'commerce_market_catalog.read_market_eligibility_snapshot(',
  );
});
