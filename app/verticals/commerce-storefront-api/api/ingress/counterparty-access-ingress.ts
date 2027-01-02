import { counterpartyAccessReadClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callCustomerOwner, customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { counterpartyRef, ownerPermissionScope, projectAccessGrant } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const counterpartyAccessChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-access',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * One owner read in the calling Storefront's scope, which answers the Counterparty-wide grants and this Storefront's.
 * The owner requires the customer's own `counterparty.access.read` for that scope.
 */
const answerList = Effect.fn('CounterpartyAccessIngress.list')(function* listAccess(
  { params }: { readonly params: { readonly counterpartyId: string } },
  channel: StorefrontCustomerChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel);
  const payload = {
    counterpartyRef: counterpartyRef(channel, params.counterpartyId),
    scope: ownerPermissionScope(channel, 'STOREFRONT'),
  };
  const { grants } = yield* callCustomerOwner(
    channel,
    counterpartyAccessReadClient(owner).pipe(
      Effect.flatMap((client) => client.counterpartyCommerceAccessList.execute({ payload })),
    ),
  );
  return { grants: grants.map(projectAccessGrant) };
});

export const counterpartyAccessChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-access',
  (handlers) =>
    handlers.handle(
      'list',
      customerRead({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-access.list' }, answerList),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyAccessChannelEntrypoint)));
