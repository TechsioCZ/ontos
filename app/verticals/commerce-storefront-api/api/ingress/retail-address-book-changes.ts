import { addressBookChanges } from './address-book-changes.ts';
import { storefrontLocation } from './change-semantics.ts';
import { retailAddressBookProfile } from './retail-projection.ts';
import type { AddressBookScope } from './retail-projection.ts';

/** The saved address changes of the Retail profile the signed-in customer is bound to. */
export const {
  add: addRetailAddress,
  clearDefaultBilling: clearRetailBillingDefault,
  clearDefaultDelivery: clearRetailDeliveryDefault,
  remove: removeRetailAddress,
  setDefaultBilling: setRetailBillingDefault,
  setDefaultDelivery: setRetailDeliveryDefault,
  update: updateRetailAddress,
} = addressBookChanges(
  (scope: AddressBookScope, { profileId }: { readonly profileId: string }) =>
    retailAddressBookProfile(scope, profileId),
  ({ profileId }, addressId) =>
    storefrontLocation(`/storefront/v1/retail-profiles/${profileId}/addresses/${addressId}`),
);
