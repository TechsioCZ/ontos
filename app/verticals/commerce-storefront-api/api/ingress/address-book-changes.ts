import type {
  AddressBookProfileView,
  PostalAddressView,
} from '@app/commerce-customer-context-contracts/retail-address-book';
import { savedAddressActionClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { RetailCustomerClientRequest } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontRetailAddressBookAddRequest,
  StorefrontRetailAddressBookSetDefaultRequest,
  StorefrontRetailAddressBookUpdateRequest,
} from '@app/commerce-storefront-api-contracts/retail-address-book';
import type { StorefrontRevision } from '@app/commerce-storefront-api-contracts/request-headers';
import { Effect } from 'effect';

import {
  answerChanged,
  answerCreated,
  answerRemoved,
  repeatOrForwardChange,
  requireExpectedRevision,
} from './change-semantics.ts';
import { projectAddress, projectDefaults, savedAddressRef } from './retail-projection.ts';
import type { AddressBookScope } from './retail-projection.ts';

/*
 * The saved address changes of the signed-in customer (#1423), for a Retail profile it is bound to or a Counterparty's
 * shared address book. Each is one owner Action, sent as that customer with the storefront's own idempotency key after
 * Customer Context answered that it holds no record of it under that key (`repeatOrForwardChange`). The owner payload
 * is a pure function of the public request, the `If-Match` revision and the verified context, so a repeated request
 * keeps its owner hash; the owner decides replay, conflict, Permission and revision.
 */

/** Why an owner records a change the storefront forwards for its signed-in customer; the client states no reason. */
export const CHANGE_REASON = 'storefront-customer-request';

export interface AddressSelectors {
  readonly addressId: string;
}
/** The path selectors of a change; a removal states nothing else. */
export interface Selected<Selectors> {
  readonly params: Selectors;
}
/** A change with a body. */
export interface Change<Selectors, Payload> extends Selected<Selectors> {
  readonly payload: Payload;
}

/** A change of a versioned resource, at the revision the storefront named in `If-Match`. */
type Versioned<Stated> = Stated & { readonly revision: StorefrontRevision };

/** A client states postal facts only: Party-backed addresses and sources are not part of the channel. */
const commerceOnly = (postalAddress: PostalAddressView) => ({ kind: 'COMMERCE_ONLY' as const, postalAddress });

/**
 * The owner payload of each of the seven changes of one kind of address book: a pure function of the public request
 * and the verified context, so a change and the lookup of its record state the same content.
 */
export const addressBookPayloads = <Selectors>(
  profileOf: (scope: AddressBookScope, params: Selectors) => AddressBookProfileView,
) => {
  const addition = (
    { params, payload }: Change<Selectors, StorefrontRetailAddressBookAddRequest>,
    scope: AddressBookScope,
  ) => {
    const { postalAddress, ...stated } = payload;
    return {
      ...stated,
      origin: commerceOnly(postalAddress),
      profile: profileOf(scope, params),
      reason: CHANGE_REASON,
    };
  };

  const update = (
    {
      params,
      payload,
      revision,
    }: Versioned<Change<Selectors & AddressSelectors, StorefrontRetailAddressBookUpdateRequest>>,
    scope: AddressBookScope,
  ) => {
    const { postalAddress, ...stated } = payload;
    const kept = {
      ...stated,
      expectedRevision: revision,
      profile: profileOf(scope, params),
      reason: CHANGE_REASON,
      savedAddressRef: savedAddressRef(scope, params.addressId),
    };
    return postalAddress === undefined ? kept : { ...kept, origin: commerceOnly(postalAddress) };
  };

  const remove = (
    { params, revision }: Versioned<Selected<Selectors & AddressSelectors>>,
    scope: AddressBookScope,
  ) => ({
    expectedRevision: revision,
    profile: profileOf(scope, params),
    reason: CHANGE_REASON,
    savedAddressRef: savedAddressRef(scope, params.addressId),
  });

  const defaultSelection = (
    { params, payload, revision }: Versioned<Change<Selectors, StorefrontRetailAddressBookSetDefaultRequest>>,
    scope: AddressBookScope,
  ) => ({
    expectedDefaultsRevision: revision,
    profile: profileOf(scope, params),
    reason: CHANGE_REASON,
    savedAddressRef: savedAddressRef(scope, payload.addressId),
  });

  const defaultClearance = ({ params, revision }: Versioned<Selected<Selectors>>, scope: AddressBookScope) => ({
    expectedDefaultsRevision: revision,
    profile: profileOf(scope, params),
    reason: CHANGE_REASON,
  });

  return { addition, defaultClearance, defaultSelection, remove, update };
};

type OwnerActions = Effect.Success<ReturnType<typeof savedAddressActionClient>>;

/** The owner Action of a change, as the customer, under the storefront's idempotency key. */
const ownerAction =
  <Answer, Failure, Requirements>(
    channel: StorefrontChangeChannelContext,
    send: (actions: OwnerActions) => Effect.Effect<Answer, Failure, Requirements>,
  ) =>
  (owner: RetailCustomerClientRequest) =>
    savedAddressActionClient(owner, channel.change.idempotencyKey).pipe(Effect.flatMap(send));

/** A change at the revision the storefront named in `If-Match`; without one it is refused with `428`. */
const versioned = <Stated extends Selected<unknown>>(change: Stated, channel: StorefrontChangeChannelContext) =>
  requireExpectedRevision(channel).pipe(Effect.map((revision) => ({ ...change, revision })));

/**
 * The seven changes of one kind of address book, whose owner profile the token and path selectors name. `addressPath`
 * is where the storefront reads one saved address of that book, for the `Location` of an addition.
 */
export const addressBookChanges = <Selectors>(
  profileOf: (scope: AddressBookScope, params: Selectors) => AddressBookProfileView,
  addressPath: (params: Selectors, addressId: string) => string,
) => {
  const owned = addressBookPayloads(profileOf);

  const add = Effect.fn('AddressBook.add')(function* addAddress(
    change: Change<Selectors, StorefrontRetailAddressBookAddRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.addition(change, channel);
    const { value } = yield* repeatOrForwardChange(channel, {
      lookup: { action: 'add-saved-address', payload },
      send: ownerAction(channel, (actions) => actions.addSavedAddressAction.execute({ payload })),
    });
    const address = projectAddress(value.address);
    return answerCreated(
      { address, outcome: value.outcome },
      { location: addressPath(change.params, address.addressId), revision: address.revision },
    );
  });

  const update = Effect.fn('AddressBook.update')(function* updateAddress(
    change: Change<Selectors & AddressSelectors, StorefrontRetailAddressBookUpdateRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.update(yield* versioned(change, channel), channel);
    const { value } = yield* repeatOrForwardChange(channel, {
      lookup: { action: 'update-saved-address', payload },
      send: ownerAction(channel, (actions) => actions.updateSavedAddressAction.execute({ payload })),
    });
    const address = projectAddress(value.address);
    return answerChanged({ address, clearedDefaults: value.clearedDefaults, outcome: value.outcome }, address.revision);
  });

  /** An address the owner reports already removed answers the same, so a repeat never reads as a failure. */
  const remove = Effect.fn('AddressBook.remove')(function* removeAddress(
    change: Selected<Selectors & AddressSelectors>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.remove(yield* versioned(change, channel), channel);
    yield* repeatOrForwardChange(channel, {
      lookup: { action: 'remove-saved-address', payload },
      send: ownerAction(channel, (actions) => actions.removeSavedAddressAction.execute({ payload })),
    });
    return yield* answerRemoved;
  });

  const setDefaultBilling = Effect.fn('AddressBook.setDefaultBilling')(function* setBilling(
    change: Change<Selectors, StorefrontRetailAddressBookSetDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultSelection(yield* versioned(change, channel), channel);
    const { value } = yield* repeatOrForwardChange(channel, {
      lookup: { action: 'set-default-billing-address', payload },
      send: ownerAction(channel, (actions) => actions.setDefaultBillingAddressAction.execute({ payload })),
    });
    const defaults = projectDefaults(value.defaults);
    return answerChanged({ defaults, outcome: value.outcome }, defaults.revision);
  });

  const setDefaultDelivery = Effect.fn('AddressBook.setDefaultDelivery')(function* setDelivery(
    change: Change<Selectors, StorefrontRetailAddressBookSetDefaultRequest>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultSelection(yield* versioned(change, channel), channel);
    const { value } = yield* repeatOrForwardChange(channel, {
      lookup: { action: 'set-default-delivery-destination', payload },
      send: ownerAction(channel, (actions) => actions.setDefaultDeliveryDestinationAction.execute({ payload })),
    });
    const defaults = projectDefaults(value.defaults);
    return answerChanged({ defaults, outcome: value.outcome }, defaults.revision);
  });

  /** A default the owner reports already clear answers the same, so a repeat never reads as a failure. */
  const clearDefaultBilling = Effect.fn('AddressBook.clearDefaultBilling')(function* clearBilling(
    change: Selected<Selectors>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultClearance(yield* versioned(change, channel), channel);
    yield* repeatOrForwardChange(channel, {
      lookup: { action: 'clear-default-billing-address', payload },
      send: ownerAction(channel, (actions) => actions.clearDefaultBillingAddressAction.execute({ payload })),
    });
    return yield* answerRemoved;
  });

  const clearDefaultDelivery = Effect.fn('AddressBook.clearDefaultDelivery')(function* clearDelivery(
    change: Selected<Selectors>,
    channel: StorefrontChangeChannelContext,
  ) {
    const payload = owned.defaultClearance(yield* versioned(change, channel), channel);
    yield* repeatOrForwardChange(channel, {
      lookup: { action: 'clear-default-delivery-destination', payload },
      send: ownerAction(channel, (actions) => actions.clearDefaultDeliveryDestinationAction.execute({ payload })),
    });
    return yield* answerRemoved;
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
