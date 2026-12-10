/**
 * The consumer view of accepting a Counterparty access invitation as an already signed-in customer (product owner,
 * 8 December 2026). The channel forwards what the claim link carried, under the customer's own assertion: the
 * invitation, the proof reference and the secret. The answer never names the secret. The owner asserts that its own
 * schemas conform to these.
 */
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CounterpartyPermissionScopeViewSchema } from './counterparty-access.ts';
import { resourceId } from './counterparty-refs.ts';
import { ownerActionProblems, ownerRetryAfter } from './owner-problems.ts';

const invitationId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('InvitationId')));

export const AcceptCounterpartyAccessInvitationViewRequestSchema = Schema.Struct({
  claimProofReference: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  invitationId,
  /** `Redacted` in the channel; the wire carries the secret only in this one owner request body. */
  invitationSecret: Schema.RedactedFromValue(
    Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(16), Schema.isMaxLength(200)),
  ),
});
export type AcceptCounterpartyAccessInvitationViewRequest =
  typeof AcceptCounterpartyAccessInvitationViewRequestSchema.Type;

export const AcceptCounterpartyAccessInvitationViewSchema = Schema.Struct({
  counterpartyId: resourceId,
  invitationId,
  /** `REPLAYED`: the same request again under its Idempotency-Key; `ALREADY_ACCEPTED`: accepted earlier under another. */
  outcome: Schema.Literals(['ACCEPTED', 'ALREADY_ACCEPTED', 'REPLAYED']),
  permissions: Schema.Array(Schema.String),
  scope: CounterpartyPermissionScopeViewSchema,
});
export type AcceptCounterpartyAccessInvitationView = typeof AcceptCounterpartyAccessInvitationViewSchema.Type;

export const CounterpartyAccessInvitationAcceptanceViewApi = HttpApi.make(
  'CounterpartyAccessInvitationAcceptanceViewApi',
).add(
  HttpApiGroup.make('acceptCounterpartyAccessInvitation').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/counterparty-access-invitation-acceptance', {
      error: [
        ...ownerActionProblems('AcceptCounterpartyAccessInvitation'),
        makeProblemDetailsSchema('AcceptCounterpartyAccessInvitationActionRateLimitedProblem', 429, {
          code: Schema.String,
          ...ownerRetryAfter,
        }),
      ],
      payload: AcceptCounterpartyAccessInvitationViewRequestSchema,
      success: AcceptCounterpartyAccessInvitationViewSchema,
    }),
  ),
);
