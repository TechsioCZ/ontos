import { counterpartyAccessInvitationAcceptanceClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { AcceptCounterpartyAccessInvitationView } from '@app/commerce-customer-context-contracts/counterparty-access-invitation-acceptance';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontInvitationAcceptanceParams,
  StorefrontInvitationAcceptanceRequest,
  StorefrontInvitationAcceptanceResponse,
} from '@app/commerce-storefront-api-contracts/invitation-acceptance';
import { StorefrontCounterpartyPermissionSchema } from '@app/commerce-storefront-api-contracts/counterparty-access-grant';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { INVITATION_ACCEPTANCE_GATEWAY_OPERATION } from '@app/shared-contracts';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Redacted, Schema } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerChanged, forwardOwnerIdempotentChange } from './change-semantics.ts';
import { customerAction, markIdempotentReplay, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const invitationAcceptanceChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.invitation-acceptance',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/**
 * What an acceptance states to the owner: the invitation from the path and what the claim link carried. The customer,
 * the inviting company and the storefront come from the customer's own assertion, never from the request.
 */
export const acceptInvitationPayload = (
  { invitationId }: StorefrontInvitationAcceptanceParams,
  { claimProof, proofReference }: StorefrontInvitationAcceptanceRequest,
) => ({ claimProofReference: proofReference, invitationId, invitationSecret: Redacted.make(claimProof) });

const isPublicPermission = Schema.is(StorefrontCounterpartyPermissionSchema);

/** The public answer: allowlisted fields only. A Permission this edge cannot name is left out, never invented. */
export const projectAcceptance = (
  answer: AcceptCounterpartyAccessInvitationView,
): StorefrontInvitationAcceptanceResponse => ({
  counterpartyId: answer.counterpartyId,
  invitationId: answer.invitationId,
  permissions: answer.permissions.filter(isPublicPermission),
  scope: answer.scope.kind === 'storefront' ? 'STOREFRONT' : 'COUNTERPARTY',
});

/*
 * The invited, signed-in customer accepts a Counterparty access invitation (product owner, 8 December 2026). Customer
 * Context decides everything: whether the secret opens the invitation, whether the customer's verified address is the
 * invited one, whether this storefront may accept it, and the grants. The secret travels only in the one owner request
 * body; it is never logged, stored or answered.
 *
 * The customer's credential is restricted to this one owner operation, so Shell issues it to a signed-in person who
 * holds no portal role in the company yet (ADR-0034 amendment of 8 December 2026). A repeat with the same secret is
 * answered as the first acceptance was; only the owner's REPLAYED, the same request again under its Idempotency-Key, is
 * marked `Idempotent-Replayed`.
 */
export const answerAccept = Effect.fn('InvitationAcceptanceIngress.accept')(function* acceptInvitation(
  {
    params,
    payload,
  }: { readonly params: StorefrontInvitationAcceptanceParams; readonly payload: StorefrontInvitationAcceptanceRequest },
  channel: StorefrontChangeChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel, INVITATION_ACCEPTANCE_GATEWAY_OPERATION);
  const accepted = yield* forwardOwnerIdempotentChange(
    channel,
    counterpartyAccessInvitationAcceptanceClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((client) =>
        client.acceptCounterpartyAccessInvitation.execute({ payload: acceptInvitationPayload(params, payload) }),
      ),
    ),
    'invitation-acceptance',
  );
  if (accepted.outcome === 'REPLAYED') {
    yield* markIdempotentReplay;
  }
  return answerChanged(projectAcceptance(accepted));
});

export const invitationAcceptanceChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'invitation-acceptance',
  (handlers) =>
    handlers.handle(
      'accept',
      customerAction({ channels: ['B2C', 'B2B'], routeKey: 'invitation-acceptance.accept' }, answerAccept),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(invitationAcceptanceChannelEntrypoint)));
