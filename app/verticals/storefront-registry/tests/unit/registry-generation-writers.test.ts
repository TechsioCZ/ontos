// @effect-diagnostics nodeBuiltinImport:off -- Writer contract reads checked-in Storefront Registry SQL; expires: 2027-03-31.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';
import { STOREFRONT_REGISTRY_GENERATION_FUNCTION } from '@app/storefront-registry-contracts/storefront-search-read-functions';

const drizzle = new URL('../../drizzle/', import.meta.url);
const migrations = readdirSync(drizzle)
  .toSorted()
  .map((directory) => readFileSync(new URL(`${directory}/migration.sql`, drizzle), 'utf-8'));

/** The last definition of every routine across the owner's migrations, by name. */
const routines = new Map<string, string>();
for (const migration of migrations) {
  for (const match of migration.matchAll(
    /create\s+(?:or\s+replace\s+)?function\s+"?storefront_registry"?\."?(?<name>\w+)"?\s*\([\s\S]*?\$(?<tag>\w*)\$(?<body>[\s\S]*?)\$\k<tag>\$/giu,
  )) {
    routines.set(match.groups?.['name'] ?? '', match.groups?.['body'] ?? '');
  }
}

/** The facts a Guest admission reads through the current storefront application. */
const guestRelevant = ['storefront_applications', 'storefront_application_revisions'];
const writes = (body: string, table: string) =>
  new RegExp(`(?:insert\\s+into|update|delete\\s+from)\\s+(?:"?storefront_registry"?\\.)?"?${table}"?\\b`, 'iu').test(
    body,
  );
/** A binding that stops being ACTIVE ends a Guest admission; a new binding admits nothing an answer refused. */
const endsBinding = (body: string) =>
  /(?:update|delete\s+from)\s+(?:"?storefront_registry"?\.)?"?storefront_client_bindings"?\b/iu.test(body);

it('advances the Registry generation in every routine that writes a storefront application or ends a binding', () => {
  const writers = [...routines].filter(
    ([, body]) => guestRelevant.some((table) => writes(body, table)) || endsBinding(body),
  );
  expect(writers.map(([name]) => name).toSorted()).toEqual([
    'register_storefront_application',
    'revise_storefront_application',
    'revoke_storefront_client_binding',
  ]);
  for (const [name, body] of writers) {
    expect(body, name).toMatch(/storefront_registry\.advance_generation\(/u);
  }
  expect(STOREFRONT_REGISTRY_GENERATION_FUNCTION).toBe('"storefront_registry"."registry_generation"');
  expect(migrations.join('\n')).toContain(
    'GRANT EXECUTE ON FUNCTION "storefront_registry"."registry_generation"() TO ontos_runtime;',
  );
});
