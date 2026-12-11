// @effect-diagnostics nodeBuiltinImport:off -- Writer contract reads checked-in Assortment SQL; expires: 2027-03-31.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';
import { ASSORTMENT_DECISION_SET_GENERATION_FUNCTION } from '@app/assortment-contracts/storefront-search-read-functions';

const drizzle = new URL('../../drizzle/', import.meta.url);
const sql = readdirSync(drizzle)
  .toSorted()
  .map((directory) => readFileSync(new URL(`${directory}/migration.sql`, drizzle), 'utf-8'))
  .join('\n');

/** Every Assortment material fact a Guest visibility decision (and so a coverage seal) reads. */
const materialFacts = [
  'assortment_admission_set_entries',
  'assortment_admission_sets',
  'assortment_applicability_binding_end_facts',
  'assortment_applicability_bindings',
  'assortment_closed_boundaries',
  'assortment_closed_boundary_end_facts',
  'assortment_collection_revisions',
  'assortment_rule_retirement_facts',
  'assortment_rule_revisions',
  'assortment_stable_rules',
];

it('advances the decision-set generation on every write of a Guest material fact', () => {
  const fenced = [
    ...sql.matchAll(
      /CREATE TRIGGER "\w+" AFTER INSERT OR UPDATE OR DELETE ON "assortment"\."(?<table>\w+)" FOR EACH ROW EXECUTE FUNCTION "assortment"\."advance_decision_set_fence"\(\);/gu,
    ),
  ].map((match) => match.groups?.['table']);
  expect(fenced.toSorted((left = '', right = '') => left.localeCompare(right))).toEqual(materialFacts);
  expect(sql).not.toMatch(/DROP TRIGGER[^;]*assortment_decision_set_fence/iu);
  // The fence routine replaces the generation on every fired row; the seal records it as its policy epoch.
  expect(sql).toMatch(/ON CONFLICT \(tenant_id\) DO UPDATE\s+SET generation = gen_random_uuid\(\)/u);
  expect(ASSORTMENT_DECISION_SET_GENERATION_FUNCTION).toBe('"assortment"."decision_set_generation"');
  expect(sql).toContain('GRANT EXECUTE ON FUNCTION "assortment"."decision_set_generation"() TO ontos_runtime;');
});
