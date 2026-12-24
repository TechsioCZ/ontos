import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';
import { Schema } from 'effect';

import { CounterpartyPurchasingProfileViewRefSchema } from '../counterparty-refs.ts';
import { RetailCustomerProfileViewRefSchema } from './customer-profile-ref.ts';

/**
 * A line of an address, without the whitespace a client pads it with: padded or not it is one address, and storage
 * refuses a padded line. A line that is only whitespace is refused like an empty one.
 */
const AddressLine = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const CountryCode = Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u));

export const AddressBookProfileSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('RETAIL'), profileRef: RetailCustomerProfileViewRefSchema }),
  Schema.Struct({
    counterpartyRef: CounterpartyRefSchema,
    kind: Schema.Literal('COUNTERPARTY'),
    profileRef: CounterpartyPurchasingProfileViewRefSchema,
  }).check(
    Schema.makeFilter(({ counterpartyRef, profileRef }) =>
      counterpartyRef.tenantId === profileRef.tenantId
        ? undefined
        : 'The Counterparty and purchasing profile must belong to the same Tenant',
    ),
  ),
]);
export type AddressBookProfile = typeof AddressBookProfileSchema.Type;

export const PostalAddressSchema = Schema.Struct({
  addressLine1: AddressLine,
  addressLine2: Schema.optional(AddressLine),
  city: AddressLine,
  countryCode: CountryCode,
  postalCode: AddressLine,
  region: Schema.optional(AddressLine),
});
export type PostalAddress = typeof PostalAddressSchema.Type;

/** Who receives at an address. A phone number is written as a Party phone contact writes it. */
export const SavedAddressRecipientNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200));
export const SavedAddressCompanyNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200));
export const SavedAddressPhoneSchema = Schema.Trim.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(100),
  Schema.isPattern(/^\+?[()0-9 .-]+$/u),
);

export const SavedAddressPurposeSchema = Schema.Literals(['BILLING', 'DELIVERY']);
export type SavedAddressPurpose = typeof SavedAddressPurposeSchema.Type;
export const SavedAddressPurposesSchema = Schema.Array(SavedAddressPurposeSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
  Schema.makeFilter((purposes) =>
    new Set(purposes).size === purposes.length ? undefined : 'Address purposes must be unique',
  ),
);
