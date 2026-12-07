import type { CustomerChangeLookup } from '@app/commerce-customer-context-contracts/customer-change-commits';
import { customerChangeCommitClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { AddressBookProfileView } from '@app/commerce-customer-context-contracts/retail-address-book';
import type {
  StorefrontChangeChannelContext,
  StorefrontCustomerChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontChangeResolutionResponse } from '@app/commerce-storefront-api-contracts/change-resolution';
import type { StorefrontCounterpartyChangeResolutionProfileRequest } from '@app/commerce-storefront-api-contracts/counterparty-change-resolution';
import { Effect, Match, Predicate } from 'effect';

import { addressBookPayloads } from './address-book-changes.ts';
import { callCustomerOwner, callStorefrontOwner } from './channel-gateway.ts';
import { mapChangeRecordFailure } from './owner-outcome-mapping.ts';
import type { ChangeRecord } from './owner-outcome-mapping.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import type { AddressBookScope } from './retail-projection.ts';

/*
 * Asking a change's owner what happened to it (#1423). The owner payload is built by the same pure function as the
 * change itself, so the owner computes the hash it recorded. One read, no Action, no retry.
 *
 * Which mechanism answers a repeated change (ADR-0037 decision 4):
 * - The nine saved address and Counterparty access Actions: Customer Context's `customer-change-commit` Read, asked
 *   before the Action (`customerChangeRecord`, then `repeatOrForwardChange` in change-semantics.ts).
 * - Counterparty invitations (create, revoke, resend, claim) and the Retail payment-term preference (Customer Context)
 *   and consent self-service (Privacy): no lookup covers them, so the owner Action's own idempotency answers the
 *   repeat (`forwardOwnerIdempotentChange` in change-semantics.ts).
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

/** The owner's not-found: nothing is recorded for this key and content, so the change may be sent. */
const isUnrecorded = <Failure>(failure: Failure) => Predicate.isTagged(failure, 'CustomerChangeCommitNotFoundProblem');

/**
 * What Customer Context recorded for this change under the storefront's key, asked as the customer before the change
 * is sent. A record the owner could not answer is refused, never taken for an unrecorded change.
 */
export const customerChangeRecord = Effect.fn('ChangeResolution.record')(function* recordOfCustomerChange(
  channel: StorefrontChangeChannelContext,
  lookup: CustomerChangeLookup,
) {
  const owner = yield* retailOwnerRequest(channel);
  const payload = { change: lookup, idempotencyKey: channel.change.idempotencyKey };
  return yield* callStorefrontOwner(
    channel,
    customerChangeCommitClient(owner).pipe(
      Effect.flatMap((client) => client.customerChangeCommit.execute({ payload })),
      Effect.map(({ state }): ChangeRecord => state),
      Effect.catchIf(isUnrecorded, () => Effect.succeed<ChangeRecord>('UNRECORDED')),
    ),
    mapChangeRecordFailure,
  );
});
