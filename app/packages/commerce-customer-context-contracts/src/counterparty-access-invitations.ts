/**
 * The consumer view of the Counterparty access invitation lifecycle (#326) a channel forwards: revoking a pending
 * invitation. The proof, its delivery reference, the inviter and the reason stay with the owner. The owner asserts that
 * its own schemas conform to these.
 */
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CounterpartyPermissionScopeViewSchema } from './counterparty-access.ts';
import { CounterpartyViewRefSchema, resourceId, tenantId } from './counterparty-refs.ts';
import { ownerActionProblems, ownerRetryAfter } from './owner-problems.ts';

export const CounterpartyAccessInvitationViewRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId,
  resourceType: Schema.Literal('commerce.customer-context.counterparty-access-invitation'),
  tenantId,
});

export const RevokeCounterpartyAccessInvitationViewRequestSchema = Schema.Struct({
  counterpartyRef: CounterpartyViewRefSchema,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  invitationRef: CounterpartyAccessInvitationViewRefSchema,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  scope: CounterpartyPermissionScopeViewSchema,
});
export type RevokeCounterpartyAccessInvitationViewRequest =
  typeof RevokeCounterpartyAccessInvitationViewRequestSchema.Type;

export const RevokeCounterpartyAccessInvitationViewSchema = Schema.Struct({
  invitation: Schema.Struct({
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    state: Schema.Literals(['PENDING', 'CLAIMING', 'CLAIMED', 'REVOKED', 'EXPIRED']),
  }),
  outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED']),
});
export type RevokeCounterpartyAccessInvitationView = typeof RevokeCounterpartyAccessInvitationViewSchema.Type;

export const CounterpartyAccessInvitationActionViewApi = HttpApi.make('CounterpartyAccessInvitationActionViewApi').add(
  HttpApiGroup.make('revokeCounterpartyAccessInvitationAction').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/revoke-counterparty-access-invitation', {
      error: [
        ...ownerActionProblems('RevokeCounterpartyAccessInvitation'),
        makeProblemDetailsSchema('RevokeCounterpartyAccessInvitationActionRateLimitedProblem', 429, {
          code: Schema.String,
          ...ownerRetryAfter,
        }),
      ],
      payload: RevokeCounterpartyAccessInvitationViewRequestSchema,
      success: RevokeCounterpartyAccessInvitationViewSchema,
    }),
  ),
);
