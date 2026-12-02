/**
 * CONTRACT DRAFT for D22 (#326 owner lifecycle, #1405 delivery); not published. No route, route key, route limit, owner
 * call or example exists for it, and the route inventory does not list it. It states what the storefront client may say
 * and be told once the edge publishes Counterparty invitations (#1423, rows ACT-06 and SEC-02).
 *
 * Rules the owners must keep:
 * - The invitation secret travels only in the `claimProof` of a claim and in the owner's own delivery channel; it is
 *   never answered, logged or returned by a read.
 * - A `CREATED` answer says the invitation exists. Only `delivery.state` of `CONFIRMED` says the transport accepted it;
 *   without a confirmed transport the answer carries `INVITATION_DELIVERY_UNCONFIRMED` (notice catalogue).
 * - The inviter's authority and scope come from the token and the path, never from the body.
 * - Every operation is a change: Idempotency-Key, one forward, and the #1423 lookup apply.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontCounterpartyAccessScopeSchema,
  StorefrontCounterpartyPermissionSchema,
} from './counterparty-access-grant.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);
const reason = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const expectedRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** How the owner finds the invitee: a contact point it already verified, or its approved recipient discovery. */
export const StorefrontInvitationDeliveryMethodSchema = Schema.Literals([
  'VERIFIED_CONTACT_POINT',
  'APPROVED_RECIPIENT_DISCOVERY',
]);

/** The transport's answer, supplied by D22 delivery; absent while no transport has answered. */
export const StorefrontInvitationDeliveryStateSchema = Schema.Literals(['UNCONFIRMED', 'CONFIRMED', 'FAILED']);

export const StorefrontInvitationStateSchema = Schema.Literals([
  'PENDING',
  'CLAIMING',
  'CLAIMED',
  'REVOKED',
  'EXPIRED',
]);

/** One invitation as published: allowlisted fields only, never the proof, the inviter's reason or the recipient. */
export const StorefrontCounterpartyInvitationSchema = Schema.Struct({
  delivery: Schema.optionalKey(
    Schema.Struct({ method: StorefrontInvitationDeliveryMethodSchema, state: StorefrontInvitationDeliveryStateSchema }),
  ),
  expiresAt: instant,
  invitationId: StorefrontSelectorSchema,
  permissions: Schema.Array(StorefrontCounterpartyPermissionSchema).check(Schema.isMinLength(1)),
  revision: expectedRevision,
  scope: StorefrontCounterpartyAccessScopeSchema,
  state: StorefrontInvitationStateSchema,
});
export type StorefrontCounterpartyInvitation = typeof StorefrontCounterpartyInvitationSchema.Type;

const counterpartyParams = Schema.Struct({ counterpartyId: StorefrontSelectorSchema });
const invitationParams = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  invitationId: StorefrontSelectorSchema,
});

export const StorefrontCounterpartyInvitationCreateRequestSchema = Schema.Struct({
  deliveryMethod: StorefrontInvitationDeliveryMethodSchema,
  /** The contact point the owner verified, or the discovery reference it approved; never echoed. */
  deliveryReference: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  expiresAt: instant,
  permissions: Schema.Array(StorefrontCounterpartyPermissionSchema).check(Schema.isMinLength(1)),
  reason,
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export const StorefrontCounterpartyInvitationCreateResponseSchema = Schema.Struct({
  invitation: StorefrontCounterpartyInvitationSchema,
  outcome: Schema.Literals(['CREATED', 'ALREADY_PENDING']),
});

export const StorefrontCounterpartyInvitationResendRequestSchema = Schema.Struct({
  expectedRevision,
  reason: Schema.optionalKey(reason),
});
export const StorefrontCounterpartyInvitationResendResponseSchema = Schema.Struct({
  invitation: StorefrontCounterpartyInvitationSchema,
  outcome: Schema.Literals(['RESENT', 'ALREADY_SENT']),
});

export const StorefrontCounterpartyInvitationRevokeRequestSchema = Schema.Struct({ expectedRevision, reason });
export const StorefrontCounterpartyInvitationRevokeResponseSchema = Schema.Struct({
  invitation: StorefrontCounterpartyInvitationSchema,
  outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED']),
});

/** The invitee claims with the proof it was sent; the claimant is the signed-in customer, never a body field. */
export const StorefrontCounterpartyInvitationClaimRequestSchema = Schema.Struct({
  claimProof: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  expectedRevision,
});
export const StorefrontCounterpartyInvitationClaimResponseSchema = Schema.Struct({
  invitation: StorefrontCounterpartyInvitationSchema,
  outcome: Schema.Literals(['CLAIMED', 'ALREADY_CLAIMED']),
});

export const CounterpartyInvitationChannelApi = HttpApi.make('CounterpartyInvitationChannelApi').add(
  HttpApiGroup.make('counterparty-invitation')
    .add(
      HttpApiEndpoint.post('create', '/storefront/v1/counterparties/:counterpartyId/invitations', {
        error: storefrontProblemSchemas,
        params: counterpartyParams,
        payload: StorefrontCounterpartyInvitationCreateRequestSchema,
        success: StorefrontCounterpartyInvitationCreateResponseSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('resend', '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId/resend', {
        error: storefrontProblemSchemas,
        params: invitationParams,
        payload: StorefrontCounterpartyInvitationResendRequestSchema,
        success: StorefrontCounterpartyInvitationResendResponseSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post(
        'revoke',
        '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId/removal',
        {
          error: storefrontProblemSchemas,
          params: invitationParams,
          payload: StorefrontCounterpartyInvitationRevokeRequestSchema,
          success: StorefrontCounterpartyInvitationRevokeResponseSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post('claim', '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId/claim', {
        error: storefrontProblemSchemas,
        params: invitationParams,
        payload: StorefrontCounterpartyInvitationClaimRequestSchema,
        success: StorefrontCounterpartyInvitationClaimResponseSchema,
      }),
    )
    .middleware(StorefrontChannelBoundary),
);
