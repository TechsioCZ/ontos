import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { addressChange, counterparty } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';
import {
  StorefrontRetailAddressBookAddRequestSchema,
  StorefrontRetailAddressBookAddResponseSchema,
  StorefrontRetailAddressBookClearDefaultBillingRequestSchema,
  StorefrontRetailAddressBookClearDefaultBillingResponseSchema,
  StorefrontRetailAddressBookClearDefaultDeliveryRequestSchema,
  StorefrontRetailAddressBookClearDefaultDeliveryResponseSchema,
  StorefrontRetailAddressBookRemoveRequestSchema,
  StorefrontRetailAddressBookRemoveResponseSchema,
  StorefrontRetailAddressBookSetDefaultBillingRequestSchema,
  StorefrontRetailAddressBookSetDefaultBillingResponseSchema,
  StorefrontRetailAddressBookSetDefaultDeliveryRequestSchema,
  StorefrontRetailAddressBookSetDefaultDeliveryResponseSchema,
  StorefrontRetailAddressBookUpdateRequestSchema,
  StorefrontRetailAddressBookUpdateResponseSchema,
} from './retail-address-book.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const profileParams = Schema.Struct({ counterpartyId: StorefrontSelectorSchema, profileId: StorefrontSelectorSchema });
const addressParams = Schema.Struct({
  addressId: StorefrontSelectorSchema,
  counterpartyId: StorefrontSelectorSchema,
  profileId: StorefrontSelectorSchema,
});

/*
 * A client states about a Counterparty's shared address book exactly what it states about a Retail one, and reads the
 * same answer; only the owner record the path names differs.
 */
export const CounterpartyAddressBookChannelApi = HttpApi.make('CounterpartyAddressBookChannelApi').add(
  HttpApiGroup.make('counterparty-address-book')
    .add(
      HttpApiEndpoint.post('add', '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses', {
        error: storefrontProblemSchemas,
        params: profileParams,
        payload: StorefrontRetailAddressBookAddRequestSchema,
        success: StorefrontRetailAddressBookAddResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.add',
            action: 'add-saved-address',
            audience: counterparty,
            purpose: 'Adds a postal address to a Counterparty’s shared saved addresses.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'update',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId',
        {
          error: storefrontProblemSchemas,
          params: addressParams,
          payload: StorefrontRetailAddressBookUpdateRequestSchema,
          success: StorefrontRetailAddressBookUpdateResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.update',
            action: 'update-saved-address',
            audience: counterparty,
            purpose: 'Changes one shared saved address against the revision the customer read.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'remove',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId/removal',
        {
          error: storefrontProblemSchemas,
          params: addressParams,
          payload: StorefrontRetailAddressBookRemoveRequestSchema,
          success: StorefrontRetailAddressBookRemoveResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.remove',
            action: 'remove-saved-address',
            audience: counterparty,
            purpose: 'Removes one shared saved address; past orders keep their own snapshot.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-billing',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/address-defaults/billing',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          payload: StorefrontRetailAddressBookSetDefaultBillingRequestSchema,
          success: StorefrontRetailAddressBookSetDefaultBillingResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'billing-address.set-default',
            action: 'set-default-billing-address',
            audience: counterparty,
            purpose: 'Selects the default billing address of a Counterparty.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-delivery',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/address-defaults/delivery',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          payload: StorefrontRetailAddressBookSetDefaultDeliveryRequestSchema,
          success: StorefrontRetailAddressBookSetDefaultDeliveryResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'delivery-destination.set-default',
            action: 'set-default-delivery-destination',
            audience: counterparty,
            purpose: 'Selects the default delivery address of a Counterparty.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'clear-default-billing',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/address-defaults/billing/removal',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          payload: StorefrontRetailAddressBookClearDefaultBillingRequestSchema,
          success: StorefrontRetailAddressBookClearDefaultBillingResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'billing-address.clear-default',
            action: 'clear-default-billing-address',
            audience: counterparty,
            purpose: 'Clears the default billing address of a Counterparty.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'clear-default-delivery',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/address-defaults/delivery/removal',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          payload: StorefrontRetailAddressBookClearDefaultDeliveryRequestSchema,
          success: StorefrontRetailAddressBookClearDefaultDeliveryResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'delivery-destination.clear-default',
            action: 'clear-default-delivery-destination',
            audience: counterparty,
            purpose: 'Clears the default delivery address of a Counterparty.',
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
