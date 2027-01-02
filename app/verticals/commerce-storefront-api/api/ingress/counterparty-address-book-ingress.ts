import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { addressBookChanges } from './address-book-changes.ts';
import { storefrontLocation } from './change-semantics.ts';
import { customerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { counterpartyAddressBookProfile } from './counterparty-projection.ts';

export const counterpartyAddressBookChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-address-book',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The shared address book of the Counterparty the path names; the owner requires the customer's own access to it. */
const changes = addressBookChanges(counterpartyAddressBookProfile, ({ counterpartyId, profileId }, addressId) =>
  storefrontLocation('counterparty-profile.address.read', { addressId, counterpartyId, profileId }),
);

export const counterpartyAddressBookChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-address-book',
  (handlers) =>
    handlers
      .handle(
        'add',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.add' }, changes.add),
      )
      .handle(
        'update',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.update' }, changes.update),
      )
      .handle(
        'remove',
        customerAction({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.remove' }, changes.remove),
      )
      .handle(
        'set-default-billing',
        customerAction(
          { channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.set-default-billing' },
          changes.setDefaultBilling,
        ),
      )
      .handle(
        'set-default-delivery',
        customerAction(
          { channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.set-default-delivery' },
          changes.setDefaultDelivery,
        ),
      )
      .handle(
        'clear-default-billing',
        customerAction(
          { channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.clear-default-billing' },
          changes.clearDefaultBilling,
        ),
      )
      .handle(
        'clear-default-delivery',
        customerAction(
          { channels: ['B2C', 'B2B'], routeKey: 'counterparty-address-book.clear-default-delivery' },
          changes.clearDefaultDelivery,
        ),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyAddressBookChannelEntrypoint)));
