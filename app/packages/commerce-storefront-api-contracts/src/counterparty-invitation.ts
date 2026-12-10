/**
 * Counterparty access invitations (D21 #326 lifecycle, D22 #1405 delivery) as the storefront changes them: inviting a
 * person, sending a pending invitation again (a new delivery) and revoking one.
 *
 * Acceptance by a signed-in customer is published in `invitation-acceptance.ts`.
 *
 * Rules the edge keeps:
 * - The invitation secret is never answered, logged or returned; neither are the delivery reference, the inviter or
 *   the reason the owner keeps.
 * - The inviter's authority and the Counterparty come from the token and the path, never from the body.
 * - The invitee is named by one e-mail Contact Point revision. Customer Context asks Party Registry, as the inviting
 *   customer, whether it belongs to the Counterparty's company (ADR-0035, amendment of 8 December 2026); a contact that
 *   does not is refused as invalid input, revealing nothing about it.
 * - Delivery state comes only from the owner's record of the invitation's newest message (a resend replaces it), as a
 *   `delivery` of `state` and `observedAt`: never the recipient, the secret, the provider or the codes behind it. A
 *   created invitation is not a delivered one: `PROVIDER_ACCEPTED` is the provider taking the message over and nothing
 *   more, and no state states a final delivery, because the owner records no provider delivery evidence. The
 *   `INVITATION_DELIVERY_UNCONFIRMED` notice stays on every answer; `GET` of the invitation observes the record later.
 * - `delivery` is always the CURRENT state of the owner's record, read once the Action answered, also on a repeat: a
 *   repeated create or resend returns the owner's saved invitation and revision, but the delivery of now. The Read is
 *   bounded by the route's own time budget and never fails a change that committed: a record that cannot be read in
 *   time, or at all, is `UNKNOWN`, and the change keeps its `201`/`200`. The Read needs `counterparty.access.read`, which
 *   `counterparty.access.manage` does not imply: a delegate who holds `manage` without `read` can invite and resend, and
 *   is answered `UNKNOWN` every time. That is intended: no permission is widened by holding another.
 * - Every change needs an Idempotency-Key, and the owner Action answers a repeat itself (no change record covers
 *   invitations). A resend and a revoke change a versioned invitation: `If-Match` with the revision the storefront holds.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import type { StorefrontEndpointFacts } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { counterparty, COUNTERPARTY_PERMISSION_CATALOG, composed, CUSTOMER_CONTEXT } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import {
  StorefrontCounterpartyAccessScopeSchema,
  StorefrontCounterpartyPermissionSchema,
  StorefrontGrantableCounterpartyPermissionSchema,
} from './counterparty-access-grant.ts';
import { StorefrontNoticesSchema } from './notices.ts';
import { StorefrontPaymentTermInstantSchema } from './payment-term.ts';
import { storefrontProblemSchemas } from './problems.ts';
import {
  StorefrontOwnerRemovedSuccessSchema,
  storefrontOwnerCreatedSuccess,
  storefrontOwnerExistingSuccess,
} from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';
/** What Customer Context itself asks Party Registry for a create and a resend, relaying the inviting customer. */
const CONTACT_POINT_COUNTERPARTY_LINK = 'party.registry.api.contact-point-counterparty-link';
/** The owner Read of an invitation and the delivery recorded for its newest message. */
export const INVITATION_READ = `${CUSTOMER_CONTEXT}.api.counterparty-access-invitation-read`;

/**
 * One invitation change of a Counterparty Access Administrator: the edge asks only the owner Action. The owner Action's
 * own idempotency answers a repeat, so no change record is asked first.
 */
const invitationChange = (entry: {
  readonly action: string;
  readonly errorCodes: readonly StorefrontProblemCode[];
  /** Whether the answer states the delivery, read from the owner's record once the Action answered. */
  readonly observesDelivery: boolean;
  readonly permission: string;
  readonly purpose: string;
}): StorefrontEndpointFacts => ({
  acceptance: {
    negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
    positive: [composed('invitations', 'ACT-06')],
  },
  audience: counterparty,
  errorCodes: entry.errorCodes,
  ownerIssues: [COUNTERPARTY_PERMISSION_CATALOG],
  ownerOperations: [
    CURRENT_APPLICATION,
    `${CUSTOMER_CONTEXT}.${entry.action}`,
    ...(entry.observesDelivery ? [INVITATION_READ] : []),
  ],
  permission: entry.permission,
  purpose: entry.purpose,
  waitingComponents: [],
});

const StorefrontCounterpartyInvitationsParamsSchema = Schema.Struct({ counterpartyId: StorefrontSelectorSchema });
export type StorefrontCounterpartyInvitationsParams = typeof StorefrontCounterpartyInvitationsParamsSchema.Type;

export const StorefrontCounterpartyInvitationParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  invitationId: StorefrontSelectorSchema,
});
export type StorefrontCounterpartyInvitationParams = typeof StorefrontCounterpartyInvitationParamsSchema.Type;

/**
 * The scope the invitation was made in, which a new delivery and a revoke name: Counterparty-wide, or for this
 * storefront.
 */
export const StorefrontCounterpartyInvitationQuerySchema = Schema.Struct({
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export type StorefrontCounterpartyInvitationQuery = typeof StorefrontCounterpartyInvitationQuerySchema.Type;

/** One UTC instant exactly as Customer Context records one, `2026-12-15T10:00:00.000Z`; a date that does not exist is not one. */
const instant = StorefrontPaymentTermInstantSchema;

/** The invitee: one revision of an e-mail Contact Point that belongs to the Counterparty's company in Party Registry. */
export const StorefrontInvitationContactPointSchema = Schema.Struct({
  contactPointId: StorefrontSelectorSchema,
  revision: Schema.Int.check(Schema.isBetween({ maximum: 999_999_999, minimum: 1 })),
});

export const StorefrontCounterpartyInvitationCreateRequestSchema = Schema.Struct({
  contactPoint: StorefrontInvitationContactPointSchema,
  /**
   * When the invitation lapses unclaimed: an instant in the future and no later than 7 days from now, or the owner
   * refuses it as ACTION_INVALID_INPUT. An invitation lives at most 7 days.
   */
  expiresAt: instant,
  permissions: Schema.Array(StorefrontGrantableCounterpartyPermissionSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(15),
  ),
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export type StorefrontCounterpartyInvitationCreateRequest =
  typeof StorefrontCounterpartyInvitationCreateRequestSchema.Type;

export const StorefrontInvitationStateSchema = Schema.Literals([
  'PENDING',
  'CLAIMING',
  'CLAIMED',
  'REVOKED',
  'EXPIRED',
]);

/**
 * What the owner recorded about the message of the invitation's newest send, in words that claim no more than the record
 * proves:
 * - `NOT_OBSERVED`: nothing recorded yet (just sent, or not asked about yet).
 * - `NOT_SUBMITTED`: the messaging service holds no request of this send (yet).
 * - `PENDING`: a message still waits for its handoff or a new evaluation.
 * - `PROVIDER_ACCEPTED`: the provider took the message over. It can still bounce and nothing says it reached an inbox.
 * - `NOT_SENT`: the messaging service decided that nothing leaves.
 * - `FAILED`: the message is proven not sent or not delivered. The invitation is not recovered; send it again.
 * - `UNCERTAIN`: a provider effect is unknown and is being reconciled.
 * - `UNKNOWN`: the record could not be read just now, as this answer states nothing about it; read the invitation again.
 */
export const StorefrontInvitationDeliveryStateSchema = Schema.Literals([
  'NOT_OBSERVED',
  'NOT_SUBMITTED',
  'PENDING',
  'PROVIDER_ACCEPTED',
  'NOT_SENT',
  'FAILED',
  'UNCERTAIN',
  'UNKNOWN',
]);
export type StorefrontInvitationDeliveryState = typeof StorefrontInvitationDeliveryStateSchema.Type;

/** The delivery of one invitation: its state and when the owner observed it, never the recipient, secret or codes. */
export const StorefrontInvitationDeliverySchema = Schema.Struct({
  observedAt: Schema.optionalKey(instant),
  state: StorefrontInvitationDeliveryStateSchema,
});
export type StorefrontInvitationDelivery = typeof StorefrontInvitationDeliverySchema.Type;

/** One invitation as published: allowlisted fields only, never the proof, the delivery reference, inviter or reason. */
export const StorefrontCounterpartyInvitationSchema = Schema.Struct({
  createdAt: instant,
  expiresAt: instant,
  invitationId: StorefrontSelectorSchema,
  permissions: Schema.Array(StorefrontCounterpartyPermissionSchema),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  scope: StorefrontCounterpartyAccessScopeSchema,
  state: StorefrontInvitationStateSchema,
});
export type StorefrontCounterpartyInvitation = typeof StorefrontCounterpartyInvitationSchema.Type;

/** `CREATED`: a new invitation, answered `201`. */
export const StorefrontCounterpartyInvitationCreatedResponseSchema = Schema.Struct({
  delivery: StorefrontInvitationDeliverySchema,
  invitation: StorefrontCounterpartyInvitationSchema,
  notices: StorefrontNoticesSchema,
  outcome: Schema.Literal('CREATED'),
});

/**
 * `ALREADY_PENDING`, answered `200` with nothing created: the Counterparty already has a pending invitation to the same
 * contact revision (the owner matches the Counterparty and the delivery reference only). That invitation is answered as
 * it is, so its Permissions, scope and expiry can differ from the request's, and it can have been made through another
 * storefront or Counterparty-wide; a new delivery or a revoke of it names its own scope.
 */
export const StorefrontCounterpartyInvitationAlreadyPendingResponseSchema = Schema.Struct({
  delivery: StorefrontInvitationDeliverySchema,
  invitation: StorefrontCounterpartyInvitationSchema,
  notices: StorefrontNoticesSchema,
  outcome: Schema.Literal('ALREADY_PENDING'),
});

export const StorefrontCounterpartyInvitationCreateResponseSchema = Schema.Union([
  StorefrontCounterpartyInvitationCreatedResponseSchema,
  StorefrontCounterpartyInvitationAlreadyPendingResponseSchema,
]);
export type StorefrontCounterpartyInvitationCreateResponse =
  typeof StorefrontCounterpartyInvitationCreateResponseSchema.Type;

/** `ALREADY_SENT`: the owner already sent this delivery under the same Idempotency-Key. */
export const StorefrontCounterpartyInvitationDeliveryResponseSchema = Schema.Struct({
  delivery: StorefrontInvitationDeliverySchema,
  invitation: StorefrontCounterpartyInvitationSchema,
  notices: StorefrontNoticesSchema,
  outcome: Schema.Literals(['RESENT', 'ALREADY_SENT']),
});
export type StorefrontCounterpartyInvitationDeliveryResponse =
  typeof StorefrontCounterpartyInvitationDeliveryResponseSchema.Type;

/** One invitation with the delivery the owner recorded, as `GET` answers it. */
export const StorefrontCounterpartyInvitationReadResponseSchema = Schema.Struct({
  delivery: StorefrontInvitationDeliverySchema,
  invitation: StorefrontCounterpartyInvitationSchema,
  notices: StorefrontNoticesSchema,
});
export type StorefrontCounterpartyInvitationReadResponse =
  typeof StorefrontCounterpartyInvitationReadResponseSchema.Type;

/** What every invitation change can answer; a resend and a revoke add the refusals of a versioned change. */
const createCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'INVITATION_EXPIRED',
  'INVITATION_NOT_AUTHORIZED',
  'ORIGIN_NOT_ALLOWED',
  'PROFILE_ACCESS_DENIED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];
const versionedCodes = [...createCodes, 'ACTION_REVISION_REQUIRED'] as const satisfies readonly StorefrontProblemCode[];

/** The owner Action answers a repeat itself: invitations have no change record to ask first. */
const ownerIdempotentRepeat =
  ' A repeat with the same Idempotency-Key and body is answered by the owner Action from its saved reply (or ACTION_ALREADY_COMMITTED once that is gone), never sent twice; the same key with another body is ACTION_IDEMPOTENCY_CONFLICT. No change record covers invitations, so the answer carries no `Idempotent-Replayed`.';
const unconfirmedDelivery =
  " The answer carries `delivery`, the owner's record of the invitation's newest message (`state`, and `observedAt` once recorded; `UNKNOWN` when the record could not be read just now), and the INVITATION_DELIVERY_UNCONFIRMED notice on every answer: `PROVIDER_ACCEPTED` is the provider taking the message over and no state states a final delivery, because the owner records no provider delivery evidence. `delivery` is always the current state of the owner's record: a repeat with the same Idempotency-Key returns the owner's saved invitation and revision, but the delivery of now. It is read with the customer's own authority, and the owner's Read needs `counterparty.access.read`, which `counterparty.access.manage` does not imply: a customer who holds `manage` without `read` is answered `UNKNOWN` every time (the change itself is committed and answered as usual). The Read has the time the route has left (a quarter of its deadline is kept back); a record not read in that time is `UNKNOWN` too. A new invitation is not a delivered one; read it with `GET` to observe the record later. The invitation secret is never in the answer.";

const counterpartyInvitationEndpoints = [
  HttpApiEndpoint.post('create', '/storefront/v1/counterparties/:counterpartyId/invitations', {
    error: storefrontProblemSchemas,
    params: StorefrontCounterpartyInvitationsParamsSchema,
    payload: StorefrontCounterpartyInvitationCreateRequestSchema,
    success: [
      storefrontOwnerCreatedSuccess(StorefrontCounterpartyInvitationCreatedResponseSchema),
      storefrontOwnerExistingSuccess(StorefrontCounterpartyInvitationAlreadyPendingResponseSchema),
    ],
  }),
  HttpApiEndpoint.post(
    'deliver',
    '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId/deliveries',
    {
      error: storefrontProblemSchemas,
      params: StorefrontCounterpartyInvitationParamsSchema,
      query: StorefrontCounterpartyInvitationQuerySchema,
      success: storefrontOwnerCreatedSuccess(StorefrontCounterpartyInvitationDeliveryResponseSchema),
    },
  ),
  HttpApiEndpoint.delete('revoke', '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId', {
    error: storefrontProblemSchemas,
    params: StorefrontCounterpartyInvitationParamsSchema,
    query: StorefrontCounterpartyInvitationQuerySchema,
    success: StorefrontOwnerRemovedSuccessSchema,
  }),
] as const;

export const CounterpartyInvitationChannelApi = HttpApi.make('CounterpartyInvitationChannelApi').add(
  HttpApiGroup.make('counterparty-invitation')
    .add(...counterpartyInvitationEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(counterpartyInvitationEndpoints, {
        create: invitationChange({
          action: 'create-counterparty-access-invitation',
          errorCodes: createCodes,
          observesDelivery: true,
          permission: `${CUSTOMER_CONTEXT}.counterparty-access-invitation.create; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope; only customer-delegable permissions; Customer Context then asks ${CONTACT_POINT_COUNTERPARTY_LINK} as the customer (Shell customer delegation, ADR-0035)`,
          purpose: `Invites the person behind one e-mail Contact Point revision to the Counterparty with the stated permissions, Counterparty-wide or for this storefront, until \`expiresAt\` (in the future and at most 7 days ahead). Answers \`201\` with \`Location\` and \`ETag\` of the new invitation. When the Counterparty already has a pending invitation to the same contact revision, whatever its permissions, scope or storefront, nothing is created and that invitation is answered \`200\` \`ALREADY_PENDING\` with its \`Location\` and \`ETag\`; a new delivery or a revoke of it names its own scope. A contact Party Registry does not tie to the Counterparty's company, or an expiry that is not in the future or is more than 7 days ahead, is refused as ACTION_INVALID_INPUT, revealing nothing about the contact.${unconfirmedDelivery}${ownerIdempotentRepeat}`,
        }),
        deliver: invitationChange({
          action: 'resend-counterparty-access-invitation',
          errorCodes: versionedCodes,
          observesDelivery: true,
          permission: `${CUSTOMER_CONTEXT}.counterparty-access-invitation.resend; Counterparty permission counterparty.access.manage for the Counterparty in the invitation's scope; Customer Context then asks ${CONTACT_POINT_COUNTERPARTY_LINK} about the stored contact as the customer (Shell customer delegation, ADR-0035)`,
          purpose: `Sends a pending invitation again, as a new delivery with a new secret, against the revision in \`If-Match\`. Answers \`201\` with \`Location\` and the new \`ETag\` of the invitation; a delivery has no address of its own. The invitation keeps its expiry. An invitation that is not pending, or not the Counterparty's, is refused.${unconfirmedDelivery}${ownerIdempotentRepeat}`,
        }),
        revoke: invitationChange({
          action: 'revoke-counterparty-access-invitation',
          errorCodes: versionedCodes,
          observesDelivery: false,
          permission: `${CUSTOMER_CONTEXT}.counterparty-access-invitation.revoke; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope`,
          purpose: `Revokes a pending invitation to the Counterparty, against the revision in \`If-Match\`. An invitation already revoked answers the same \`204\`; a claimed or expired one is refused.${ownerIdempotentRepeat}`,
        }),
      }),
    ),
);
