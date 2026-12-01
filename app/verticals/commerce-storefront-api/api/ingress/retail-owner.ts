import type { RetailCustomerClientRequest } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect } from 'effect';

/** The one owner of the current-user, profile, address book and Counterparty access routes. */
const OWNER_AUDIENCE = 'commerce-customer-context';

/** The transport of one customer call: a fresh single-use customer credential and the owner's admitted base URL. */
export const customerOwnerRequest = Effect.fn('RetailOwner.request')(function* ownerRequest(
  channel: StorefrontCustomerChannelContext,
  audience: string,
) {
  const delegation = yield* channel.customer.delegate(audience);
  return {
    baseUrl: delegation.apiBaseUrl,
    compositionRevision: delegation.compositionRevision,
    credential: delegation.authorization,
    requestCorrelation: channel.correlationId,
  } satisfies RetailCustomerClientRequest;
});

export const retailOwnerRequest = (channel: StorefrontCustomerChannelContext) =>
  customerOwnerRequest(channel, OWNER_AUDIENCE);
