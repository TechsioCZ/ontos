import { counterpartyProfileClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Result } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { addressBookReads } from './address-book-reads.ts';
import { answerVersionedRead } from './change-semantics.ts';
import { callCustomerOwner, customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  counterpartyAddressBookProfile,
  counterpartyProfileRequest,
  projectCounterpartyProfile,
} from './counterparty-projection.ts';
import type { CounterpartyProfileSelectors } from './counterparty-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

export const counterpartyProfileChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-profile',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * Each read is one owner call as the proven customer. Customer Context checks the customer's Current Counterparty
 * Commerce Access for the named Counterparty; the edge only builds references from the token and the path and projects
 * allowlisted fields.
 */
const answerRead = Effect.fn('CounterpartyProfileIngress.profile')(function* readProfile(
  { params }: { readonly params: CounterpartyProfileSelectors },
  channel: StorefrontCustomerChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel);
  const view = yield* callCustomerOwner(
    channel,
    counterpartyProfileClient(owner).pipe(
      Effect.flatMap((client) =>
        client.customerProfileRead.execute({ payload: counterpartyProfileRequest(channel, params) }),
      ),
    ),
  );
  const answer = projectCounterpartyProfile(params, view);
  const profile = Result.isFailure(answer) ? yield* channel.refuse(answer.failure) : answer.success;
  return answerVersionedRead(profile, profile.revision);
});

const addresses = addressBookReads(counterpartyAddressBookProfile);

export const counterpartyProfileChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-profile',
  (handlers) =>
    handlers
      .handle('read', customerRead({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-profile.read' }, answerRead))
      .handle(
        'address.list',
        customerRead({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-profile.address.list' }, addresses.list),
      )
      .handle(
        'address.read',
        customerRead({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-profile.address.read' }, addresses.read),
      )
      .handle(
        'address-defaults.read',
        customerRead(
          { channels: ['B2C', 'B2B'], routeKey: 'counterparty-profile.address-defaults.read' },
          addresses.readDefaults,
        ),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyProfileChannelEntrypoint)));
