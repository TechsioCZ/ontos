import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { CUSTOMER_CONTEXT, profileRead, retail } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontVersionedReadSuccess } from './request-headers.ts';
import {
  StorefrontAddressDefaultsSchema,
  StorefrontAddressSchema,
  StorefrontSelectorSchema,
} from './retail-address.ts';

const profileParams = Schema.Struct({ profileId: StorefrontSelectorSchema });
const addressParams = Schema.Struct({ addressId: StorefrontSelectorSchema, profileId: StorefrontSelectorSchema });

/** The public answers: allowlisted fields only, never an owner schema. */
export const StorefrontRetailProfileReadResponseSchema = Schema.Struct({
  completeness: Schema.Literals(['FULL', 'PARTIAL']),
  profileId: StorefrontSelectorSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
  unavailableSections: Schema.Array(
    Schema.Literals(['PROFILE', 'PARTY_IDENTITY', 'AUTHORIZATION', 'COMMERCE_SETTINGS']),
  ),
});
export type StorefrontRetailProfileReadResponse = typeof StorefrontRetailProfileReadResponseSchema.Type;

export const StorefrontRetailProfileAddressListResponseSchema = Schema.Struct({
  addresses: Schema.Array(StorefrontAddressSchema),
});
export type StorefrontRetailProfileAddressListResponse = typeof StorefrontRetailProfileAddressListResponseSchema.Type;

export const StorefrontRetailProfileAddressReadResponseSchema = Schema.Struct({ address: StorefrontAddressSchema });
export type StorefrontRetailProfileAddressReadResponse = typeof StorefrontRetailProfileAddressReadResponseSchema.Type;

export const StorefrontRetailProfileAddressDefaultsReadResponseSchema = Schema.Struct({
  defaults: StorefrontAddressDefaultsSchema,
});
export type StorefrontRetailProfileAddressDefaultsReadResponse =
  typeof StorefrontRetailProfileAddressDefaultsReadResponseSchema.Type;

export const RetailProfileChannelApi = HttpApi.make('RetailProfileChannelApi').add(
  HttpApiGroup.make('retail-profile')
    .add(
      HttpApiEndpoint.get('read', '/storefront/v1/retail-profiles/:profileId', {
        error: storefrontProblemSchemas,
        params: profileParams,
        success: storefrontVersionedReadSuccess(StorefrontRetailProfileReadResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: retail,
            permission: `${CUSTOMER_CONTEXT}.customer-profile.read; Retail grant retail.profile.read on the bound profile`,
            purpose: 'The state of the signed-in customer’s own Retail profile. No Party fact is published.',
            read: 'customer-profile-read',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get('address.list', '/storefront/v1/retail-profiles/:profileId/addresses', {
        error: storefrontProblemSchemas,
        params: profileParams,
        success: StorefrontRetailProfileAddressListResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: retail,
            permission: `${CUSTOMER_CONTEXT}.saved-address.list and ${CUSTOMER_CONTEXT}.saved-address-list.personal.read; Retail grant retail.address_book.use on the bound profile`,
            purpose: 'The saved addresses of the signed-in customer’s own Retail profile.',
            read: 'saved-address-list',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get('address.read', '/storefront/v1/retail-profiles/:profileId/addresses/:addressId', {
        error: storefrontProblemSchemas,
        params: addressParams,
        success: storefrontVersionedReadSuccess(StorefrontRetailProfileAddressReadResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: retail,
            permission: `${CUSTOMER_CONTEXT}.saved-address.read and ${CUSTOMER_CONTEXT}.saved-address-detail.personal.read; Retail grant retail.address_book.use on the bound profile`,
            purpose: 'One saved address of the signed-in customer’s own Retail profile.',
            read: 'saved-address-detail',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get('address-defaults.read', '/storefront/v1/retail-profiles/:profileId/default-addresses', {
        error: storefrontProblemSchemas,
        params: profileParams,
        success: storefrontVersionedReadSuccess(StorefrontRetailProfileAddressDefaultsReadResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: retail,
            permission: `${CUSTOMER_CONTEXT}.saved-address.defaults-read; Retail grant retail.address_book.use on the bound profile`,
            purpose: 'The default billing and delivery address of the signed-in customer’s own Retail profile.',
            read: 'saved-address-defaults',
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
