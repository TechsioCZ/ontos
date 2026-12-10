import type { AddressBookProfileView } from '@app/commerce-customer-context-contracts/retail-address-book';
import { savedAddressReadClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect } from 'effect';

import { answerVersionedRead } from './change-semantics.ts';
import { callCustomerOwner } from './channel-gateway.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { projectAddress, projectDefaults, savedAddressRef } from './retail-projection.ts';
import type { AddressBookScope } from './retail-projection.ts';

/*
 * The saved address reads of one kind of address book. Each is one owner call as the proven customer, who states only
 * path selectors; Customer Context checks the customer's Current right to the named profile. One address and the
 * defaults answer their revision as `ETag`, which a later change names in `If-Match`.
 */
export const addressBookReads = <Selectors>(
  profileOf: (scope: AddressBookScope, params: Selectors) => AddressBookProfileView,
) => {
  const list = Effect.fn('AddressBook.list')(function* listAddresses(
    { params }: { readonly params: Selectors },
    channel: StorefrontCustomerChannelContext,
  ) {
    const owner = yield* retailOwnerRequest(channel);
    const payload = { profile: profileOf(channel, params) };
    const { addresses } = yield* callCustomerOwner(
      channel,
      savedAddressReadClient(owner).pipe(Effect.flatMap((client) => client.savedAddressList.execute({ payload }))),
    );
    return { addresses: addresses.map(projectAddress) };
  });

  const read = Effect.fn('AddressBook.read')(function* readAddress(
    { params }: { readonly params: Selectors & { readonly addressId: string } },
    channel: StorefrontCustomerChannelContext,
  ) {
    const owner = yield* retailOwnerRequest(channel);
    const payload = {
      profile: profileOf(channel, params),
      savedAddressRef: savedAddressRef(channel, params.addressId),
    };
    const { address } = yield* callCustomerOwner(
      channel,
      savedAddressReadClient(owner).pipe(Effect.flatMap((client) => client.savedAddressDetail.execute({ payload }))),
    );
    const projected = projectAddress(address);
    return answerVersionedRead({ address: projected }, projected.revision);
  });

  const readDefaults = Effect.fn('AddressBook.defaults')(function* readAddressDefaults(
    { params }: { readonly params: Selectors },
    channel: StorefrontCustomerChannelContext,
  ) {
    const owner = yield* retailOwnerRequest(channel);
    const payload = { profile: profileOf(channel, params) };
    const { defaults } = yield* callCustomerOwner(
      channel,
      savedAddressReadClient(owner).pipe(Effect.flatMap((client) => client.savedAddressDefaults.execute({ payload }))),
    );
    const projected = projectDefaults(defaults);
    return answerVersionedRead({ defaults: projected }, projected.revision);
  });

  return { list, read, readDefaults };
};
