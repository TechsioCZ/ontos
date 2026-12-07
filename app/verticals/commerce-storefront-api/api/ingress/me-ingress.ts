import {
  portalAccessSubjectsClient,
  portalCounterpartySubjectsClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Result } from 'effect';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callCustomerOwner, customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { projectCounterpartySubjects } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { projectSubjects } from './retail-projection.ts';

export const meChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.me',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The route has no selector, so nothing of the request reaches the owner call. */
interface UnselectedRequest {
  readonly request: HttpServerRequest.HttpServerRequest;
}

/*
 * One owner call as the proven customer, which states nothing: Customer Context answers that Principal's Retail
 * profiles on `B2C` and its Counterparties on `B2B`, in the company of its credential. The edge neither keeps nor
 * completes the answer.
 */
const answerRead = Effect.fn('MeIngress.read')(function* readMe(
  _request: UnselectedRequest,
  channel: StorefrontCustomerChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel);
  const answer =
    channel.channel === 'B2B'
      ? projectCounterpartySubjects(
          yield* callCustomerOwner(
            channel,
            portalCounterpartySubjectsClient(owner).pipe(
              Effect.flatMap((client) => client.portalCounterpartySubjects.execute({ payload: {} })),
            ),
          ),
        )
      : projectSubjects(
          yield* callCustomerOwner(
            channel,
            portalAccessSubjectsClient(owner).pipe(
              Effect.flatMap((client) => client.portalAccessSubjects.execute({ payload: {} })),
            ),
          ),
        );
  return Result.isFailure(answer) ? yield* channel.refuse(answer.failure) : answer.success;
});

export const meChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'me', (handlers) =>
  handlers.handle('read', customerRead({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, answerRead)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(meChannelEntrypoint)));
