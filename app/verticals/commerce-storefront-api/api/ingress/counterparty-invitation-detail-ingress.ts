import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCounterpartyInvitationParams,
  StorefrontCounterpartyInvitationQuery,
  StorefrontCounterpartyInvitationReadResponse,
} from '@app/commerce-storefront-api-contracts/counterparty-invitation';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerVersionedRead } from './change-semantics.ts';
import { customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { counterpartyRef, ownerPermissionScope } from './counterparty-projection.ts';
import {
  DELIVERY_NOTICES,
  invitationRef,
  projectDelivery,
  projectInvitation,
  readOwnerInvitation,
} from './counterparty-invitation-ingress.ts';

export const counterpartyInvitationDetailChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-invitation-detail',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * Reading an invitation with the delivery the owner recorded for its newest message, as the customer who may read the
 * Counterparty's access in the stated scope. Customer Context decides, and answers an invitation that is absent, of
 * another Counterparty or outside the scope exactly alike; the edge only builds references and projects allowlisted
 * fields. This is how a storefront observes the delivery after the answer of a create or a new delivery.
 */
export const answerRead = Effect.fn('CounterpartyInvitationDetailIngress.read')(function* readInvitation(
  {
    params,
    query,
  }: {
    readonly params: StorefrontCounterpartyInvitationParams;
    readonly query: StorefrontCounterpartyInvitationQuery;
  },
  channel: StorefrontCustomerChannelContext,
) {
  const { delivery, invitation } = yield* readOwnerInvitation(channel, {
    counterpartyRef: counterpartyRef(channel, params.counterpartyId),
    invitationRef: invitationRef(channel, params.invitationId),
    scope: ownerPermissionScope(channel, query.scope),
  });
  const projected = projectInvitation(invitation);
  const body: StorefrontCounterpartyInvitationReadResponse = {
    delivery: projectDelivery(delivery),
    invitation: projected,
    notices: DELIVERY_NOTICES,
  };
  return answerVersionedRead(body, projected.revision);
});

export const counterpartyInvitationDetailChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-invitation-detail',
  (handlers) =>
    handlers.handle(
      'read',
      customerRead({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-invitation-detail.read' }, answerRead),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyInvitationDetailChannelEntrypoint)));
