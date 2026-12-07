import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { counterparty, CUSTOMER_CONTEXT, profileRead } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontVersionedReadSuccess } from './request-headers.ts';
import {
  StorefrontAddressDefaultsSchema,
  StorefrontAddressSchema,
  StorefrontSelectorSchema,
} from './retail-address.ts';

const profileParams = Schema.Struct({ counterpartyId: StorefrontSelectorSchema, profileId: StorefrontSelectorSchema });
const addressParams = Schema.Struct({
  addressId: StorefrontSelectorSchema,
  counterpartyId: StorefrontSelectorSchema,
  profileId: StorefrontSelectorSchema,
});

/** The public answers: allowlisted fields only, never an owner schema. */
export const StorefrontCounterpartyProfileReadResponseSchema = Schema.Struct({
  completeness: Schema.Literals(['FULL', 'PARTIAL']),
  counterpartyId: StorefrontSelectorSchema,
  profileId: StorefrontSelectorSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
  unavailableSections: Schema.Array(
    Schema.Literals(['PROFILE', 'PARTY_IDENTITY', 'AUTHORIZATION', 'COMMERCE_SETTINGS']),
  ),
});
export type StorefrontCounterpartyProfileReadResponse = typeof StorefrontCounterpartyProfileReadResponseSchema.Type;

export const StorefrontCounterpartyProfileAddressListResponseSchema = Schema.Struct({
  addresses: Schema.Array(StorefrontAddressSchema),
});
export type StorefrontCounterpartyProfileAddressListResponse =
  typeof StorefrontCounterpartyProfileAddressListResponseSchema.Type;

export const StorefrontCounterpartyProfileAddressReadResponseSchema = Schema.Struct({
  address: StorefrontAddressSchema,
});
export type StorefrontCounterpartyProfileAddressReadResponse =
  typeof StorefrontCounterpartyProfileAddressReadResponseSchema.Type;

export const StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema = Schema.Struct({
  defaults: StorefrontAddressDefaultsSchema,
});
export type StorefrontCounterpartyProfileAddressDefaultsReadResponse =
  typeof StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema.Type;

export const CounterpartyProfileChannelApi = HttpApi.make('CounterpartyProfileChannelApi').add(
  HttpApiGroup.make('counterparty-profile')
    .add(
      HttpApiEndpoint.get('read', '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId', {
        error: storefrontProblemSchemas,
        params: profileParams,
        success: storefrontVersionedReadSuccess(StorefrontCounterpartyProfileReadResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: counterparty,
            permission: `${CUSTOMER_CONTEXT}.customer-profile.read; Counterparty permission counterparty.profile.read on the named Counterparty`,
            purpose: 'The state of the Commerce purchasing profile of a Counterparty. No Party fact is published.',
            read: 'customer-profile-read',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get(
        'address.list',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          success: StorefrontCounterpartyProfileAddressListResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: counterparty,
            permission: `${CUSTOMER_CONTEXT}.saved-address.list and ${CUSTOMER_CONTEXT}.saved-address-list.personal.read; Counterparty permission counterparty.address_book.use on the named Counterparty`,
            purpose: 'The shared saved addresses of a Counterparty.',
            read: 'saved-address-list',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get(
        'address.read',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/addresses/:addressId',
        {
          error: storefrontProblemSchemas,
          params: addressParams,
          success: storefrontVersionedReadSuccess(StorefrontCounterpartyProfileAddressReadResponseSchema),
        },
      ).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: counterparty,
            permission: `${CUSTOMER_CONTEXT}.saved-address.read and ${CUSTOMER_CONTEXT}.saved-address-detail.personal.read; Counterparty permission counterparty.address_book.use on the named Counterparty`,
            purpose: 'One shared saved address of a Counterparty.',
            read: 'saved-address-detail',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get(
        'address-defaults.read',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/default-addresses',
        {
          error: storefrontProblemSchemas,
          params: profileParams,
          success: storefrontVersionedReadSuccess(StorefrontCounterpartyProfileAddressDefaultsReadResponseSchema),
        },
      ).annotateMerge(
        storefrontEndpoint(
          profileRead({
            audience: counterparty,
            permission: `${CUSTOMER_CONTEXT}.saved-address.defaults-read; Counterparty permission counterparty.address_book.use on the named Counterparty`,
            purpose: 'The default billing and delivery address of a Counterparty.',
            read: 'saved-address-defaults',
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
