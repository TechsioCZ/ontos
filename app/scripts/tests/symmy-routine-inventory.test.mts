import { expect, it } from 'effect-rstest';

import { symmyExecutionRoutineMismatches } from '../../verticals/symmy-integration/scripts/verify-db-schema.mts';
import type { SymmyExecutionRoutineFacts } from '../../verticals/symmy-integration/scripts/verify-db-schema.mts';

// Trigger, fixture and membership-ledger routines the runtime role never calls directly.
const privateRoutines = new Set([
  'advance_route_change_token',
  'erase_symmy_effect_payload',
  'erase_symmy_plan_payload',
  'guard_route_enrollment_record',
  'guard_symmy_membership_route',
  'lock_membership_pin_authority',
  'materialize_demo_group_membership_route',
  'publish_route_execution_gate',
  'require_membership_order_binding',
  'require_membership_order_reservation',
  'restrict_membership_pin_retirement',
  'settle_fenced_membership_orders',
  'symmy_membership_ledger_namespace',
  'symmy_membership_lineage',
  'symmy_original_route_active',
]);
// The route and membership triggers run as the table owner so the runtime role can write their rows.
const invokerRoutines = new Set([
  'erase_symmy_effect_payload',
  'erase_symmy_plan_payload',
  'guard_route_enrollment_record',
  'pin_symmy_fixture_plan',
  'settle_fenced_membership_orders',
  'symmy_membership_ledger_namespace',
  'symmy_membership_lineage',
  'symmy_original_route_active',
  'symmy_source_selector_code',
]);

// Actual migrated catalog observed on stage: no connection or credentials are needed for this regression.
const routines: readonly SymmyExecutionRoutineFacts[] = `
advance_route_change_token can_execute_symmy_job_effect claim_symmy_job_effect claim_symmy_job_notification
erase_symmy_effect_payload erase_symmy_plan_payload guard_route_enrollment_record lock_symmy_enrollment_snapshot
lock_symmy_privacy_execution mark_symmy_job_effect_blocked mark_symmy_job_effect_indeterminate
mark_symmy_job_effect_unavailable materialize_demo_group_membership_route pin_symmy_fixture_plan
publish_route_execution_gate purge_symmy_job_intents purge_symmy_sync_intents read_symmy_job_effect_state
read_symmy_job_effect_states read_symmy_job_execution read_symmy_job_lifecycle read_symmy_job_notification_wake
read_symmy_job_staff_facts read_symmy_privacy_execution read_symmy_sync_lifecycle
record_symmy_owner_executor record_symmy_owner_invocation record_symmy_owner_receipt record_symmy_owner_request
record_symmy_privacy_execution record_symmy_resolved_effect settle_symmy_job_effect settle_symmy_job_notification
symmy_original_route_active symmy_source_selector_code guard_symmy_membership_route lock_membership_pin_authority
record_symmy_membership_orders require_membership_order_binding require_membership_order_reservation
reserve_symmy_membership_order restrict_membership_pin_retirement settle_fenced_membership_orders
symmy_membership_ledger_namespace symmy_membership_lineage
`
  .trim()
  .split(/\s+/u)
  .toSorted()
  .map((name) => ({
    definer: !invokerRoutines.has(name),
    name,
    public_execute: false,
    runtime_execute: !privateRoutines.has(name),
    safe_settings: true,
  }));

it('accepts the real 45-routine migration inventory including the private definer materialization trigger', () => {
  expect(routines).toHaveLength(45);
  expect(symmyExecutionRoutineMismatches(routines)).toEqual([]);
});

it('names broadened execution, unsafe settings or altered security mode on the definer triggers', () => {
  for (const [mutation, mismatch] of [
    [{ public_execute: true }, 'PUBLIC may execute it'],
    [{ runtime_execute: true }, 'runtime_execute is true, expected false'],
    [{ safe_settings: false }, 'search_path or row_security setting is missing'],
    [{ definer: false }, 'security definer is false, expected true'],
  ] as const) {
    for (const name of ['materialize_demo_group_membership_route', 'publish_route_execution_gate']) {
      expect(
        symmyExecutionRoutineMismatches(
          routines.map((routine) => (routine.name === name ? { ...routine, ...mutation } : routine)),
        ),
      ).toEqual([`routine ${name}: ${mismatch}`]);
    }
  }
});

it('still rejects missing routines, extra routines and duplicate overloads', () => {
  expect(
    symmyExecutionRoutineMismatches(routines.filter(({ name }) => name !== 'materialize_demo_group_membership_route')),
  ).not.toEqual([]);
  expect(
    symmyExecutionRoutineMismatches([
      ...routines,
      {
        definer: true,
        name: 'unexpected',
        public_execute: false,
        runtime_execute: false,
        safe_settings: true,
      },
    ]),
  ).not.toEqual([]);
  const [first] = routines;
  if (first === undefined) {
    throw new Error('missing catalog fixture');
  }
  expect(symmyExecutionRoutineMismatches([...routines, first])).not.toEqual([]);
});
