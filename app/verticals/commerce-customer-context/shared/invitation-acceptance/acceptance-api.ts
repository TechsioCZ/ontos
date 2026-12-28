import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { HttpApiMiddleware } from 'effect/http-api';

import { CounterpartyPermissionScopeSchema } from '../domain/access-contract.ts';
import { InvitationClaimProofReferenceSchema } from '../domain/invitation-contract.ts';
import { CounterpartyPermissionCodeSchema } from '../domain/permission-catalog.ts';

/** The invitation and the Counterparty as the owner states them on the wire: identifiers, never interchangeable. */
const invitationId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('InvitationId')));
const counterpartyId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('CounterpartyResourceId')),
);

/**
 * Accepting a Counterparty access invitation as an already signed-in customer (product owner, 8 December 2026). The
 * customer presents the secret the invitation message carried; the owner redeems it for the customer, checks that the
 * customer's own verified address is the one the message went to, and claims the invitation through the governed claim
 * Action as the customer. The secret travels as plain JSON from the edge; once decoded it is `Redacted`, is unwrapped
 * only to compute its digest, and only that digest reaches redemption. No answer ever names it.
 *
 * Every invitation the presented secret does not open — unknown, revoked, claimed by somebody else, of another company
 * or Storefront, or a wrong secret — is one `invitation_not_found`. Only a verified secret can learn that the invitation
 * expired or that it was sent to another address.
 */
export const AcceptCounterpartyAccessInvitationPayloadSchema = Schema.Struct({
  claimProofReference: InvitationClaimProofReferenceSchema,
  invitationId,
  invitationSecret: Schema.Redacted(
    Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(16), Schema.isMaxLength(200)),
  ),
});

export const AcceptCounterpartyAccessInvitationResultSchema = Schema.Struct({
  counterpartyId,
  invitationId,
  /**
   * `ALREADY_ACCEPTED` repeats an acceptance this same customer completed with this same secret; `REPLAYED` is that
   * same request again under the Idempotency-Key it committed with.
   */
  outcome: Schema.Literals(['ACCEPTED', 'ALREADY_ACCEPTED', 'REPLAYED']),
  permissions: Schema.Array(CounterpartyPermissionCodeSchema),
  scope: CounterpartyPermissionScopeSchema,
});
export type AcceptCounterpartyAccessInvitationResult = typeof AcceptCounterpartyAccessInvitationResultSchema.Type;

export const AcceptCounterpartyAccessInvitationActionInvalidProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionInvalidProblem',
  400,
);
export const AcceptCounterpartyAccessInvitationActionAuthenticationProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionAuthenticationProblem',
  401,
);
export const AcceptCounterpartyAccessInvitationActionForbiddenProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionForbiddenProblem',
  403,
  {
    code: Schema.Literals([
      'action_approval_required',
      'action_permission_denied',
      'module_state_denied',
      'operation_context_denied',
      'operation_context_invalid',
      'counterparty_scope_mismatch',
      'invitation_email_unverified',
      'invitation_recipient_mismatch',
      'principal_scope_mismatch',
    ]),
    reasons: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  },
);
export const AcceptCounterpartyAccessInvitationActionNotFoundProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionNotFoundProblem',
  404,
  {
    code: Schema.Literals(['action_invocation_not_found', 'invitation_not_found']),
  },
);
export const AcceptCounterpartyAccessInvitationActionConflictProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionConflictProblem',
  409,
  {
    code: Schema.Literals([
      'action_request_hash_conflict',
      'action_invocation_state_invalid',
      'invitation_revision_conflict',
    ]),
  },
);
export const AcceptCounterpartyAccessInvitationActionIneligibleProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionIneligibleProblem',
  422,
  {
    code: Schema.Literals([
      'action_policy_denied',
      'administrative_scope_exceeded',
      'bootstrap_required',
      'grantor_not_authorized',
      'invitation_claim_proof_consumed',
      'invitation_claim_proof_invalid',
      'invitation_claimant_mismatch',
      'invitation_expired',
      'invitation_invalid',
      'inviter_authority_denied',
      'permission_not_delegable',
      'permission_scope_not_allowed',
      'principal_not_eligible',
      'reason_required',
    ]),
  },
);
export const AcceptCounterpartyAccessInvitationActionPreconditionProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionPreconditionProblem',
  428,
);
export const AcceptCounterpartyAccessInvitationActionRateLimitedProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionRateLimitedProblem',
  429,
  {
    code: Schema.Literal('invitation_rate_limited'),
  },
);
export const AcceptCounterpartyAccessInvitationActionUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionUnavailableProblem',
  503,
  {
    code: Schema.Literals([
      'action_invocation_persistence_failed',
      'action_permission_check_failed',
      'action_policy_evaluation_failed',
      'action_transaction_failed',
      'module_state_check_unavailable',
      'operation_context_unavailable',
      'counterparty_access_unavailable',
    ]),
  },
);
export const AcceptCounterpartyAccessInvitationActionAlreadyCommittedProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionAlreadyCommittedProblem',
  409,
  {
    code: Schema.Literal('action_already_committed'),
    invocationId: Schema.String,
    resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
    retryCommand: Schema.Literal(false),
  },
);
export const AcceptCounterpartyAccessInvitationActionCommitIndeterminateProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionCommitIndeterminateProblem',
  503,
  {
    invocationId: Schema.String,
    resolution: Schema.Literal('RESOLVE_COMMIT'),
    retryCommand: Schema.Literal(false),
  },
);
export const AcceptCounterpartyAccessInvitationActionInternalProblemSchema = makeProblemDetailsSchema(
  'AcceptCounterpartyAccessInvitationActionInternalProblem',
  500,
);

export type AcceptCounterpartyAccessInvitationActionProblem =
  | typeof AcceptCounterpartyAccessInvitationActionInvalidProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionAuthenticationProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionForbiddenProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionNotFoundProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionConflictProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionIneligibleProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionPreconditionProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionRateLimitedProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionUnavailableProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionAlreadyCommittedProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionCommitIndeterminateProblemSchema.Type
  | typeof AcceptCounterpartyAccessInvitationActionInternalProblemSchema.Type;

export class AcceptCounterpartyAccessInvitationSchemaErrorMiddleware extends HttpApiMiddleware.Service<AcceptCounterpartyAccessInvitationSchemaErrorMiddleware>()(
  'commerce-customer-context/AcceptCounterpartyAccessInvitationSchemaErrorMiddleware',
  { error: AcceptCounterpartyAccessInvitationActionInvalidProblemSchema },
) {}

const acceptErrors = [
  AcceptCounterpartyAccessInvitationActionInvalidProblemSchema,
  AcceptCounterpartyAccessInvitationActionAuthenticationProblemSchema,
  AcceptCounterpartyAccessInvitationActionForbiddenProblemSchema,
  AcceptCounterpartyAccessInvitationActionNotFoundProblemSchema,
  AcceptCounterpartyAccessInvitationActionConflictProblemSchema,
  AcceptCounterpartyAccessInvitationActionIneligibleProblemSchema,
  AcceptCounterpartyAccessInvitationActionPreconditionProblemSchema,
  AcceptCounterpartyAccessInvitationActionRateLimitedProblemSchema,
  AcceptCounterpartyAccessInvitationActionUnavailableProblemSchema,
  AcceptCounterpartyAccessInvitationActionAlreadyCommittedProblemSchema,
  AcceptCounterpartyAccessInvitationActionCommitIndeterminateProblemSchema,
  AcceptCounterpartyAccessInvitationActionInternalProblemSchema,
] as const;

/**
 * A `const` chain and a named group type, as every group of this vertical (see the claim Action's contract).
 *
 * @public
 */
export const acceptCounterpartyAccessInvitationGroupDefinition = HttpApiGroup.make('acceptCounterpartyAccessInvitation')
  .add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/counterparty-access-invitation-acceptance', {
      error: acceptErrors,
      payload: Schema.toEncoded(AcceptCounterpartyAccessInvitationPayloadSchema),
      success: AcceptCounterpartyAccessInvitationResultSchema,
    }),
  )
  .middleware(AcceptCounterpartyAccessInvitationSchemaErrorMiddleware);

export type AcceptCounterpartyAccessInvitationGroupContract = HttpApiGroup.HttpApiGroup<
  'acceptCounterpartyAccessInvitation',
  HttpApiGroup.Endpoints<typeof acceptCounterpartyAccessInvitationGroupDefinition>
>;

const AcceptCounterpartyAccessInvitationGroup: AcceptCounterpartyAccessInvitationGroupContract =
  acceptCounterpartyAccessInvitationGroupDefinition;

export const AcceptCounterpartyAccessInvitationApi = HttpApi.make('AcceptCounterpartyAccessInvitationApi').add(
  AcceptCounterpartyAccessInvitationGroup,
);
