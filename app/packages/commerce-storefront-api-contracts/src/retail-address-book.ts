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
  StorefrontAddressRevisionSchema,
  StorefrontAddressSchema,
  StorefrontDefaultsRevisionSchema,
  StorefrontPostalAddressSchema,
  StorefrontSelectorSchema,
} from './retail-address.ts';

const profileParams = Schema.Struct({ profileId: StorefrontSelectorSchema });
const addressParams = Schema.Struct({ addressId: StorefrontSelectorSchema, profileId: StorefrontSelectorSchema });

/*
 * What a client may state about a change. Owner references come from the token and the path, the reason and the
 * Commerce-only origin are fixed by the edge, and nothing here names a Party, a source or a Tenant.
 */
export const StorefrontRetailAddressBookAddRequestSchema = Schema.Struct({
  label: Schema.optionalKey(StorefrontAddressLabelSchema),
  postalAddress: StorefrontPostalAddressSchema,
  purposes: StorefrontAddressPurposesSchema,
});
export type StorefrontRetailAddressBookAddRequest = typeof StorefrontRetailAddressBookAddRequestSchema.Type;

export const StorefrontRetailAddressBookUpdateRequestSchema = Schema.Struct({
  expectedRevision: StorefrontAddressRevisionSchema,
  label: Schema.optionalKey(StorefrontAddressLabelSchema),
  postalAddress: Schema.optionalKey(StorefrontPostalAddressSchema),
  purposes: Schema.optionalKey(StorefrontAddressPurposesSchema),
});
export type StorefrontRetailAddressBookUpdateRequest = typeof StorefrontRetailAddressBookUpdateRequestSchema.Type;

export const StorefrontRetailAddressBookRemoveRequestSchema = Schema.Struct({
  expectedRevision: StorefrontAddressRevisionSchema,
});
export type StorefrontRetailAddressBookRemoveRequest = typeof StorefrontRetailAddressBookRemoveRequestSchema.Type;

const setDefaultRequest = Schema.Struct({
  addressId: StorefrontAddressIdSchema,
  expectedDefaultsRevision: StorefrontDefaultsRevisionSchema,
});
export const StorefrontRetailAddressBookSetDefaultBillingRequestSchema = setDefaultRequest;
export const StorefrontRetailAddressBookSetDefaultDeliveryRequestSchema = setDefaultRequest;
export type StorefrontRetailAddressBookSetDefaultRequest = typeof setDefaultRequest.Type;

const clearDefaultRequest = Schema.Struct({ expectedDefaultsRevision: StorefrontDefaultsRevisionSchema });
export const StorefrontRetailAddressBookClearDefaultBillingRequestSchema = clearDefaultRequest;
export const StorefrontRetailAddressBookClearDefaultDeliveryRequestSchema = clearDefaultRequest;
export type StorefrontRetailAddressBookClearDefaultRequest = typeof clearDefaultRequest.Type;

/** The public answers: allowlisted fields only, never an owner schema. */
const clearedDefaults = Schema.Array(StorefrontAddressPurposeSchema);

export const StorefrontRetailAddressBookAddResponseSchema = Schema.Struct({
  address: StorefrontAddressSchema,
  outcome: Schema.Literals(['ADDED', 'REUSED']),
});
export type StorefrontRetailAddressBookAddResponse = typeof StorefrontRetailAddressBookAddResponseSchema.Type;

export const StorefrontRetailAddressBookUpdateResponseSchema = Schema.Struct({
  address: StorefrontAddressSchema,
  clearedDefaults,
  outcome: Schema.Literals(['UPDATED', 'UNCHANGED']),
});
export type StorefrontRetailAddressBookUpdateResponse = typeof StorefrontRetailAddressBookUpdateResponseSchema.Type;

export const StorefrontRetailAddressBookRemoveResponseSchema = Schema.Struct({
  address: StorefrontAddressSchema,
  clearedDefaults,
  outcome: Schema.Literals(['REMOVED', 'ALREADY_REMOVED']),
});
export type StorefrontRetailAddressBookRemoveResponse = typeof StorefrontRetailAddressBookRemoveResponseSchema.Type;

const setDefaultResponse = Schema.Struct({
  defaults: StorefrontAddressDefaultsSchema,
  outcome: Schema.Literals(['SET', 'UNCHANGED']),
});
export const StorefrontRetailAddressBookSetDefaultBillingResponseSchema = setDefaultResponse;
export const StorefrontRetailAddressBookSetDefaultDeliveryResponseSchema = setDefaultResponse;
export type StorefrontRetailAddressBookSetDefaultResponse = typeof setDefaultResponse.Type;

const clearDefaultResponse = Schema.Struct({
  defaults: StorefrontAddressDefaultsSchema,
  outcome: Schema.Literals(['CLEARED', 'ALREADY_CLEAR']),
});
export const StorefrontRetailAddressBookClearDefaultBillingResponseSchema = clearDefaultResponse;
export const StorefrontRetailAddressBookClearDefaultDeliveryResponseSchema = clearDefaultResponse;
export type StorefrontRetailAddressBookClearDefaultResponse = typeof clearDefaultResponse.Type;

export const RetailAddressBookChannelApi = HttpApi.make('RetailAddressBookChannelApi').add(
  HttpApiGroup.make('retail-address-book')
    .add(
      HttpApiEndpoint.post('add', '/storefront/v1/retail-profiles/:profileId/addresses', {
        error: storefrontProblemSchemas,
        params: profileParams,
        payload: StorefrontRetailAddressBookAddRequestSchema,
        success: StorefrontRetailAddressBookAddResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.add',
            action: 'add-saved-address',
            audience: retail,
            purpose: 'Adds a postal address to the signed-in customer’s own saved addresses.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put('update', '/storefront/v1/retail-profiles/:profileId/addresses/:addressId', {
        error: storefrontProblemSchemas,
        params: addressParams,
        payload: StorefrontRetailAddressBookUpdateRequestSchema,
        success: StorefrontRetailAddressBookUpdateResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.update',
            action: 'update-saved-address',
            audience: retail,
            purpose: 'Changes one saved address against the revision the customer read.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post('remove', '/storefront/v1/retail-profiles/:profileId/addresses/:addressId/removal', {
        error: storefrontProblemSchemas,
        params: addressParams,
        payload: StorefrontRetailAddressBookRemoveRequestSchema,
        success: StorefrontRetailAddressBookRemoveResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'saved-address.remove',
            action: 'remove-saved-address',
            audience: retail,
            purpose: 'Removes one saved address; past orders keep their own snapshot.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put('set-default-billing', '/storefront/v1/retail-profiles/:profileId/address-defaults/billing', {
        error: storefrontProblemSchemas,
        params: profileParams,
        payload: StorefrontRetailAddressBookSetDefaultBillingRequestSchema,
        success: StorefrontRetailAddressBookSetDefaultBillingResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          addressChange({
            accessKey: 'billing-address.set-default',
            action: 'set-default-billing-address',
            audience: retail,
            purpose: 'Selects the default billing address.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.put(
        'set-default-delivery',
        '/storefront/v1/retail-profiles/:profileId/address-defaults/delivery',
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
            audience: retail,
            purpose: 'Selects the default delivery address.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'clear-default-billing',
        '/storefront/v1/retail-profiles/:profileId/address-defaults/billing/removal',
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
            audience: retail,
            purpose: 'Clears the default billing address.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'clear-default-delivery',
        '/storefront/v1/retail-profiles/:profileId/address-defaults/delivery/removal',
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
            audience: retail,
            purpose: 'Clears the default delivery address.',
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
