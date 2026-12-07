import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { addressChange, retail } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';
import {
  StorefrontAddressDefaultsSchema,
  StorefrontAddressIdSchema,
  StorefrontAddressLabelSchema,
  StorefrontAddressPurposeSchema,
  StorefrontAddressPurposesSchema,
  StorefrontAddressSchema,
  StorefrontPostalAddressSchema,
  StorefrontSelectorSchema,
} from './retail-address.ts';
import {
  StorefrontRemovedSuccessSchema,
  storefrontChangedSuccess,
  storefrontCreatedSuccess,
} from './request-headers.ts';

const profileParams = Schema.Struct({ profileId: StorefrontSelectorSchema });
const addressParams = Schema.Struct({ addressId: StorefrontSelectorSchema, profileId: StorefrontSelectorSchema });

/*
 * What a client may state about a change. Owner references come from the token and the path, the reason and the
 * Commerce-only origin are fixed by the edge, and nothing here names a Party, a source or a Tenant. The revision a
 * change applies to travels in `If-Match`, never in the body.
 */
export const StorefrontRetailAddressBookAddRequestSchema = Schema.Struct({
  label: Schema.optionalKey(StorefrontAddressLabelSchema),
  postalAddress: StorefrontPostalAddressSchema,
  purposes: StorefrontAddressPurposesSchema,
});
export type StorefrontRetailAddressBookAddRequest = typeof StorefrontRetailAddressBookAddRequestSchema.Type;

/** A partial change: only the stated members change. */
export const StorefrontRetailAddressBookUpdateRequestSchema = Schema.Struct({
  label: Schema.optionalKey(StorefrontAddressLabelSchema),
  postalAddress: Schema.optionalKey(StorefrontPostalAddressSchema),
  purposes: Schema.optionalKey(StorefrontAddressPurposesSchema),
});
export type StorefrontRetailAddressBookUpdateRequest = typeof StorefrontRetailAddressBookUpdateRequestSchema.Type;

/** The saved address a default is set to. */
export const StorefrontRetailAddressBookSetDefaultRequestSchema = Schema.Struct({
  addressId: StorefrontAddressIdSchema,
});
export type StorefrontRetailAddressBookSetDefaultRequest =
  typeof StorefrontRetailAddressBookSetDefaultRequestSchema.Type;

/** The public answers: allowlisted fields only, never an owner schema. */
const clearedDefaults = Schema.Array(StorefrontAddressPurposeSchema);

/** `REUSED`: an equal saved address already existed and is the one answered; nothing was added. */
export const StorefrontRetailAddressBookAddResponseSchema = Schema.Struct({
  address: StorefrontAddressSchema,
  outcome: Schema.Literals(['ADDED', 'REUSED']),
});
export type StorefrontRetailAddressBookAddResponse = typeof StorefrontRetailAddressBookAddResponseSchema.Type;

/** `clearedDefaults`: the defaults the change cleared because the address no longer serves their purpose. */
export const StorefrontRetailAddressBookUpdateResponseSchema = Schema.Struct({
  address: StorefrontAddressSchema,
  clearedDefaults,
  outcome: Schema.Literals(['UPDATED', 'UNCHANGED']),
});
export type StorefrontRetailAddressBookUpdateResponse = typeof StorefrontRetailAddressBookUpdateResponseSchema.Type;

export const StorefrontRetailAddressBookSetDefaultResponseSchema = Schema.Struct({
  defaults: StorefrontAddressDefaultsSchema,
  outcome: Schema.Literals(['SET', 'UNCHANGED']),
});
export type StorefrontRetailAddressBookSetDefaultResponse =
  typeof StorefrontRetailAddressBookSetDefaultResponseSchema.Type;

export const RetailAddressBookChannelApi = HttpApi.make('RetailAddressBookChannelApi').add(
  HttpApiGroup.make('retail-address-book')
    .add(
      HttpApiEndpoint.post('add', '/storefront/v1/retail-profiles/:profileId/addresses', {
        error: storefrontProblemSchemas,
        params: profileParams,
        payload: StorefrontRetailAddressBookAddRequestSchema,
        success: storefrontCreatedSuccess(StorefrontRetailAddressBookAddResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.add',
            action: 'add-saved-address',
            audience: retail,
            purpose:
              'Adds a postal address to the signed-in customer’s own saved addresses. An equal saved address is answered instead of a new one.',
            versioned: false,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.patch('update', '/storefront/v1/retail-profiles/:profileId/addresses/:addressId', {
        error: storefrontProblemSchemas,
        params: addressParams,
        payload: StorefrontRetailAddressBookUpdateRequestSchema,
        success: storefrontChangedSuccess(StorefrontRetailAddressBookUpdateResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.update',
            action: 'update-saved-address',
            audience: retail,
            purpose: 'Changes the stated members of one saved address, at the revision named in If-Match.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete('remove', '/storefront/v1/retail-profiles/:profileId/addresses/:addressId', {
        error: storefrontProblemSchemas,
        params: addressParams,
        success: StorefrontRemovedSuccessSchema,
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.remove',
            action: 'remove-saved-address',
            audience: retail,
            purpose:
              'Removes one saved address at the revision named in If-Match; past orders keep their own snapshot. An address already removed answers the same.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-billing',
        '/storefront/v1/retail-profiles/:profileId/default-addresses/billing',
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
            audience: retail,
            purpose: 'Sets the default billing address, at the defaults revision named in If-Match.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete(
        'clear-default-billing',
        '/storefront/v1/retail-profiles/:profileId/default-addresses/billing',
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
            audience: retail,
            purpose:
              'Clears the default billing address, at the defaults revision named in If-Match. A default already clear answers the same.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-delivery',
        '/storefront/v1/retail-profiles/:profileId/default-addresses/delivery',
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
            audience: retail,
            purpose: 'Sets the default delivery address, at the defaults revision named in If-Match.',
            versioned: true,
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete(
        'clear-default-delivery',
        '/storefront/v1/retail-profiles/:profileId/default-addresses/delivery',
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
            audience: retail,
            purpose:
              'Clears the default delivery address, at the defaults revision named in If-Match. A default already clear answers the same.',
            versioned: true,
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
