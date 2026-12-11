import { Schema } from 'effect';
import { catalogInputFrameLimitStage } from './price-group-current-input.ts';

export const version = 'ontos.price-group-current.fixture.v1' as const;
const strict = { parseOptions: { onExcessProperty: 'error' as const } };

const BusinessFailureSchema = Schema.Struct({
  code: Schema.optionalKey(
    Schema.Literals([
      'action_invocation_persistence_failed',
      'action_permission_check_failed',
      'action_policy_evaluation_failed',
      'action_transaction_failed',
      'price_group_persistence_unavailable',
      'module_state_check_unavailable',
      'operation_context_unavailable',
      // Exactly the code literals of the generated retire and definition-revision problem schemas.
      'action_approval_required',
      'action_permission_denied',
      'module_state_denied',
      'operation_context_denied',
      'operation_context_invalid',
      'action_invocation_not_found',
      'price_group_not_found',
      'action_request_hash_conflict',
      'action_invocation_state_invalid',
      'price_group_code_conflict',
      'price_group_lifecycle_conflict',
      'price_group_effective_period_conflict',
      'price_group_retirement_effective_time_conflict',
      'price_group_meaning_change_requires_new_identity',
      'price_group_semantic_identity_conflict',
      'price_group_currentness_failure',
      'price_group_expected_current_conflict',
      'price_group_idempotency_reuse_conflict',
      'price_group_tenant_scope_failure',
      'action_policy_denied',
    ]),
  ),
  stage: Schema.Literals([
    'BOOTSTRAP_OWNED_DATABASE',
    'BOOTSTRAP_CONFIGURATION',
    'BOOTSTRAP_MIGRATION',
    'BOOTSTRAP_RUNTIME',
    'BOOTSTRAP_OTHER',
    'CREATE_INVALID',
    'CREATE_AUTHENTICATION',
    'CREATE_FORBIDDEN',
    'CREATE_CONFLICT',
    'CREATE_UNAVAILABLE',
    'CREATE_INTERNAL',
    'CREATE_DECODE',
    'MUTATION_INVALID',
    'MUTATION_AUTHENTICATION',
    'MUTATION_FORBIDDEN',
    'MUTATION_NOT_FOUND',
    'MUTATION_CONFLICT',
    'MUTATION_INELIGIBLE',
    'MUTATION_PRECONDITION',
    'MUTATION_UNAVAILABLE',
    'MUTATION_COMMIT_INDETERMINATE',
    'MUTATION_INTERNAL',
    'MUTATION_DECODE',
  ]),
  type: Schema.Literal('FAILED'),
  version: Schema.Literal(version),
});
export type FailedResponseCode = NonNullable<(typeof BusinessFailureSchema.Type)['code']>;

export const FailedResponseSchema = Schema.Union([
  Schema.Struct({
    stage: Schema.Literal(catalogInputFrameLimitStage),
    type: Schema.Literal('FAILED'),
    version: Schema.Literal(version),
  }).annotate(strict),
  BusinessFailureSchema,
]);
