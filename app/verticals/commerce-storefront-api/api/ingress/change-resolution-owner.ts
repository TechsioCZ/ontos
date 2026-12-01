import type { CustomerChangeLookup } from '@app/commerce-customer-context-contracts/customer-change-commits';
import { customerChangeCommitClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { AddressBookProfileView } from '@app/commerce-customer-context-contracts/retail-address-book';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontChangeResolutionResponse } from '@app/commerce-storefront-api-contracts/change-resolution';
import type { StorefrontCounterpartyChangeResolutionProfileRequest } from '@app/commerce-storefront-api-contracts/counterparty-change-resolution';
import type { OwnChangeLookup } from '@app/privacy-contracts/own-consent';
import { ownChangeCommitClient } from '@app/privacy-contracts/own-consent/client';
import { Effect, Match } from 'effect';

import { addressBookPayloads } from './address-book-changes.ts';
import { callCustomerOwner } from './channel-gateway.ts';
import { customerOwnerRequest, retailOwnerRequest } from './retail-owner.ts';
import type { AddressBookScope } from './retail-projection.ts';

/*
 * Asking a change's owner what happened to it (#1423). The owner payload is built by the same pure function as the
 * change itself, so the owner computes the hash it recorded. One read, no Action, no retry.
 */

type AddressChange = StorefrontCounterpartyChangeResolutionProfileRequest['change'];

/** The saved address change as its owner was sent it. */
export const addressChangeLookup = <Selectors>(
  profileOf: (scope: AddressBookScope, params: Selectors) => AddressBookProfileView,
  scope: AddressBookScope,
  params: Selectors,
  change: AddressChange,
): CustomerChangeLookup => {
  const owned = addressBookPayloads(profileOf);
  return Match.value(change).pipe(
    Match.discriminatorsExhaustive('operation')({
      add: ({ request }): CustomerChangeLookup => ({
        action: 'add-saved-address',
        payload: owned.addition({ params, payload: request }, scope),
      }),
      'clear-default-billing': ({ request }): CustomerChangeLookup => ({
        action: 'clear-default-billing-address',
        payload: owned.defaultClearance({ params, payload: request }, scope),
      }),
      'clear-default-delivery': ({ request }): CustomerChangeLookup => ({
        action: 'clear-default-delivery-destination',
        payload: owned.defaultClearance({ params, payload: request }, scope),
      }),
      remove: ({ addressId, request }): CustomerChangeLookup => ({
        action: 'remove-saved-address',
        payload: owned.remove({ params: { ...params, addressId }, payload: request }, scope),
      }),
      'set-default-billing': ({ request }): CustomerChangeLookup => ({
        action: 'set-default-billing-address',
        payload: owned.defaultSelection({ params, payload: request }, scope),
      }),
      'set-default-delivery': ({ request }): CustomerChangeLookup => ({
        action: 'set-default-delivery-destination',
        payload: owned.defaultSelection({ params, payload: request }, scope),
      }),
      update: ({ addressId, request }): CustomerChangeLookup => ({
        action: 'update-saved-address',
        payload: owned.update({ params: { ...params, addressId }, payload: request }, scope),
      }),
    }),
  );
};

/** Only an open change may be sent again; a committed or refused one never. */
const answer = ({
  invocationId,
  state,
}: {
  readonly invocationId?: string;
  readonly state: StorefrontChangeResolutionResponse['state'];
}): StorefrontChangeResolutionResponse => ({
  ...(invocationId !== undefined && { invocationId }),
  retryCommand: state === 'OPEN',
  state,
});

export const askCustomerContext = Effect.fn('ChangeResolution.customerContext')(function* askCustomerContextOwner(
  channel: StorefrontCustomerChannelContext,
  idempotencyKey: string,
  lookup: CustomerChangeLookup,
) {
  const owner = yield* retailOwnerRequest(channel);
  const commit = yield* callCustomerOwner(
    channel,
    customerChangeCommitClient(owner).pipe(
      Effect.flatMap((client) => client.customerChangeCommit.execute({ payload: { change: lookup, idempotencyKey } })),
    ),
  );
  return answer(commit);
});

export const askPrivacy = Effect.fn('ChangeResolution.privacy')(function* askPrivacyOwner(
  channel: StorefrontCustomerChannelContext,
  idempotencyKey: string,
  lookup: OwnChangeLookup,
) {
  const owner = yield* customerOwnerRequest(channel, 'privacy');
  const commit = yield* callCustomerOwner(
    channel,
    ownChangeCommitClient(owner).pipe(
      Effect.flatMap((client) => client.ownChangeCommit.execute({ payload: { change: lookup, idempotencyKey } })),
    ),
  );
  return answer(commit);
});
