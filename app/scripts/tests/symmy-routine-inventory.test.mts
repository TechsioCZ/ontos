import { expect, it } from 'effect-rstest';

import { symmyExecutionRoutineMismatches } from '../../verticals/symmy-integration/scripts/verify-db-schema.mts';
import type { SymmyExecutionRoutineFacts } from '../../verticals/symmy-integration/scripts/verify-db-schema.mts';

// Trigger, fixture and membership-ledger routines the runtime role never calls directly.
const privateRoutines = new Set([
  'checked_symmy_outcome',
  'advance_route_change_token',
  'carry_variant_sales_terms',
  'erase_symmy_effect_payload',
  'erase_symmy_plan_payload',
  'forget_shop_copies',
  'guard_route_enrollment_record',
  'guard_symmy_membership_route',
  'is_operation_extension',
  'is_unit_extension',
  'lock_membership_pin_authority',
  'materialize_demo_group_membership_route',
  'publish_route_execution_gate',
  'queue_shop_copy',
  'queue_stock_copy',
  'requeue_erased_job_copies',
  'requeue_erased_stock_copies',
  'require_membership_order_binding',
  'require_membership_order_reservation',
  'require_symmy_effect_pins',
  'restore_symmy_job_plan',
  'restrict_membership_pin_retirement',
  'settle_fenced_membership_orders',
  'stamp_effect_settlement',
  'symmy_membership_ledger_namespace',
  'symmy_membership_lineage',
  'symmy_original_route_active',
]);
// The route and membership triggers run as the table owner so the runtime role can write their rows.
const invokerRoutines = new Set([
  'carry_variant_sales_terms',
  'checked_symmy_outcome',
  'compact_symmy_job_plan',
  'erase_symmy_effect_payload',
  'erase_symmy_plan_payload',
  'forget_shop_copies',
  'guard_route_enrollment_record',
  'is_operation_extension',
  'is_unit_extension',
  'pin_symmy_fixture_plan',
  'queue_shop_copy',
  'queue_stock_copy',
  'requeue_erased_job_copies',
  'requeue_erased_stock_copies',
  'restore_symmy_job_plan',
  'settle_fenced_membership_orders',
  'stamp_effect_settlement',
  'symmy_job_effect_pin',
  'symmy_membership_ledger_namespace',
  'symmy_membership_lineage',
  'symmy_original_route_active',
  'symmy_source_selector_code',
]);

// Demo's deployed catalog plus main's plan pins, effect read and media routines.
const routines: readonly SymmyExecutionRoutineFacts[] = `
advance_route_change_token answer_symmy_owner_call can_execute_symmy_job_effect carry_variant_sales_terms checked_symmy_outcome
claim_symmy_job_effect claim_symmy_job_notification claim_symmy_owner_call
erase_symmy_effect_payload erase_symmy_plan_payload guard_route_enrollment_record is_operation_extension is_unit_extension lock_symmy_enrollment_snapshot
lock_symmy_privacy_execution mark_symmy_job_effect_blocked mark_symmy_job_effect_indeterminate
mark_symmy_job_effect_unavailable materialize_demo_group_membership_route pin_symmy_fixture_plan pin_symmy_owner_call
publish_route_execution_gate purge_symmy_job_intents purge_symmy_sync_intents queue_shop_copy queue_stock_copy requeue_erased_job_copies
forget_shop_copies requeue_erased_stock_copies read_symmy_job_effect_state
read_symmy_job_effect_states read_symmy_job_execution read_symmy_job_lifecycle read_symmy_job_notification_wake
read_symmy_job_outcomes read_symmy_job_request read_symmy_job_staff_facts read_symmy_privacy_execution
read_symmy_sync_lifecycle
record_symmy_owner_executor record_symmy_owner_invocation record_symmy_owner_receipt record_symmy_owner_request
record_symmy_price_change record_symmy_privacy_execution record_symmy_resolved_effect release_symmy_owner_call settle_symmy_job_effect settle_symmy_job_notification stamp_effect_settlement
symmy_job_waits_for_older symmy_superseded_customers symmy_next_job_in_turn symmy_original_route_active symmy_source_selector_code guard_symmy_membership_route lock_membership_pin_authority
record_symmy_membership_orders require_membership_order_binding require_membership_order_reservation
require_symmy_effect_pins reserve_symmy_membership_order reserve_symmy_membership_orders restrict_membership_pin_retirement settle_fenced_membership_orders
symmy_membership_ledger_namespace symmy_membership_lineage
compact_symmy_job_plan restore_symmy_job_plan symmy_job_effect_pin read_symmy_job_effect
find_symmy_media_asset record_symmy_media_asset replace_symmy_media_asset
`
  .trim()
  .split(/\s+/u)
  .toSorted()
  .map((name) => ({
    definer: !invokerRoutines.has(name),
    name,
    public_execute: false,
    result_type: name === 'read_symmy_job_staff_facts' ? 'TABLE(facts jsonb, state text)' : '',
    runtime_execute: !privateRoutines.has(name),
    safe_settings: true,
  }));

it('accepts the joined migration inventory including the private definer materialization trigger', () => {
  expect(routines).toHaveLength(73);
  expect(symmyExecutionRoutineMismatches(routines)).toEqual([]);
});

it('rejects the five-column staff reader even when its name and grants match', () => {
  const result =
    'TABLE("legalEntityId" uuid, "partnerPrincipalId" uuid, "routeKey" text, status text, version double precision)';
  const main = routines.map((routine) =>
    routine.name === 'read_symmy_job_staff_facts' ? { ...routine, result_type: result } : routine,
  );
  expect(symmyExecutionRoutineMismatches(main)).toEqual([
    `routine read_symmy_job_staff_facts: expected TABLE(facts jsonb, state text), got ${result}`,
  ]);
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
        result_type: 'void',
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
