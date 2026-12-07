import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCounterpartyChangeResolutionAccessRequest,
  StorefrontCounterpartyChangeResolutionProfileRequest,
} from '@app/commerce-storefront-api-contracts/counterparty-change-resolution';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { addressChangeLookup, askCustomerContext } from './change-resolution-owner.ts';
import { customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { grantAccessPayload, revokeAccessPayload } from './counterparty-access-payloads.ts';
import { counterpartyAddressBookProfile } from './counterparty-projection.ts';

export const counterpartyChangeResolutionChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-change-resolution',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const answerProfile = Effect.fn('CounterpartyChangeResolutionIngress.profile')(function* resolveProfileChange(
  {
    params,
    payload,
  }: {
    readonly params: { readonly counterpartyId: string; readonly profileId: string };
    readonly payload: StorefrontCounterpartyChangeResolutionProfileRequest;
  },
  channel: StorefrontCustomerChannelContext,
) {
  const lookup = addressChangeLookup(counterpartyAddressBookProfile, channel, params, payload.change);
  return yield* askCustomerContext(channel, payload.idempotencyKey, lookup);
});

export const answerAccess = Effect.fn('CounterpartyChangeResolutionIngress.access')(function* resolveAccessChange(
  {
    params,
    payload,
  }: {
    readonly params: { readonly counterpartyId: string };
    readonly payload: StorefrontCounterpartyChangeResolutionAccessRequest;
  },
  channel: StorefrontCustomerChannelContext,
) {
  const { change, idempotencyKey } = payload;
  return yield* askCustomerContext(
    channel,
    idempotencyKey,
    change.operation === 'grant'
      ? {
          action: 'grant-counterparty-commerce-access',
          payload: grantAccessPayload({ params, payload: change.request }, channel),
        }
      : {
          action: 'revoke-counterparty-commerce-access',
          payload: revokeAccessPayload(
            { params: { ...params, grantId: change.grantId }, payload: change.request },
            channel,
          ),
        },
  );
});

export const counterpartyChangeResolutionChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-change-resolution',
  (handlers) =>
    handlers
      .handle(
        'profile',
        customerRead({ channels: ['B2B'], routeKey: 'counterparty-change-resolution.profile' }, answerProfile),
      )
      .handle(
        'access',
        customerRead({ channels: ['B2B'], routeKey: 'counterparty-change-resolution.access' }, answerAccess),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyChangeResolutionChannelEntrypoint)));
