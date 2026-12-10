import { retailProfileClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Result } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { addressBookReads } from './address-book-reads.ts';
import { answerVersionedRead } from './change-semantics.ts';
import { callCustomerOwner, customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { projectProfile, retailAddressBookProfile, retailProfileRequest } from './retail-projection.ts';
import type { AddressBookScope } from './retail-projection.ts';

export const retailProfileChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-profile',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

interface ProfileSelectors {
  readonly params: { readonly profileId: string };
}
/*
 * Each read is one owner call as the proven customer. Customer Context checks the customer's Current binding and
 * Permission for the named profile; the edge only builds references from the token and projects allowlisted fields.
 */
const answerRead = Effect.fn('RetailProfileIngress.profile')(function* readProfile(
  { params }: ProfileSelectors,
  channel: StorefrontCustomerChannelContext,
) {
  const owner = yield* retailOwnerRequest(channel);
  const view = yield* callCustomerOwner(
    channel,
    retailProfileClient(owner).pipe(
      Effect.flatMap((client) =>
        client.customerProfileRead.execute({ payload: retailProfileRequest(channel, params.profileId) }),
      ),
    ),
  );
  const answer = projectProfile(params.profileId, view);
  const profile = Result.isFailure(answer) ? yield* channel.refuse(answer.failure) : answer.success;
  return answerVersionedRead(profile, profile.revision);
});

const addresses = addressBookReads((scope: AddressBookScope, { profileId }: ProfileSelectors['params']) =>
  retailAddressBookProfile(scope, profileId),
);

export const retailProfileChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-profile',
  (handlers) =>
    handlers
      .handle('read', customerRead({ channels: ['B2C'], routeKey: 'retail-profile.read' }, answerRead))
      .handle(
        'address.list',
        customerRead({ channels: ['B2C'], routeKey: 'retail-profile.address.list' }, addresses.list),
      )
      .handle(
        'address.read',
        customerRead({ channels: ['B2C'], routeKey: 'retail-profile.address.read' }, addresses.read),
      )
      .handle(
        'address-defaults.read',
        customerRead({ channels: ['B2C'], routeKey: 'retail-profile.address-defaults.read' }, addresses.readDefaults),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailProfileChannelEntrypoint)));
