import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { addressChange, counterparty } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';
import {
  StorefrontRetailAddressBookAddRequestSchema,
  StorefrontRetailAddressBookAddResponseSchema,
  StorefrontRetailAddressBookSetDefaultRequestSchema,
  StorefrontRetailAddressBookSetDefaultResponseSchema,
  StorefrontRetailAddressBookUpdateRequestSchema,
  StorefrontRetailAddressBookUpdateResponseSchema,
} from './retail-address-book.ts';
import {
  StorefrontRemovedSuccessSchema,
  storefrontChangedSuccess,
  storefrontCreatedSuccess,
} from './request-headers.ts';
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
        success: storefrontCreatedSuccess(StorefrontRetailAddressBookAddResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.add',
            action: 'add-saved-address',
            audience: counterparty,
            purpose:
              'Adds a postal address to a Counterparty’s shared saved addresses. An equal saved address is answered instead of a new one.',
            versioned: false,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.patch(
        'update',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId',
        {
          error: storefrontProblemSchemas,
          params: addressParams,
          payload: StorefrontRetailAddressBookUpdateRequestSchema,
          success: storefrontChangedSuccess(StorefrontRetailAddressBookUpdateResponseSchema),
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.update',
            action: 'update-saved-address',
            audience: counterparty,
            purpose: 'Changes the stated members of one shared saved address, at the revision named in If-Match.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete(
        'remove',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId',
        {
          error: storefrontProblemSchemas,
          params: addressParams,
          success: StorefrontRemovedSuccessSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.remove',
            action: 'remove-saved-address',
            audience: counterparty,
            purpose:
              'Removes one shared saved address at the revision named in If-Match; past orders keep their own snapshot. An address already removed answers the same.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-billing',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/billing',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          payload: StorefrontRetailAddressBookSetDefaultRequestSchema,
          success: storefrontChangedSuccess(StorefrontRetailAddressBookSetDefaultResponseSchema),
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'billing-address.set-default',
            action: 'set-default-billing-address',
            audience: counterparty,
            purpose: 'Sets the default billing address of a Counterparty, at the defaults revision named in If-Match.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete(
        'clear-default-billing',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/billing',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          success: StorefrontRemovedSuccessSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'billing-address.clear-default',
            action: 'clear-default-billing-address',
            audience: counterparty,
            purpose:
              'Clears the default billing address of a Counterparty, at the defaults revision named in If-Match. A default already clear answers the same.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-delivery',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/delivery',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          payload: StorefrontRetailAddressBookSetDefaultRequestSchema,
          success: storefrontChangedSuccess(StorefrontRetailAddressBookSetDefaultResponseSchema),
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'delivery-destination.set-default',
            action: 'set-default-delivery-destination',
            audience: counterparty,
            purpose: 'Sets the default delivery address of a Counterparty, at the defaults revision named in If-Match.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete(
        'clear-default-delivery',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses/delivery',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          success: StorefrontRemovedSuccessSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'delivery-destination.clear-default',
            action: 'clear-default-delivery-destination',
            audience: counterparty,
            purpose:
              'Clears the default delivery address of a Counterparty, at the defaults revision named in If-Match. A default already clear answers the same.',
            versioned: true,
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
