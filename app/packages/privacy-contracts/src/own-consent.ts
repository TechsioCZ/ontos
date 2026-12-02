/**
 * The consumer view of Privacy's own-Consent operations, for the storefront channel: the Read
 * `privacy.core.api.own-consents`, the Action `privacy.core.own-consent-withdraw` and the Read of that Action's commit. The credential is the
 * customer's own assertion for audience `privacy`; Privacy's own tests prove this view matches what it serves.
 */
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  OwnConsentWithdrawPayloadSchema,
  OwnConsentWithdrawResultSchema,
  OwnConsentsRequestSchema,
  OwnConsentsResponseSchema,
} from './domain/own-consent.ts';

export const OwnConsentsViewApi = HttpApi.make('OwnConsentsApi').add(
  HttpApiGroup.make('ownConsents').add(
    HttpApiEndpoint.post('execute', '/reads/own-consents', {
      error: [
        makeProblemDetailsSchema('OwnConsentsInvalidProblem', 400),
        makeProblemDetailsSchema('OwnConsentsAuthenticationProblem', 401),
        makeProblemDetailsSchema('OwnConsentsForbiddenProblem', 403),
        makeProblemDetailsSchema('OwnConsentsNotFoundProblem', 404),
        makeProblemDetailsSchema('OwnConsentsPolicyConflictProblem', 409),
        makeProblemDetailsSchema('OwnConsentsPolicyProblem', 422),
        makeRetryableProblemDetailsSchema('OwnConsentsUnavailableProblem', 503),
        makeProblemDetailsSchema('OwnConsentsInternalProblem', 500),
      ],
      payload: OwnConsentsRequestSchema,
      success: OwnConsentsResponseSchema,
    }),
  ),
);

/**
 * `privacy_action_rejected`: the scope is not a granted Consent of this customer with that decision.
 * `privacy_own_consent_denied` (403): the profile owner or the session refuses.
 * `privacy_own_consent_unavailable` (503): nothing was committed.
 */
export const OwnConsentWithdrawViewApi = HttpApi.make('OwnConsentWithdrawActionApi').add(
  HttpApiGroup.make('ownConsentWithdrawAction').add(
    HttpApiEndpoint.post('execute', '/privacy/actions/own-consent-withdraw', {
      error: [
        makeProblemDetailsSchema('OwnConsentWithdrawActionInvalidProblem', 400),
        makeProblemDetailsSchema('OwnConsentWithdrawActionAuthenticationProblem', 401),
        makeProblemDetailsSchema('OwnConsentWithdrawActionForbiddenProblem', 403, {
          code: Schema.Literals([
            'action_approval_required',
            'action_permission_denied',
            'module_state_denied',
            'operation_context_denied',
            'operation_context_invalid',
            'privacy_own_consent_denied',
          ]),
          reasons: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionNotFoundProblem', 404, {
          code: Schema.Literal('action_invocation_not_found'),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionConflictProblem', 409, {
          code: Schema.Literals(['action_request_hash_conflict', 'action_invocation_state_invalid']),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionIneligibleProblem', 422, {
          code: Schema.Literals(['action_policy_denied', 'privacy_action_rejected']),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionPreconditionProblem', 428),
        makeRetryableProblemDetailsSchema('OwnConsentWithdrawActionUnavailableProblem', 503, {
          code: Schema.Literals([
            'action_invocation_persistence_failed',
            'action_permission_check_failed',
            'action_policy_evaluation_failed',
            'action_transaction_failed',
            'module_state_check_unavailable',
            'operation_context_unavailable',
            'privacy_own_consent_unavailable',
          ]),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionAlreadyCommittedProblem', 409, {
          code: Schema.Literal('action_already_committed'),
          invocationId: Schema.String,
          resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
          retryCommand: Schema.Literal(false),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionCommitIndeterminateProblem', 503, {
          invocationId: Schema.String,
          resolution: Schema.Literal('RESOLVE_COMMIT'),
          retryCommand: Schema.Literal(false),
        }),
        makeProblemDetailsSchema('OwnConsentWithdrawActionInternalProblem', 500),
      ],
      payload: Schema.toEncoded(OwnConsentWithdrawPayloadSchema),
      success: [ActionProposalAcceptedSchema, OwnConsentWithdrawResultSchema],
    }),
  ),
);

/**
 * The governed Read `privacy.core.api.own-change-commit`: what happened to a withdrawal the customer sent and got no
 * answer for (#1423). The caller states it again with its Idempotency-Key: only the same Tenant, company, customer
 * Principal and content is found, anything else is not found. Nothing is dispatched.
 */
export const OwnChangeLookupSchema = Schema.Struct({
  action: Schema.Literal('own-consent-withdraw'),
  payload: Schema.toEncoded(OwnConsentWithdrawPayloadSchema),
});
export type OwnChangeLookup = typeof OwnChangeLookupSchema.Type;

/** The bound owners apply to the header the change was sent under. */
const idempotencyKeyText = Schema.String.check(Schema.isPattern(/^\P{Cc}{1,200}$/u));
const IdempotencyKeySchema = idempotencyKeyText.pipe(
  Schema.brand('IdempotencyKey'),
  Schema.decodeTo(idempotencyKeyText),
);

export const OwnChangeCommitRequestViewSchema = Schema.Struct({
  change: OwnChangeLookupSchema,
  idempotencyKey: IdempotencyKeySchema,
});

const invocationId = Schema.String.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String));

/** `OPEN`: no commit is recorded yet and the same request may be sent again under the same key. `REJECTED`: refused, nothing changed. */
export const OwnChangeCommitViewSchema = Schema.Struct({
  invocationId: Schema.optionalKey(invocationId),
  state: Schema.Literals(['COMMITTED', 'OPEN', 'REJECTED']),
});

export const OwnChangeCommitViewApi = HttpApi.make('OwnChangeCommitApi').add(
  HttpApiGroup.make('ownChangeCommit').add(
    HttpApiEndpoint.post('execute', '/reads/own-change-commit', {
      error: [
        makeProblemDetailsSchema('OwnChangeCommitInvalidProblem', 400),
        makeProblemDetailsSchema('OwnChangeCommitAuthenticationProblem', 401),
        makeProblemDetailsSchema('OwnChangeCommitForbiddenProblem', 403),
        makeProblemDetailsSchema('OwnChangeCommitNotFoundProblem', 404),
        makeProblemDetailsSchema('OwnChangeCommitPolicyConflictProblem', 409),
        makeProblemDetailsSchema('OwnChangeCommitPolicyProblem', 422),
        makeRetryableProblemDetailsSchema('OwnChangeCommitUnavailableProblem', 503),
        makeProblemDetailsSchema('OwnChangeCommitInternalProblem', 500),
      ],
      payload: OwnChangeCommitRequestViewSchema,
      success: OwnChangeCommitViewSchema,
    }),
  ),
);
