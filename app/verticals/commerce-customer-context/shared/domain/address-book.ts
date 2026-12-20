import {
  AddressBookProfileSchema,
  PostalAddressSchema,
  SavedAddressCompanyNameSchema,
  SavedAddressPhoneSchema,
  SavedAddressPurposesSchema,
  SavedAddressRecipientNameSchema,
} from '@app/commerce-customer-context-contracts/domain/saved-address-fields';
import type { SavedAddressPurpose } from '@app/commerce-customer-context-contracts/domain/saved-address-fields';
import { Schema } from 'effect';
import { PartyContactPointRefSchema } from '@app/party-registry/resources/party-contact-point';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { SavedAddressRefSchema } from '../resources/saved-address.ts';

const NonEmptyText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export {
  AddressBookProfileSchema,
  PostalAddressSchema,
  SavedAddressCompanyNameSchema,
  SavedAddressPhoneSchema,
  SavedAddressPurposeSchema,
  SavedAddressPurposesSchema,
  SavedAddressRecipientNameSchema,
} from '@app/commerce-customer-context-contracts/domain/saved-address-fields';
export type {
  AddressBookProfile,
  PostalAddress,
  SavedAddressPurpose,
} from '@app/commerce-customer-context-contracts/domain/saved-address-fields';

export const SavedAddressOriginSchema = Schema.Union([
  Schema.Struct({
    contactPointRef: PartyContactPointRefSchema,
    kind: Schema.Literal('PARTY_BACKED'),
    partyRef: PartyRefSchema,
    sourceRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }).check(
    Schema.makeFilter(({ contactPointRef, partyRef }) =>
      contactPointRef.tenantId === partyRef.tenantId
        ? undefined
        : 'The Party and Contact Point must belong to the same Tenant',
    ),
  ),
  Schema.Struct({ kind: Schema.Literal('COMMERCE_ONLY'), postalAddress: Schema.optional(PostalAddressSchema) }),
]);
export type SavedAddressOrigin = typeof SavedAddressOriginSchema.Type;

/**
 * The Commerce-only postal address is optional on the decoded model so a read that withholds the
 * `personal_data` field group can project it out of its own result without the payload failing to
 * re-encode (O17, O58, O74). A command that writes one still states it: the address Actions require
 * it through their payload filters, and persistence cannot build a Commerce-only origin without it.
 */

export const SavedAddressSchema = Schema.Struct({
  companyName: Schema.optional(SavedAddressCompanyNameSchema),
  label: Schema.optional(NonEmptyText),
  lifecycle: Schema.Literals(['ACTIVE', 'REMOVED']),
  origin: SavedAddressOriginSchema,
  phone: Schema.optional(SavedAddressPhoneSchema),
  profile: AddressBookProfileSchema,
  purposes: SavedAddressPurposesSchema,
  recipientName: Schema.optional(SavedAddressRecipientNameSchema),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  savedAddressRef: SavedAddressRefSchema,
}).check(
  Schema.makeFilter(({ origin, profile, savedAddressRef }) => {
    const { tenantId } = profile.profileRef;
    const sourceMatches =
      origin.kind === 'COMMERCE_ONLY' ||
      (origin.partyRef.tenantId === tenantId && origin.contactPointRef.tenantId === tenantId);
    return savedAddressRef.tenantId === tenantId && sourceMatches
      ? undefined
      : 'A Saved Address and every nested reference must belong to its profile Tenant';
  }),
);
export type SavedAddress = typeof SavedAddressSchema.Type;
export const ActiveSavedAddressSchema = SavedAddressSchema.check(
  Schema.makeFilter(({ lifecycle }) =>
    lifecycle === 'ACTIVE' ? undefined : 'Ordinary address-book reads expose only active entries',
  ),
);

export const SavedAddressDefaultsSchema = Schema.Struct({
  billing: Schema.optional(SavedAddressRefSchema),
  delivery: Schema.optional(SavedAddressRefSchema),
  profile: AddressBookProfileSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(
  Schema.makeFilter(({ billing, delivery, profile }) => {
    const { tenantId } = profile.profileRef;
    return (billing === undefined || billing.tenantId === tenantId) &&
      (delivery === undefined || delivery.tenantId === tenantId)
      ? undefined
      : 'Address defaults and profile must belong to the same Tenant';
  }),
);
export type SavedAddressDefaults = typeof SavedAddressDefaultsSchema.Type;

export const isAddressEligibleFor = (address: SavedAddress, purpose: SavedAddressPurpose) =>
  address.lifecycle === 'ACTIVE' && address.purposes.includes(purpose);

const reconcileDefault = (
  current: SavedAddressDefaults['billing'],
  address: SavedAddress,
  purpose: SavedAddressPurpose,
): SavedAddressDefaults['billing'] =>
  current?.resourceId === address.savedAddressRef.resourceId && !isAddressEligibleFor(address, purpose)
    ? undefined
    : current;

export const reconcileDefaults = (defaults: SavedAddressDefaults, address: SavedAddress): SavedAddressDefaults => {
  const billing = reconcileDefault(defaults.billing, address, 'BILLING');
  const delivery = reconcileDefault(defaults.delivery, address, 'DELIVERY');
  const reconciledDefaults = {};
  if (billing !== undefined) {
    Object.assign(reconciledDefaults, { billing });
  }
  if (delivery !== undefined) {
    Object.assign(reconciledDefaults, { delivery });
  }
  return Object.assign(reconciledDefaults, {
    profile: defaults.profile,
    revision: defaults.revision + 1,
  });
};
