import type { ActionCoreError } from '@app/core-runtime';
import { Effect, HttpApiMiddleware } from '@modern-js/bff-effect/effect-edge';
import { Match, Schema } from 'effect';
import {
  AcceptCounterpartyAccessInvitationActionAlreadyCommittedProblemSchema,
  AcceptCounterpartyAccessInvitationActionAuthenticationProblemSchema,
  AcceptCounterpartyAccessInvitationActionCommitIndeterminateProblemSchema,
  AcceptCounterpartyAccessInvitationActionConflictProblemSchema,
  AcceptCounterpartyAccessInvitationActionForbiddenProblemSchema,
  AcceptCounterpartyAccessInvitationActionIneligibleProblemSchema,
  AcceptCounterpartyAccessInvitationActionInternalProblemSchema,
  AcceptCounterpartyAccessInvitationActionInvalidProblemSchema,
  AcceptCounterpartyAccessInvitationActionNotFoundProblemSchema,
  AcceptCounterpartyAccessInvitationActionPreconditionProblemSchema,
  AcceptCounterpartyAccessInvitationActionRateLimitedProblemSchema,
  AcceptCounterpartyAccessInvitationSchemaErrorMiddleware,
  AcceptCounterpartyAccessInvitationActionUnavailableProblemSchema,
} from '../shared/invitation-acceptance/acceptance-api.ts';
import type { AcceptCounterpartyAccessInvitationActionProblem } from '../shared/invitation-acceptance/acceptance-api.ts';
import { claimCounterpartyAccessInvitationAction } from '../src/actions/claim-counterparty-access-invitation.action.ts';
import {
  actionProblemStatus as problemStatus,
  counterpartyAccessContractViolationProblemByCode,
  buildAuthenticationProblem,
  buildConflictProblem,
  buildForbiddenProblem,
  buildIneligibleProblem,
  buildInternalProblem,
  buildInvalidProblem,
  buildNotFoundProblem,
  buildPreconditionProblem,
  buildRateLimitedProblem,
  buildUnavailableProblem,
} from './action-problem-support.ts';
import type { CounterpartyAccessDomainProblemIdentity } from './action-problem-support.ts';
import type { InvitationAcceptanceRefused } from '../src/invitation-acceptance/accept-invitation.ts';

/*
 * The answers of accepting an invitation as a signed-in customer: the claim Action's own vocabulary under this endpoint's
 * tags, and the owner's refusals around it. Nothing here carries the secret or the address it was compared with.
 */

type DomainError = typeof claimCounterpartyAccessInvitationAction.descriptor.domainErrorSchema.Type;
type ProblemOf<Tag extends AcceptCounterpartyAccessInvitationActionProblem['_tag']> = Extract<
  AcceptCounterpartyAccessInvitationActionProblem,
  { readonly _tag: Tag }
>;
export const acceptCounterpartyAccessInvitationProblem = {
  authentication: buildAuthenticationProblem<
    ProblemOf<'AcceptCounterpartyAccessInvitationActionAuthenticationProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionAuthenticationProblemSchema.make(input)),
  conflict: buildConflictProblem<
    ProblemOf<'AcceptCounterpartyAccessInvitationActionConflictProblem'>['code'],
    ProblemOf<'AcceptCounterpartyAccessInvitationActionConflictProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionConflictProblemSchema.make(input)),
  forbidden: buildForbiddenProblem<
    ProblemOf<'AcceptCounterpartyAccessInvitationActionForbiddenProblem'>['code'],
    ProblemOf<'AcceptCounterpartyAccessInvitationActionForbiddenProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionForbiddenProblemSchema.make(input)),
  ineligible: buildIneligibleProblem<
    ProblemOf<'AcceptCounterpartyAccessInvitationActionIneligibleProblem'>['code'],
    ProblemOf<'AcceptCounterpartyAccessInvitationActionIneligibleProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionIneligibleProblemSchema.make(input)),
  internal: buildInternalProblem<ProblemOf<'AcceptCounterpartyAccessInvitationActionInternalProblem'>>((input) =>
    AcceptCounterpartyAccessInvitationActionInternalProblemSchema.make(input),
  ),
  invalid: buildInvalidProblem<ProblemOf<'AcceptCounterpartyAccessInvitationActionInvalidProblem'>>(
    (input) => AcceptCounterpartyAccessInvitationActionInvalidProblemSchema.make(input),
    'accept-counterparty-access-invitation',
  ),
  notFound: buildNotFoundProblem<
    ProblemOf<'AcceptCounterpartyAccessInvitationActionNotFoundProblem'>['code'],
    ProblemOf<'AcceptCounterpartyAccessInvitationActionNotFoundProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionNotFoundProblemSchema.make(input)),
  precondition: buildPreconditionProblem<ProblemOf<'AcceptCounterpartyAccessInvitationActionPreconditionProblem'>>(
    (input) => AcceptCounterpartyAccessInvitationActionPreconditionProblemSchema.make(input),
  ),
  rateLimited: buildRateLimitedProblem<
    Extract<ProblemOf<'AcceptCounterpartyAccessInvitationActionRateLimitedProblem'>, { readonly code: string }>['code'],
    ProblemOf<'AcceptCounterpartyAccessInvitationActionRateLimitedProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionRateLimitedProblemSchema.make(input)),
  unavailable: buildUnavailableProblem<
    ProblemOf<'AcceptCounterpartyAccessInvitationActionUnavailableProblem'>['code'],
    ProblemOf<'AcceptCounterpartyAccessInvitationActionUnavailableProblem'>
  >((input) => AcceptCounterpartyAccessInvitationActionUnavailableProblemSchema.make(input)),
} as const;

const mapDomainIdentity = (
  identity: CounterpartyAccessDomainProblemIdentity,
): AcceptCounterpartyAccessInvitationActionProblem =>
  Match.value(identity).pipe(
    Match.when({ kind: 'conflict' as const }, (matched) =>
      acceptCounterpartyAccessInvitationProblem.conflict(matched.code),
    ),
    Match.when({ kind: 'forbidden' as const }, (matched) =>
      acceptCounterpartyAccessInvitationProblem.forbidden(matched.code),
    ),
    Match.when({ kind: 'ineligible' as const }, (matched) =>
      acceptCounterpartyAccessInvitationProblem.ineligible(matched.code),
    ),
    Match.when({ kind: 'rateLimited' as const }, (matched) =>
      acceptCounterpartyAccessInvitationProblem.rateLimited(matched.code),
    ),
    Match.when({ kind: 'unavailable' as const }, (matched) =>
      acceptCounterpartyAccessInvitationProblem.unavailable(matched.code),
    ),
    Match.exhaustive,
  );

const mapDomainProblem = (error: DomainError): AcceptCounterpartyAccessInvitationActionProblem =>
  Match.value(error).pipe(
    Match.tags({
      CounterpartyAccessContractViolation: (failure) =>
        mapDomainIdentity(counterpartyAccessContractViolationProblemByCode[failure.code]),
      CounterpartyAccessUnavailable: () =>
        acceptCounterpartyAccessInvitationProblem.unavailable('counterparty_access_unavailable'),
    }),
    Match.exhaustive,
  );

const mapCoreProblem = (error: ActionCoreError): AcceptCounterpartyAccessInvitationActionProblem =>
  Match.value(error).pipe(
    Match.tags({
      ActionAlreadyCommitted: (failure) =>
        AcceptCounterpartyAccessInvitationActionAlreadyCommittedProblemSchema.make({
          code: failure.code,
          detail: 'This Action is already committed. Refresh governed reads.',
          invocationId: failure.invocationId,
          resolution: 'REFRESH_GOVERNED_READS',
          retryCommand: false,
          status: problemStatus.conflict,
          title: 'Action already committed',
          type: 'https://ontos.dev/problems/action-already-committed',
        }),
      ActionCollectorError: acceptCounterpartyAccessInvitationProblem.internal,
      ActionCommitIndeterminate: (failure) =>
        AcceptCounterpartyAccessInvitationActionCommitIndeterminateProblemSchema.make({
          detail: 'The Action commit is uncertain. Resolve this invocation before another attempt.',
          invocationId: failure.invocationId,
          resolution: 'RESOLVE_COMMIT',
          retryCommand: false,
          status: problemStatus.unavailable,
          title: 'Action commit uncertain',
          type: 'https://ontos.dev/problems/action-commit-indeterminate',
        }),
      ActionHandlerExecutionError: acceptCounterpartyAccessInvitationProblem.internal,
      ActionIdempotencyKeyRequired: acceptCounterpartyAccessInvitationProblem.precondition,
      ActionInvocationNotFound: (failure) => acceptCounterpartyAccessInvitationProblem.notFound(failure.code),
      ActionInvocationPersistenceError: (failure) =>
        acceptCounterpartyAccessInvitationProblem.unavailable(failure.code),
      ActionInvocationStateError: (failure) => acceptCounterpartyAccessInvitationProblem.conflict(failure.code),
      ActionPayloadValidationError: acceptCounterpartyAccessInvitationProblem.invalid,
      ActionPermissionCheckError: (failure) => acceptCounterpartyAccessInvitationProblem.unavailable(failure.code),
      ActionPermissionDenied: (failure) =>
        acceptCounterpartyAccessInvitationProblem.forbidden(failure.code, failure.reasons ?? []),
      ActionPolicyDenied: (failure) => acceptCounterpartyAccessInvitationProblem.ineligible(failure.code),
      ActionPolicyEvaluationError: (failure) => acceptCounterpartyAccessInvitationProblem.unavailable(failure.code),
      ActionRequestHashConflict: (failure) => acceptCounterpartyAccessInvitationProblem.conflict(failure.code),
      ActionResultValidationError: acceptCounterpartyAccessInvitationProblem.internal,
      ActionTransactionError: (failure) => acceptCounterpartyAccessInvitationProblem.unavailable(failure.code),
      ActionTrustedContextValidationError: acceptCounterpartyAccessInvitationProblem.authentication,
      ModuleStateCheckUnavailableError: (failure) =>
        acceptCounterpartyAccessInvitationProblem.unavailable(failure.code),
      ModuleStateDeniedError: (failure) => acceptCounterpartyAccessInvitationProblem.forbidden(failure.code),
      OperationAuthenticationRequired: acceptCounterpartyAccessInvitationProblem.authentication,
      OperationContextDenied: (failure) => acceptCounterpartyAccessInvitationProblem.forbidden(failure.code),
      OperationContextInvalid: (failure) => acceptCounterpartyAccessInvitationProblem.forbidden(failure.code),
      OperationContextUnavailable: (failure) => acceptCounterpartyAccessInvitationProblem.unavailable(failure.code),
    }),
    Match.exhaustive,
  );

const isDomainError = Schema.is(claimCounterpartyAccessInvitationAction.descriptor.domainErrorSchema);
export const mapAcceptCounterpartyAccessInvitationProblem = (
  error: ActionCoreError | DomainError,
): AcceptCounterpartyAccessInvitationActionProblem =>
  isDomainError(error) ? mapDomainProblem(error) : mapCoreProblem(error);

export const acceptCounterpartyAccessInvitationSchemaErrorLive = HttpApiMiddleware.layerSchemaErrorTransform(
  AcceptCounterpartyAccessInvitationSchemaErrorMiddleware,
  () => Effect.fail(acceptCounterpartyAccessInvitationProblem.invalid()),
);

/** The owner's own refusals: one not-found for every invitation the secret does not open. */
const refusalProblems = {
  EMAIL_UNVERIFIED: () => acceptCounterpartyAccessInvitationProblem.forbidden('invitation_email_unverified'),
  EXPIRED: () => acceptCounterpartyAccessInvitationProblem.ineligible('invitation_expired'),
  KEY_REUSED: () => acceptCounterpartyAccessInvitationProblem.conflict('action_request_hash_conflict'),
  NOT_FOUND: () => acceptCounterpartyAccessInvitationProblem.notFound('invitation_not_found'),
  RATE_LIMITED: () => acceptCounterpartyAccessInvitationProblem.rateLimited('invitation_rate_limited'),
  RECIPIENT_MISMATCH: () => acceptCounterpartyAccessInvitationProblem.forbidden('invitation_recipient_mismatch'),
} as const satisfies Record<
  InvitationAcceptanceRefused['reason'],
  () => AcceptCounterpartyAccessInvitationActionProblem
>;

export const acceptanceRefusalProblem = (refusal: InvitationAcceptanceRefused) => refusalProblems[refusal.reason]();
