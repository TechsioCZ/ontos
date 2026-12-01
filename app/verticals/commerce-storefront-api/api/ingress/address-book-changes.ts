import type {
  AddressBookProfileView,
  PostalAddressView,
} from '@app/commerce-customer-context-contracts/retail-address-book';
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
import { projectAddress, projectDefaults, savedAddressRef } from './retail-projection.ts';
import type { AddressBookScope } from './retail-projection.ts';

/*
 * The saved address changes of the signed-in customer (#1423), for a Retail profile it is bound to or a Counterparty's
 * shared address book. Each is one owner Action sent once as that customer with the storefront's own idempotency key.
 * The owner payload is a pure function of the public request and the verified context, so a repeated request keeps its
 * owner hash; the owner decides replay, conflict, Permission and revision.
 */

/** Why an owner records a change the storefront forwards for its signed-in customer; the client states no reason. */
export const CHANGE_REASON = 'storefront-customer-request';

export interface AddressSelectors {
  readonly addressId: string;
}
export interface Change<Selectors, Payload> {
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

/**
 * The owner payload of each of the seven changes of one kind of address book: a pure function of the public request
 * and the verified context, so a change and a later question about it state the same content.
 */
export const addressBookPayloads = <Selectors>(
  profileOf: (scope: AddressBookScope, params: Selectors) => AddressBookProfileView,
) => {
  const add = (
    { params, payload }: Change<Selectors, StorefrontRetailAddressBookAddRequest>,
    channel: StorefrontChangeChannelContext,
  ) => {
    const { postalAddress, ...stated } = payload;
    return {
      ...stated,
      origin: commerceOnly(postalAddress),
      profile: profileOf(channel, params),
      reason: CHANGE_REASON,
    };
  };

  const update = (
    { params, payload }: Change<Selectors & AddressSelectors, StorefrontRetailAddressBookUpdateRequest>,
    channel: StorefrontChangeChannelContext,
  ) => {
    const { postalAddress, ...stated } = payload;
    const kept = {
      ...stated,
      profile: profileOf(channel, params),
      reason: CHANGE_REASON,
      savedAddressRef: savedAddressRef(channel, params.addressId),
    };
    return postalAddress === undefined ? kept : { ...kept, origin: commerceOnly(postalAddress) };
  };

  const remove = (
    { params, payload }: Change<Selectors & AddressSelectors, StorefrontRetailAddressBookRemoveRequest>,
    channel: StorefrontChangeChannelContext,
  ) => ({
    ...payload,
    profile: profileOf(channel, params),
    reason: CHANGE_REASON,
    savedAddressRef: savedAddressRef(channel, params.addressId),
  });

  const defaultSelection = (
    { params, payload }: Change<Selectors, StorefrontRetailAddressBookSetDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) => ({
    expectedDefaultsRevision: payload.expectedDefaultsRevision,
    profile: profileOf(channel, params),
    reason: CHANGE_REASON,
    savedAddressRef: savedAddressRef(channel, payload.addressId),
  });

  const defaultClearance = (
    { params, payload }: Change<Selectors, StorefrontRetailAddressBookClearDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) => ({ ...payload, profile: profileOf(channel, params), reason: CHANGE_REASON });

  return { add, defaultClearance, defaultSelection, remove, update };
};

/** The seven changes of one kind of address book, whose owner profile the token and path selectors name. */
export const addressBookChanges = <Selectors>(
  profileOf: (scope: AddressBookScope, params: Selectors) => AddressBookProfileView,
) => {
  const owned = addressBookPayloads(profileOf);

  const add = Effect.fn('AddressBook.add')(function* addAddress(
    change: Change<Selectors, StorefrontRetailAddressBookAddRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.add(change, channel);
    const { address, outcome } = yield* forward(channel, (actions) =>
      actions.addSavedAddressAction.execute({ payload }),
    );
    return { address: projectAddress(address), outcome };
  });

  const update = Effect.fn('AddressBook.update')(function* updateAddress(
    change: Change<Selectors & AddressSelectors, StorefrontRetailAddressBookUpdateRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.update(change, channel);
    const { address, clearedDefaults, outcome } = yield* forward(channel, (actions) =>
      actions.updateSavedAddressAction.execute({ payload }),
    );
    return { address: projectAddress(address), clearedDefaults, outcome };
  });

  const remove = Effect.fn('AddressBook.remove')(function* removeAddress(
    change: Change<Selectors & AddressSelectors, StorefrontRetailAddressBookRemoveRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.remove(change, channel);
    const { address, clearedDefaults, outcome } = yield* forward(channel, (actions) =>
      actions.removeSavedAddressAction.execute({ payload }),
    );
    return { address: projectAddress(address), clearedDefaults, outcome };
  });

  const setDefaultBilling = Effect.fn('AddressBook.setDefaultBilling')(function* setBilling(
    change: Change<Selectors, StorefrontRetailAddressBookSetDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultSelection(change, channel);
    const { defaults, outcome } = yield* forward(channel, (actions) =>
      actions.setDefaultBillingAddressAction.execute({ payload }),
    );
    return { defaults: projectDefaults(defaults), outcome };
  });

  const setDefaultDelivery = Effect.fn('AddressBook.setDefaultDelivery')(function* setDelivery(
    change: Change<Selectors, StorefrontRetailAddressBookSetDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultSelection(change, channel);
    const { defaults, outcome } = yield* forward(channel, (actions) =>
      actions.setDefaultDeliveryDestinationAction.execute({ payload }),
    );
    return { defaults: projectDefaults(defaults), outcome };
  });

  const clearDefaultBilling = Effect.fn('AddressBook.clearDefaultBilling')(function* clearBilling(
    change: Change<Selectors, StorefrontRetailAddressBookClearDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultClearance(change, channel);
    const { defaults, outcome } = yield* forward(channel, (actions) =>
      actions.clearDefaultBillingAddressAction.execute({ payload }),
    );
    return { defaults: projectDefaults(defaults), outcome };
  });

  const clearDefaultDelivery = Effect.fn('AddressBook.clearDefaultDelivery')(function* clearDelivery(
    change: Change<Selectors, StorefrontRetailAddressBookClearDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultClearance(change, channel);
    const { defaults, outcome } = yield* forward(channel, (actions) =>
      actions.clearDefaultDeliveryDestinationAction.execute({ payload }),
    );
    return { defaults: projectDefaults(defaults), outcome };
  });

  return {
    add,
    clearDefaultBilling,
    clearDefaultDelivery,
    remove,
    setDefaultBilling,
    setDefaultDelivery,
    update,
  };
};
