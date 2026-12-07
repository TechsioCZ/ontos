import { counterpartyAccessActionClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { grantAccessPayload, revokeAccessPayload } from './counterparty-access-payloads.ts';
import type { GrantChange, RevokeChange } from './counterparty-access-payloads.ts';
import { customerAction, forwardCustomerChange, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { projectAccessGrant } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const counterpartyAccessChangeChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-access-change',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * The access changes of a Counterparty Access Administrator (#1423, #328). Each is one owner Action sent once as the
 * signed-in customer with the storefront's own idempotency key. The owner decides whether the customer may administer
 * that Counterparty and scope, which permissions are delegable and who is eligible; the edge only builds references.
 */
type OwnerActions = Effect.Success<ReturnType<typeof counterpartyAccessActionClient>>;

const forward = Effect.fnUntraced(function* forwardAccessChange<Answer, Failure, Requirements>(
  channel: StorefrontChangeChannelContext,
  send: (actions: OwnerActions) => Effect.Effect<Answer, Failure, Requirements>,
) {
  const owner = yield* retailOwnerRequest(channel);
  return yield* forwardCustomerChange(
    channel,
    counterpartyAccessActionClient(owner, channel.change.idempotencyKey).pipe(Effect.flatMap(send)),
  );
});

const answerGrant = Effect.fn('CounterpartyAccessChangeIngress.grant')(function* grantAccess(
  change: GrantChange,
  channel: StorefrontChangeChannelContext,
) {
  const payload = grantAccessPayload(change, channel);
  const { grant, outcome } = yield* forward(channel, (actions) =>
    actions.grantCounterpartyCommerceAccessAction.execute({ payload }),
  );
  return { grant: projectAccessGrant(grant), outcome };
});

const answerRevoke = Effect.fn('CounterpartyAccessChangeIngress.revoke')(function* revokeAccess(
  change: RevokeChange,
  channel: StorefrontChangeChannelContext,
) {
  const payload = revokeAccessPayload(change, channel);
  const { grant, outcome } = yield* forward(channel, (actions) =>
    actions.revokeCounterpartyCommerceAccessAction.execute({ payload }),
  );
  // A mismatched request is answered no grant: the named one is not the grant the customer described.
  return outcome === 'SCOPE_MISMATCH' ? { outcome } : { grant: projectAccessGrant(grant), outcome };
});

export const counterpartyAccessChangeChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-access-change',
  (handlers) =>
    handlers
      .handle('grant', customerAction({ channels: ['B2B'], routeKey: 'counterparty-access-change.grant' }, answerGrant))
      .handle(
        'revoke',
        customerAction({ channels: ['B2B'], routeKey: 'counterparty-access-change.revoke' }, answerRevoke),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyAccessChangeChannelEntrypoint)));
