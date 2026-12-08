/**
 * The consumer view of the Counterparty access invitation lifecycle (#326, #1405) a channel forwards: inviting a person
 * to one e-mail Contact Point revision, sending a pending invitation again and revoking one. The proof, the delivery
 * reference, the inviter, the claimant and the reason stay with the owner: an answer states only what the storefront may
 * show. The owner asserts that its own schemas conform to these.
 */
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CounterpartyPermissionScopeViewSchema } from './counterparty-access.ts';
import {
  CounterpartyPermissionCodeViewSchema,
  CounterpartyViewRefSchema,
  resourceId,
  tenantId,
} from './counterparty-refs.ts';
import { ownerActionProblems, ownerRetryAfter } from './owner-problems.ts';

export const CounterpartyAccessInvitationViewRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId,
  resourceType: Schema.Literal('commerce.customer-context.counterparty-access-invitation'),
  tenantId,
});

const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const invitationState = Schema.Literals(['PENDING', 'CLAIMING', 'CLAIMED', 'REVOKED', 'EXPIRED']);
/** One UTC instant as the owner states and accepts it: a string on the wire. */
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

/** An invitation as a channel may show it: never the proof, the delivery reference, the inviter or the reason. */
export const CounterpartyAccessInvitationViewSchema = Schema.Struct({
  createdAt: instant,
  expiresAt: instant,
  intendedPermissions: Schema.Array(CounterpartyPermissionCodeViewSchema),
  invitationRef: Schema.Struct({ resourceId }),
  revision,
  scope: CounterpartyPermissionScopeViewSchema,
  state: invitationState,
});
export type CounterpartyAccessInvitationView = typeof CounterpartyAccessInvitationViewSchema.Type;

/** The one delivery the owner sends to: `VERIFIED_CONTACT_POINT` naming `<contact point id>:<revision>`. */
export const CreateCounterpartyAccessInvitationViewRequestSchema = Schema.Struct({
  counterpartyRef: CounterpartyViewRefSchema,
  deliveryMethod: Schema.Literal('VERIFIED_CONTACT_POINT'),
  deliveryReference: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  expiresAt: instant,
  intendedPermissions: Schema.Array(CounterpartyPermissionCodeViewSchema),
  reason,
  scope: CounterpartyPermissionScopeViewSchema,
});
export type CreateCounterpartyAccessInvitationViewRequest =
  typeof CreateCounterpartyAccessInvitationViewRequestSchema.Type;

export const CreateCounterpartyAccessInvitationViewSchema = Schema.Struct({
  invitation: CounterpartyAccessInvitationViewSchema,
  outcome: Schema.Literals(['CREATED', 'ALREADY_PENDING']),
});
export type CreateCounterpartyAccessInvitationView = typeof CreateCounterpartyAccessInvitationViewSchema.Type;

export const ResendCounterpartyAccessInvitationViewRequestSchema = Schema.Struct({
  counterpartyRef: CounterpartyViewRefSchema,
  expectedRevision: revision,
  invitationRef: CounterpartyAccessInvitationViewRefSchema,
  reason,
  scope: CounterpartyPermissionScopeViewSchema,
});
export type ResendCounterpartyAccessInvitationViewRequest =
  typeof ResendCounterpartyAccessInvitationViewRequestSchema.Type;

export const ResendCounterpartyAccessInvitationViewSchema = Schema.Struct({
  invitation: CounterpartyAccessInvitationViewSchema,
  outcome: Schema.Literals(['RESENT', 'ALREADY_SENT']),
});
export type ResendCounterpartyAccessInvitationView = typeof ResendCounterpartyAccessInvitationViewSchema.Type;

export const RevokeCounterpartyAccessInvitationViewRequestSchema = Schema.Struct({
  counterpartyRef: CounterpartyViewRefSchema,
  expectedRevision: revision,
  invitationRef: CounterpartyAccessInvitationViewRefSchema,
  reason,
  scope: CounterpartyPermissionScopeViewSchema,
});
export type RevokeCounterpartyAccessInvitationViewRequest =
  typeof RevokeCounterpartyAccessInvitationViewRequestSchema.Type;

export const RevokeCounterpartyAccessInvitationViewSchema = Schema.Struct({
  invitation: Schema.Struct({ revision, state: invitationState }),
  outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED']),
});
export type RevokeCounterpartyAccessInvitationView = typeof RevokeCounterpartyAccessInvitationViewSchema.Type;

/** Each invitation Action declares a rate-limit problem beyond the problems of every generated Action endpoint. */
const invitationActionProblems = <const Prefix extends string>(prefix: Prefix) => [
  ...ownerActionProblems(prefix),
  makeProblemDetailsSchema(`${prefix}ActionRateLimitedProblem`, 429, { code: Schema.String, ...ownerRetryAfter }),
];

export const CounterpartyAccessInvitationActionViewApi = HttpApi.make('CounterpartyAccessInvitationActionViewApi')
  .add(
    HttpApiGroup.make('createCounterpartyAccessInvitationAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/create-counterparty-access-invitation', {
        error: invitationActionProblems('CreateCounterpartyAccessInvitation'),
        payload: CreateCounterpartyAccessInvitationViewRequestSchema,
        success: CreateCounterpartyAccessInvitationViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('resendCounterpartyAccessInvitationAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/resend-counterparty-access-invitation', {
        error: invitationActionProblems('ResendCounterpartyAccessInvitation'),
        payload: ResendCounterpartyAccessInvitationViewRequestSchema,
        success: ResendCounterpartyAccessInvitationViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('revokeCounterpartyAccessInvitationAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/revoke-counterparty-access-invitation', {
        error: invitationActionProblems('RevokeCounterpartyAccessInvitation'),
        payload: RevokeCounterpartyAccessInvitationViewRequestSchema,
        success: RevokeCounterpartyAccessInvitationViewSchema,
      }),
    ),
  );
