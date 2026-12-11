// @effect-diagnostics nodeBuiltinImport:off -- Writer contract reads checked-in Customer Context SQL; expires: 2027-03-31.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';
import { CUSTOMER_CONTEXT_GUEST_ADMISSION_GENERATION_FUNCTION } from '@app/commerce-customer-context-contracts/storefront-search-read-functions';

const drizzle = new URL('../../drizzle/', import.meta.url);
const migrations = readdirSync(drizzle)
  .toSorted()
  .map((directory) => readFileSync(new URL(`${directory}/migration.sql`, drizzle), 'utf-8'));

/** The last definition of every routine across the owner's migrations, by name. */
const routines = new Map<string, string>();
for (const migration of migrations) {
  for (const match of migration.matchAll(
    /create\s+(?:or\s+replace\s+)?function\s+"?commerce_customer_context"?\."?(?<name>\w+)"?\s*\([\s\S]*?\$(?<tag>\w*)\$(?<body>[\s\S]*?)\$\k<tag>\$/giu,
  )) {
    routines.set(match.groups?.['name'] ?? '', match.groups?.['body'] ?? '');
  }
}

const writes = (body: string, table: string) =>
  new RegExp(
    `(?:insert\\s+into|update|delete\\s+from)\\s+(?:"?commerce_customer_context"?\\.)?"?${table}"?\\b`,
    'iu',
  ).test(body);

it('advances the Guest admission generation wherever the Market bootstrap candidates a Guest admission reads change', () => {
  // The Guest admission reads the policy only through the candidate projection.
  const readers = [...routines].filter(([, body]) => /market_bootstrap_policy_candidate_revisions/u.test(body));
  expect(readers.map(([name]) => name).toSorted()).toEqual([
    'load_current_market_bootstrap_policy_candidates',
    'persist_market_bootstrap_policy_state',
  ]);
  const writers = [...routines].filter(([, body]) => writes(body, 'market_bootstrap_policy_candidate_revisions'));
  expect(writers.map(([name]) => name)).toEqual(['persist_market_bootstrap_policy_state']);
  for (const [name, body] of writers) {
    expect(body, name).toMatch(/insert\s+into\s+market_bootstrap_policy_candidate_generations/iu);
    expect(body, name).toMatch(/p_expected_generation \+ 1/u);
  }
  expect(CUSTOMER_CONTEXT_GUEST_ADMISSION_GENERATION_FUNCTION).toBe(
    '"commerce_customer_context"."guest_admission_generation"',
  );
  expect(migrations.join('\n')).toContain(
    'GRANT EXECUTE ON FUNCTION "commerce_customer_context"."guest_admission_generation"() TO ontos_runtime;',
  );
});
