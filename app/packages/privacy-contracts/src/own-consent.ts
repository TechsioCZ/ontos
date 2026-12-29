/**
 * The consumer view of Privacy's own-Consent operations for the storefront channel: the Read
 * `privacy.core.api.own-consents` and the `OWN_RETAIL_PROFILE` form of the Action `privacy.core.consent-self-service`.
 * The credential is the customer's own assertion for audience `privacy`. Privacy's own tests prove this view matches
 * what it serves.
 */
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  OwnConsentChangeResultSchema,
  OwnConsentChangeSchema,
  OwnConsentsRequestSchema,
  OwnConsentsResponseSchema,
} from './domain/own-consent.ts';

/** The own-Consent refusals both operations answer, by HTTP status. */
export const OWN_CONSENT_DENIED = 'privacy_own_consent_denied';
export const OWN_CONSENT_NOT_FOUND = 'privacy_own_consent_not_found';
export const OWN_CONSENT_STALE = 'privacy_own_consent_stale';
export const OWN_CONSENT_NOTICE_INVALID = 'privacy_own_consent_notice_invalid';
export const OWN_CONSENT_UNAVAILABLE = 'privacy_own_consent_unavailable';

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
 * The customer's own give or withdrawal. Privacy's refusals:
 * - `privacy_own_consent_denied` (403): the session, the binding or its Consent permission refuses.
 * - `privacy_own_consent_not_found` (404): the scope is unknown, not the customer's or not one they may give.
 * - `privacy_own_consent_stale` (409): the scope's revision is not the one the customer saw.
 * - `privacy_own_consent_notice_invalid` (422): a give names no Notice, or one that is not the current one shown.
 * - `privacy_own_consent_unavailable` (503): nothing was committed.
 */
export const OwnConsentChangeViewApi = HttpApi.make('ConsentSelfServiceActionApi').add(
  HttpApiGroup.make('consentSelfServiceAction').add(
    HttpApiEndpoint.post('execute', '/privacy/actions/consent-self-service', {
      error: [
        makeProblemDetailsSchema('ConsentSelfServiceActionInvalidProblem', 400),
        makeProblemDetailsSchema('ConsentSelfServiceActionAuthenticationProblem', 401),
        makeProblemDetailsSchema('ConsentSelfServiceActionForbiddenProblem', 403, {
          code: Schema.Literals([
            'action_approval_required',
            'action_permission_denied',
            'module_state_denied',
            'operation_context_denied',
            'operation_context_invalid',
            OWN_CONSENT_DENIED,
          ]),
          reasons: Schema.String.pipe(Schema.Array, Schema.optionalKey),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionNotFoundProblem', 404, {
          code: Schema.Literals(['action_invocation_not_found', OWN_CONSENT_NOT_FOUND]),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionConflictProblem', 409, {
          code: Schema.Literals(['action_request_hash_conflict', 'action_invocation_state_invalid', OWN_CONSENT_STALE]),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionIneligibleProblem', 422, {
          code: Schema.Literals([
            'action_policy_denied',
            'privacy_action_rejected',
            'privacy_action_scope_required',
            OWN_CONSENT_NOTICE_INVALID,
          ]),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionPreconditionProblem', 428),
        makeRetryableProblemDetailsSchema('ConsentSelfServiceActionUnavailableProblem', 503, {
          code: Schema.Literals([
            'action_invocation_persistence_failed',
            'action_permission_check_failed',
            'action_policy_evaluation_failed',
            'action_transaction_failed',
            'module_state_check_unavailable',
            'operation_context_unavailable',
            'privacy_operation_conflict',
            'privacy_operation_not_found',
            'privacy_operation_persistence_unavailable',
            'privacy_operation_scope_mismatch',
            OWN_CONSENT_UNAVAILABLE,
          ]),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionAlreadyCommittedProblem', 409, {
          code: Schema.Literal('action_already_committed'),
          invocationId: Schema.String,
          resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
          retryCommand: Schema.Literal(false),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionCommitIndeterminateProblem', 503, {
          invocationId: Schema.String,
          resolution: Schema.Literal('RESOLVE_COMMIT'),
          retryCommand: Schema.Literal(false),
        }),
        makeProblemDetailsSchema('ConsentSelfServiceActionInternalProblem', 500),
      ],
      payload: OwnConsentChangeSchema,
      success: [ActionProposalAcceptedSchema, OwnConsentChangeResultSchema],
    }),
  ),
);
