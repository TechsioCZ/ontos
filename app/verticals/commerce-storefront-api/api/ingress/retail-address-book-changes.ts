import type { PostalAddressView } from '@app/commerce-customer-context-contracts/retail-address-book';
import { savedAddressActionClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontRetailAddressBookAddRequest,
  StorefrontRetailAddressBookClearDefaultRequest,
  StorefrontRetailAddressBookRemoveRequest,
  StorefrontRetailAddressBookSetDefaultRequest,
  StorefrontRetailAddressBookUpdateRequest,
} from '@app/commerce-storefront-api-contracts/retail-address-book';
import { Effect } from 'effect';

import { forwardCustomerChange } from './channel-gateway.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { projectAddress, projectDefaults, retailAddressBookProfile, savedAddressRef } from './retail-projection.ts';

/*
 * The saved address changes of the signed-in customer (#1423). Each is one owner Action sent once as that customer with
 * the storefront's own idempotency key. The owner payload is a pure function of the public request and the verified
 * context, so a repeated request keeps its owner hash; the owner decides replay, conflict, Permission and revision.
 */

/** Why the owner records the change; the client states no reason. */
const REASON = 'storefront-customer-request';

interface ProfileSelectors {
  readonly profileId: string;
}
interface AddressSelectors extends ProfileSelectors {
  readonly addressId: string;
}
interface Change<Selectors, Payload> {
  readonly params: Selectors;
  readonly payload: Payload;
}

type OwnerActions = Effect.Success<ReturnType<typeof savedAddressActionClient>>;

const forward = Effect.fnUntraced(function* forwardAddressChange<Answer, Failure, Requirements>(
  channel: StorefrontChangeChannelContext,
  send: (actions: OwnerActions) => Effect.Effect<Answer, Failure, Requirements>,
) {
  const owner = yield* retailOwnerRequest(channel);
  return yield* forwardCustomerChange(
    channel,
    savedAddressActionClient(owner, channel.change.idempotencyKey).pipe(Effect.flatMap(send)),
  );
});

/** A client states postal facts only: Party-backed addresses and sources are not part of the channel. */
const commerceOnly = (postalAddress: PostalAddressView) => ({ kind: 'COMMERCE_ONLY' as const, postalAddress });

export const addRetailAddress = Effect.fn('RetailAddressBook.add')(function* addAddress(
  { params, payload }: Change<ProfileSelectors, StorefrontRetailAddressBookAddRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const { postalAddress, ...stated } = payload;
  const owned = {
    ...stated,
    origin: commerceOnly(postalAddress),
    profile: retailAddressBookProfile(channel, params.profileId),
    reason: REASON,
  };
  const { address, outcome } = yield* forward(channel, (actions) =>
    actions.addSavedAddressAction.execute({ payload: owned }),
  );
  return { address: projectAddress(address), outcome };
});

export const updateRetailAddress = Effect.fn('RetailAddressBook.update')(function* updateAddress(
  { params, payload }: Change<AddressSelectors, StorefrontRetailAddressBookUpdateRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const { postalAddress, ...stated } = payload;
  const kept = {
    ...stated,
    profile: retailAddressBookProfile(channel, params.profileId),
    reason: REASON,
    savedAddressRef: savedAddressRef(channel, params.addressId),
  };
  const owned = postalAddress === undefined ? kept : { ...kept, origin: commerceOnly(postalAddress) };
  const { address, clearedDefaults, outcome } = yield* forward(channel, (actions) =>
    actions.updateSavedAddressAction.execute({ payload: owned }),
  );
  return { address: projectAddress(address), clearedDefaults, outcome };
});

export const removeRetailAddress = Effect.fn('RetailAddressBook.remove')(function* removeAddress(
  { params, payload }: Change<AddressSelectors, StorefrontRetailAddressBookRemoveRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const owned = {
    ...payload,
    profile: retailAddressBookProfile(channel, params.profileId),
    reason: REASON,
    savedAddressRef: savedAddressRef(channel, params.addressId),
  };
  const { address, clearedDefaults, outcome } = yield* forward(channel, (actions) =>
    actions.removeSavedAddressAction.execute({ payload: owned }),
  );
  return { address: projectAddress(address), clearedDefaults, outcome };
});

const defaultSelection = (
  channel: StorefrontChangeChannelContext,
  { params, payload }: Change<ProfileSelectors, StorefrontRetailAddressBookSetDefaultRequest>,
) => ({
  expectedDefaultsRevision: payload.expectedDefaultsRevision,
  profile: retailAddressBookProfile(channel, params.profileId),
  reason: REASON,
  savedAddressRef: savedAddressRef(channel, payload.addressId),
});

const defaultClearance = (
  channel: StorefrontChangeChannelContext,
  { params, payload }: Change<ProfileSelectors, StorefrontRetailAddressBookClearDefaultRequest>,
) => ({ ...payload, profile: retailAddressBookProfile(channel, params.profileId), reason: REASON });

export const setRetailBillingDefault = Effect.fn('RetailAddressBook.setDefaultBilling')(function* setBilling(
  change: Change<ProfileSelectors, StorefrontRetailAddressBookSetDefaultRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const payload = defaultSelection(channel, change);
  const { defaults, outcome } = yield* forward(channel, (actions) =>
    actions.setDefaultBillingAddressAction.execute({ payload }),
  );
  return { defaults: projectDefaults(defaults), outcome };
});

export const setRetailDeliveryDefault = Effect.fn('RetailAddressBook.setDefaultDelivery')(function* setDelivery(
  change: Change<ProfileSelectors, StorefrontRetailAddressBookSetDefaultRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const payload = defaultSelection(channel, change);
  const { defaults, outcome } = yield* forward(channel, (actions) =>
    actions.setDefaultDeliveryDestinationAction.execute({ payload }),
  );
  return { defaults: projectDefaults(defaults), outcome };
});

export const clearRetailBillingDefault = Effect.fn('RetailAddressBook.clearDefaultBilling')(function* clearBilling(
  change: Change<ProfileSelectors, StorefrontRetailAddressBookClearDefaultRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const payload = defaultClearance(channel, change);
  const { defaults, outcome } = yield* forward(channel, (actions) =>
    actions.clearDefaultBillingAddressAction.execute({ payload }),
  );
  return { defaults: projectDefaults(defaults), outcome };
});

export const clearRetailDeliveryDefault = Effect.fn('RetailAddressBook.clearDefaultDelivery')(function* clearDelivery(
  change: Change<ProfileSelectors, StorefrontRetailAddressBookClearDefaultRequest>,
  channel: StorefrontChangeChannelContext,
) {
  const payload = defaultClearance(channel, change);
  const { defaults, outcome } = yield* forward(channel, (actions) =>
    actions.clearDefaultDeliveryDestinationAction.execute({ payload }),
  );
  return { defaults: projectDefaults(defaults), outcome };
});
