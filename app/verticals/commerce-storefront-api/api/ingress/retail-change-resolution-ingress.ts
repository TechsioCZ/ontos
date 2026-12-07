import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontRetailChangeResolutionResolveRequest } from '@app/commerce-storefront-api-contracts/retail-change-resolution';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { addressChangeLookup, askCustomerContext } from './change-resolution-owner.ts';
import { customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { retailAddressBookProfile } from './retail-projection.ts';
import type { AddressBookScope } from './retail-projection.ts';

export const retailChangeResolutionChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-change-resolution',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const profileOf = (scope: AddressBookScope, { profileId }: { readonly profileId: string }) =>
  retailAddressBookProfile(scope, profileId);

/** Every change of a Retail profile is Customer Context's. */
export const answerResolve = Effect.fn('RetailChangeResolutionIngress.resolve')(function* resolveRetailChange(
  {
    params,
    payload,
  }: {
    readonly params: { readonly profileId: string };
    readonly payload: StorefrontRetailChangeResolutionResolveRequest;
  },
  channel: StorefrontCustomerChannelContext,
) {
  const { change, idempotencyKey } = payload;
  return yield* askCustomerContext(channel, idempotencyKey, addressChangeLookup(profileOf, channel, params, change));
});

export const retailChangeResolutionChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-change-resolution',
  (handlers) =>
    handlers.handle(
      'resolve',
      customerRead({ channels: ['B2C'], routeKey: 'retail-change-resolution.resolve' }, answerResolve),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailChangeResolutionChannelEntrypoint)));
