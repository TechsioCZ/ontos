import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type {
  CounterpartyAccessInvitationDeliveryView,
  CounterpartyAccessInvitationView,
  ReadCounterpartyAccessInvitationViewRequest,
} from '@app/commerce-customer-context-contracts/counterparty-access-invitations';
import {
  counterpartyAccessInvitationActionClient,
  counterpartyAccessInvitationReadClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type {
  StorefrontChangeChannelContext,
  StorefrontCustomerChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCounterpartyInvitation,
  StorefrontCounterpartyInvitationCreateRequest,
  StorefrontCounterpartyInvitationCreateResponse,
  StorefrontCounterpartyInvitationParams,
  StorefrontCounterpartyInvitationQuery,
  StorefrontCounterpartyInvitationsParams,
  StorefrontInvitationDelivery,
} from '@app/commerce-storefront-api-contracts/counterparty-invitation';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Clock, Duration, Effect, Match } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { CHANGE_REASON } from './address-book-changes.ts';
import {
  answerCreated,
  answerRemoved,
  forwardOwnerIdempotentChange,
  requireExpectedRevision,
  storefrontLocation,
} from './change-semantics.ts';
import { callCustomerOwner, customerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { channelRouteLimits } from './channel-routes.ts';
import { counterpartyRef, ownerPermissionScope } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const counterpartyInvitationChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-invitation',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

type InvitationChannel = Pick<StorefrontChangeChannelContext, 'storefrontAppId' | 'tenantId'>;

export const invitationRef = ({ tenantId }: InvitationChannel, invitationId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId: invitationId,
  resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
  tenantId,
});

interface CreateInvitationRequest {
  readonly params: StorefrontCounterpartyInvitationsParams;
  readonly payload: StorefrontCounterpartyInvitationCreateRequest;
}

/**
 * What a create states to the owner: the Counterparty from the path, the scope against this storefront, the invitee as
 * the one delivery the owner sends to (`<contact point id>:<revision>`), the expiry as the owner's own instant (the
 * contract admits no other) and the edge's own reason.
 */
export const createInvitationPayload = (channel: InvitationChannel, { params, payload }: CreateInvitationRequest) => ({
  counterpartyRef: counterpartyRef(channel, params.counterpartyId),
  deliveryMethod: 'VERIFIED_CONTACT_POINT' as const,
  deliveryReference: `${payload.contactPoint.contactPointId}:${payload.contactPoint.revision}`,
  expiresAt: payload.expiresAt,
  intendedPermissions: payload.permissions,
  reason: CHANGE_REASON,
  scope: ownerPermissionScope(channel, payload.scope),
});

/**
 * What a resend or a revoke states to the owner: references from the token and the path, the invitation's scope from the
 * query and the revision from `If-Match`.
 */
export const invitationChangePayload = (
  channel: InvitationChannel,
  { counterpartyId, invitationId }: StorefrontCounterpartyInvitationParams,
  { scope }: StorefrontCounterpartyInvitationQuery,
  expectedRevision: number,
) => ({
  counterpartyRef: counterpartyRef(channel, counterpartyId),
  expectedRevision,
  invitationRef: invitationRef(channel, invitationId),
  reason: CHANGE_REASON,
  scope: ownerPermissionScope(channel, scope),
});

/** The invitation as the storefront may see it: never the proof, the delivery reference, the inviter or the reason. */
export const projectInvitation = (invitation: CounterpartyAccessInvitationView): StorefrontCounterpartyInvitation => ({
  createdAt: invitation.createdAt,
  expiresAt: invitation.expiresAt,
  invitationId: invitation.invitationRef.resourceId,
  permissions: invitation.intendedPermissions,
  revision: invitation.revision,
  scope: invitation.scope.kind === 'storefront' ? 'STOREFRONT' : 'COUNTERPARTY',
  state: invitation.state,
});

/**
 * Delivery state comes only from the owner's record of the invitation's newest message. A created or resent invitation is
 * not a delivered one, and the record states at most that the provider accepted the message: no state of it states a
 * final delivery. So every answer carries the unconfirmed delivery notice, until the owner can prove a delivery.
 */
export const DELIVERY_NOTICES = [storefrontNotice('INVITATION_DELIVERY_UNCONFIRMED')];

/**
 * The delivery the storefront states when the owner's record could not be read just after a change was committed: it
 * states nothing about the record, and the invitation can be read again.
 */
const UNREADABLE_DELIVERY: StorefrontInvitationDelivery = { state: 'UNKNOWN' };

/** The owner's delivery record as the storefront may see it: a state and when it was observed, nothing else. */
export const projectDelivery = ({
  observedAt,
  state,
}: CounterpartyAccessInvitationDeliveryView): StorefrontInvitationDelivery =>
  observedAt === undefined ? { state } : { observedAt, state };

/** One owner Read of an invitation and the delivery recorded for its newest message, as the signed-in customer. */
export const readOwnerInvitation = Effect.fn('CounterpartyInvitationIngress.readOwner')(function* readOwnerInvitation(
  channel: StorefrontCustomerChannelContext,
  payload: ReadCounterpartyAccessInvitationViewRequest,
) {
  const owner = yield* retailOwnerRequest(channel);
  return yield* callCustomerOwner(
    channel,
    counterpartyAccessInvitationReadClient(owner).pipe(
      Effect.flatMap((client) => client.counterpartyAccessInvitationRead.execute({ payload })),
    ),
  );
});

/**
 * The delivery of the invitation a change just answered, read from the owner's record as it is now: a repeat of a change
 * is answered from the owner's saved reply, so the answer alone proves nothing about what happened to the message since.
 * The change is already committed, so a record that cannot be read, or not read in the time the route has left, leaves
 * the delivery unknown instead of failing the answer. The Read is bounded by the same quarter-deadline margin as other
 * optional work: the boundary's own deadline wraps the whole handler and would answer a timeout for a committed change.
 * A failed Read leaves its refusal in the request's owner trail, which the request record states only when that refusal
 * is the request's own outcome: the answered `201` states no failed owner.
 */
const observedDelivery = Effect.fn('CounterpartyInvitationIngress.observedDelivery')(function* observedDelivery(
  channel: StorefrontChangeChannelContext,
  routeKey: 'counterparty-invitation.create' | 'counterparty-invitation.deliver',
  counterpartyId: string,
  invitation: CounterpartyAccessInvitationView,
) {
  const read = readOwnerInvitation(channel, {
    counterpartyRef: counterpartyRef(channel, counterpartyId),
    invitationRef: invitationRef(channel, invitation.invitationRef.resourceId),
    scope: invitation.scope,
  }).pipe(Effect.map(({ delivery }) => projectDelivery(delivery)));
  return yield* Effect.gen(function* boundedRead() {
    const { deadlineMillis } = yield* channelRouteLimits(routeKey);
    const finishBy = channel.startedAtMillis + (deadlineMillis * 3) / 4;
    const left = Math.max(0, finishBy - (yield* Clock.currentTimeMillis));
    return yield* read.pipe(Effect.timeout(Duration.millis(left)));
  }).pipe(Effect.orElseSucceed(() => UNREADABLE_DELIVERY));
});

/** Where the storefront addresses the invitation: the path its revoke names, which its resend names too. */
const invitationLocation = (counterpartyId: string, invitationId: string) =>
  storefrontLocation('counterparty-invitation.revoke', { counterpartyId, invitationId });

/** One invitation Action as the signed-in customer, with the storefront's own Idempotency-Key. */
const invitationActions = Effect.fn('CounterpartyInvitationIngress.actions')(function* invitationActions(
  channel: StorefrontChangeChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel);
  return yield* counterpartyAccessInvitationActionClient(owner, channel.change.idempotencyKey);
});

/*
 * Inviting a person to the Counterparty (#326, #1405). Customer Context decides whether the customer may administer the
 * Counterparty in that scope and delegate the Permissions, and asks Party Registry, as the customer, whether the contact
 * belongs to the Counterparty's company; a contact it does not is refused as invalid input. The owner Action answers a
 * repeat itself.
 */
export const answerCreate = Effect.fn('CounterpartyInvitationIngress.create')(function* createInvitation(
  request: CreateInvitationRequest,
  channel: StorefrontChangeChannelContext,
) {
  const { params } = request;
  const payload = createInvitationPayload(channel, request);
  const { invitation, outcome } = yield* forwardOwnerIdempotentChange(
    channel,
    invitationActions(channel).pipe(
      Effect.flatMap((actions) => actions.createCounterpartyAccessInvitationAction.execute({ payload })),
    ),
    'invitation',
  );
  const projected = projectInvitation(invitation);
  const delivery = yield* observedDelivery(
    channel,
    'counterparty-invitation.create',
    params.counterpartyId,
    invitation,
  );
  const located = {
    location: invitationLocation(params.counterpartyId, projected.invitationId),
    revision: projected.revision,
  };
  const body: StorefrontCounterpartyInvitationCreateResponse = {
    delivery,
    invitation: projected,
    notices: DELIVERY_NOTICES,
    outcome,
  };
  // The definition answers `CREATED` as `201` and `ALREADY_PENDING` (a pending invitation to the same contact, answered
  // as it is, nothing created) as `200`: each is its own declared answer.
  return Match.value(body).pipe(
    Match.discriminatorsExhaustive('outcome')({
      ALREADY_PENDING: (existing) => answerCreated(existing, located),
      CREATED: (created) => answerCreated(created, located),
    }),
  );
});

/*
 * Sending a pending invitation again: a new delivery with a new secret, against the revision in `If-Match`. Customer
 * Context asks Party Registry again, as the customer, whether the stored contact still belongs to the Counterparty.
 * The answer is the invitation's new revision; a delivery has no address of its own.
 */
export const answerDeliver = Effect.fn('CounterpartyInvitationIngress.deliver')(function* deliverInvitation(
  {
    params,
    query,
  }: {
    readonly params: StorefrontCounterpartyInvitationParams;
    readonly query: StorefrontCounterpartyInvitationQuery;
  },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const payload = invitationChangePayload(channel, params, query, expectedRevision);
  const { invitation, outcome } = yield* forwardOwnerIdempotentChange(
    channel,
    invitationActions(channel).pipe(
      Effect.flatMap((actions) => actions.resendCounterpartyAccessInvitationAction.execute({ payload })),
    ),
    'invitation',
  );
  const projected = projectInvitation(invitation);
  const delivery = yield* observedDelivery(
    channel,
    'counterparty-invitation.deliver',
    params.counterpartyId,
    invitation,
  );
  return answerCreated(
    { delivery, invitation: projected, notices: DELIVERY_NOTICES, outcome },
    { location: invitationLocation(params.counterpartyId, projected.invitationId), revision: projected.revision },
  );
});

/*
 * Revoking a pending invitation of a Counterparty Access Administrator (#326). Customer Context decides whether the
 * customer may administer the Counterparty in that scope and answers a repeat itself; the edge only builds references.
 * An invitation already revoked answers the same `204`.
 */
export const answerRevoke = Effect.fn('CounterpartyInvitationIngress.revoke')(function* revokeInvitation(
  {
    params,
    query,
  }: {
    readonly params: StorefrontCounterpartyInvitationParams;
    readonly query: StorefrontCounterpartyInvitationQuery;
  },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const payload = invitationChangePayload(channel, params, query, expectedRevision);
  yield* forwardOwnerIdempotentChange(
    channel,
    invitationActions(channel).pipe(
      Effect.flatMap((actions) => actions.revokeCounterpartyAccessInvitationAction.execute({ payload })),
    ),
    'invitation',
  );
  return yield* answerRemoved;
});

export const counterpartyInvitationChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-invitation',
  (handlers) =>
    handlers
      .handle(
        'create',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-invitation.create' }, answerCreate),
      )
      .handle(
        'deliver',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-invitation.deliver' }, answerDeliver),
      )
      .handle(
        'revoke',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-invitation.revoke' }, answerRevoke),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyInvitationChannelEntrypoint)));
