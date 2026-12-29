import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';

export const AddSavedAddressActionInvalidProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionInvalidProblem',
  400,
);
export const AddSavedAddressActionAuthenticationProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionAuthenticationProblem',
  401,
);
export const AddSavedAddressActionForbiddenProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionForbiddenProblem',
  403,
  {
    code: Schema.Literals([
      'action_approval_required',
      'action_permission_denied',
      'module_state_denied',
      'operation_context_denied',
      'operation_context_invalid',
    ]),
    reasons: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  },
);
export const AddSavedAddressActionNotFoundProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionNotFoundProblem',
  404,
  { code: Schema.Literals(['action_invocation_not_found', 'saved_address_not_found']) },
);
export const AddSavedAddressActionConflictProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionConflictProblem',
  409,
  {
    code: Schema.Literals([
      'action_request_hash_conflict',
      'action_invocation_state_invalid',
      'saved_address_conflict',
      'saved_address_source_conflict',
      'saved_address_source_stale',
      'saved_address_source_target_already_bound',
    ]),
  },
);
export const AddSavedAddressActionIneligibleProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionIneligibleProblem',
  422,
  {
    code: Schema.Literals([
      'action_policy_denied',
      'saved_address_invalid',
      'saved_address_reconciliation_required',
      'saved_address_source_authority_denied',
      'saved_address_source_privacy_denied',
      'saved_address_source_recovery_required',
      'saved_address_source_transition_required',
    ]),
  },
);
export const AddSavedAddressActionPreconditionProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionPreconditionProblem',
  428,
);
export const AddSavedAddressActionUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'AddSavedAddressActionUnavailableProblem',
  503,
  {
    code: Schema.Literals([
      'action_invocation_persistence_failed',
      'action_permission_check_failed',
      'action_policy_evaluation_failed',
      'action_transaction_failed',
      'module_state_check_unavailable',
      'operation_context_unavailable',
      'address_book_unavailable',
    ]),
  },
);
export const AddSavedAddressActionAlreadyCommittedProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionAlreadyCommittedProblem',
  409,
  {
    code: Schema.Literal('action_already_committed'),
    invocationId: Schema.String,
    resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
    retryCommand: Schema.Literal(false),
  },
);
export const AddSavedAddressActionCommitIndeterminateProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionCommitIndeterminateProblem',
  503,
  {
    invocationId: Schema.String,
    resolution: Schema.Literal('RESOLVE_COMMIT'),
    retryCommand: Schema.Literal(false),
  },
);
export const AddSavedAddressActionInternalProblemSchema = makeProblemDetailsSchema(
  'AddSavedAddressActionInternalProblem',
  500,
);

export type AddSavedAddressActionProblem =
  | typeof AddSavedAddressActionInvalidProblemSchema.Type
  | typeof AddSavedAddressActionAuthenticationProblemSchema.Type
  | typeof AddSavedAddressActionForbiddenProblemSchema.Type
  | typeof AddSavedAddressActionNotFoundProblemSchema.Type
  | typeof AddSavedAddressActionConflictProblemSchema.Type
  | typeof AddSavedAddressActionIneligibleProblemSchema.Type
  | typeof AddSavedAddressActionPreconditionProblemSchema.Type
  | typeof AddSavedAddressActionUnavailableProblemSchema.Type
  | typeof AddSavedAddressActionAlreadyCommittedProblemSchema.Type
  | typeof AddSavedAddressActionCommitIndeterminateProblemSchema.Type
  | typeof AddSavedAddressActionInternalProblemSchema.Type;
