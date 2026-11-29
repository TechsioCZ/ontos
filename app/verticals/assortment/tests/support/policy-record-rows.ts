import { Predicate } from 'effect';

/** Columns every stored policy record carries, so a test states only what its question reads. */
const storedDefaults = {
  actionInvocationId: 'invocation-1',
  actorPrincipalId: 'principal-1',
  applicabilityBindingId: 'binding-1',
  fixtureScopeVersion: null,
  idempotencyKey: 'invocation-1',
  provenanceRef: 'test:provenance',
  reason: 'Test record',
  selectorTargetOwnerModuleId: null,
  selectorTargetResourceId: null,
  selectorTargetResourceType: null,
  stableRuleId: 'stable-rule-1',
};

/** The columns of a stored record a test states. */
export type TestPolicyRow = Readonly<Record<string, Date | number | string | null>>;

/** One row as an Assortment policy lookup routine answers it: a JSON document with ISO instants. */
export const policyRoutineRow = (row: TestPolicyRow) => ({
  payload: {
    ...storedDefaults,
    ...Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, Predicate.isDate(value) ? value.toISOString() : value]),
    ),
  },
});
