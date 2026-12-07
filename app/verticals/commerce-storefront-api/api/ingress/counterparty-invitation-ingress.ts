import { counterpartyAccessInvitationActionClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCounterpartyInvitationParams,
  StorefrontCounterpartyInvitationRevokeQuery,
} from '@app/commerce-storefront-api-contracts/counterparty-invitation';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { CHANGE_REASON } from './address-book-changes.ts';
import { answerRemoved, forwardOwnerIdempotentChange, requireExpectedRevision } from './change-semantics.ts';
import { customerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { counterpartyRef, ownerPermissionScope } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const counterpartyInvitationChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-invitation',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** What a revoke states to the owner: references from the token and the path, the revision from `If-Match`. */
export const revokeInvitationPayload = (
  channel: Pick<StorefrontChangeChannelContext, 'storefrontAppId' | 'tenantId'>,
  { counterpartyId, invitationId }: StorefrontCounterpartyInvitationParams,
  { scope }: StorefrontCounterpartyInvitationRevokeQuery,
  expectedRevision: number,
) => ({
  counterpartyRef: counterpartyRef(channel, counterpartyId),
  expectedRevision,
  invitationRef: {
    moduleId: 'commerce.customer-context' as const,
    resourceId: invitationId,
    resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
    tenantId: channel.tenantId,
  },
  reason: CHANGE_REASON,
  scope: ownerPermissionScope(channel, scope),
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
    readonly query: StorefrontCounterpartyInvitationRevokeQuery;
  },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const payload = revokeInvitationPayload(channel, params, query, expectedRevision);
  const owner = yield* retailOwnerRequest(channel);
  yield* forwardOwnerIdempotentChange(
    channel,
    counterpartyAccessInvitationActionClient(owner, channel.change.idempotencyKey).pipe(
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
    handlers.handle(
      'revoke',
      customerAction({ channels: ['B2B'], routeKey: 'counterparty-invitation.revoke' }, answerRevoke),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyInvitationChannelEntrypoint)));
