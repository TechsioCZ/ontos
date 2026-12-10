import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { customerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  addRetailAddress,
  clearRetailBillingDefault,
  clearRetailDeliveryDefault,
  removeRetailAddress,
  setRetailBillingDefault,
  setRetailDeliveryDefault,
  updateRetailAddress,
} from './retail-address-book-changes.ts';

export const retailAddressBookChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-address-book',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const retailAddressBookChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-address-book',
  (handlers) =>
    handlers
      .handle('add', customerAction({ channels: ['B2C'], routeKey: 'retail-address-book.add' }, addRetailAddress))
      .handle(
        'update',
        customerAction({ channels: ['B2C'], routeKey: 'retail-address-book.update' }, updateRetailAddress),
      )
      .handle(
        'remove',
        customerAction({ channels: ['B2C'], routeKey: 'retail-address-book.remove' }, removeRetailAddress),
      )
      .handle(
        'set-default-billing',
        customerAction(
          { channels: ['B2C'], routeKey: 'retail-address-book.set-default-billing' },
          setRetailBillingDefault,
        ),
      )
      .handle(
        'set-default-delivery',
        customerAction(
          { channels: ['B2C'], routeKey: 'retail-address-book.set-default-delivery' },
          setRetailDeliveryDefault,
        ),
      )
      .handle(
        'clear-default-billing',
        customerAction(
          { channels: ['B2C'], routeKey: 'retail-address-book.clear-default-billing' },
          clearRetailBillingDefault,
        ),
      )
      .handle(
        'clear-default-delivery',
        customerAction(
          { channels: ['B2C'], routeKey: 'retail-address-book.clear-default-delivery' },
          clearRetailDeliveryDefault,
        ),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailAddressBookChannelEntrypoint)));
