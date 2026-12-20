import { expect, it } from 'effect-rstest';
import { DECISION_SET_FENCE_SOURCE_TABLES } from '../../src/database/schema.ts';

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

it('includes every Guest visibility material fact in the decision fence inventory', () => {
  expect([...DECISION_SET_FENCE_SOURCE_TABLES].toSorted()).toEqual(materialFacts);
});
