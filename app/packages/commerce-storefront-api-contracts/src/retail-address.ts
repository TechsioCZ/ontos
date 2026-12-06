/**
 * The public Retail address book facts a storefront receives: the fields a customer sees about its own addresses.
 * Party and contact point references, source revisions, lifecycle and evidence are never published.
 */
import { Schema } from 'effect';

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
/** A public identifier is a selector the owner checks; it grants nothing. */
export const StorefrontSelectorSchema = Schema.String.check(Schema.isUUID());

/** The public identifier of a saved address: a selector the owner checks. */
export const StorefrontAddressIdSchema = Schema.toEncoded(
  StorefrontSelectorSchema.pipe(Schema.brand('StorefrontAddressId')),
);
export const StorefrontAddressLabelSchema = text;
export const StorefrontAddressRevisionSchema = revision;
export const StorefrontDefaultsRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const StorefrontPostalAddressSchema = Schema.Struct({
  addressLine1: text,
  addressLine2: Schema.optionalKey(text),
  city: text,
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: text,
  region: Schema.optionalKey(text),
});

export type StorefrontPostalAddress = typeof StorefrontPostalAddressSchema.Type;

export const StorefrontAddressPurposeSchema = Schema.Literals(['BILLING', 'DELIVERY']);
export const StorefrontAddressPurposesSchema = Schema.Array(StorefrontAddressPurposeSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
  Schema.makeFilter((purposes) =>
    new Set(purposes).size === purposes.length ? undefined : 'Address purposes must be unique',
  ),
);

export const StorefrontAddressSchema = Schema.Struct({
  addressId: StorefrontAddressIdSchema,
  label: Schema.optionalKey(text),
  postalAddress: Schema.optionalKey(StorefrontPostalAddressSchema),
  purposes: StorefrontAddressPurposesSchema,
  revision,
  source: Schema.Literals(['COMMERCE', 'PARTY']),
});
export type StorefrontAddress = typeof StorefrontAddressSchema.Type;

export const StorefrontAddressDefaultsSchema = Schema.Struct({
  billingAddressId: Schema.optionalKey(StorefrontAddressIdSchema),
  deliveryAddressId: Schema.optionalKey(StorefrontAddressIdSchema),
  revision: StorefrontDefaultsRevisionSchema,
});
export type StorefrontAddressDefaults = typeof StorefrontAddressDefaultsSchema.Type;
