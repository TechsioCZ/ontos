import { retailPaymentTermPreferenceActionClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { ChangeRetailPaymentTermPreferenceViewRequest } from '@app/commerce-customer-context-contracts/retail-payment-term-preference';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontRetailPaymentTermPreferenceClearRequest,
  StorefrontRetailPaymentTermPreferenceSetRequest,
} from '@app/commerce-storefront-api-contracts/retail-payment-term-preference';
import { Effect } from 'effect';

import { forwardCustomerChange } from './channel-gateway.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { retailProfileRef } from './retail-projection.ts';

/*
 * Both are the one owner preference Action, sent once as the proven customer with the storefront's own idempotency key.
 * The owner payload is a pure function of the public request and the verified context, so a repeated request keeps its
 * owner hash; the owner decides replay, conflict, Permission, entitlement and revision.
 */
interface ProfileSelectors {
  readonly profileId: string;
}

const forward = Effect.fn('RetailPaymentTermPreferenceIngress.change')(function* forwardPreference(
  channel: StorefrontChangeChannelContext,
  payload: ChangeRetailPaymentTermPreferenceViewRequest,
) {
  const owner = yield* retailOwnerRequest(channel);
  const { changed, state } = yield* forwardCustomerChange(
    channel,
    retailPaymentTermPreferenceActionClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((client) => client.changeRetailPaymentTermPreferenceAction.execute({ payload })),
    ),
  );
  return { changed, revision: state.revision };
});

export const setRetailPaymentTermPreference = (
  {
    params,
    payload,
  }: { readonly params: ProfileSelectors; readonly payload: StorefrontRetailPaymentTermPreferenceSetRequest },
  channel: StorefrontChangeChannelContext,
) =>
  forward(channel, {
    change: {
      _tag: 'SET_PREFERENCE',
      effectiveFrom: payload.effectiveFrom,
      paymentTermRef: {
        moduleId: 'payment.term-catalog',
        resourceId: payload.paymentTermId,
        resourceType: 'payment.term-catalog.payment-term',
        tenantId: channel.tenantId,
      },
    },
    expectedRevision: payload.expectedRevision,
    profileRef: retailProfileRef(channel, params.profileId),
  });

export const clearRetailPaymentTermPreference = (
  {
    params,
    payload,
  }: { readonly params: ProfileSelectors; readonly payload: StorefrontRetailPaymentTermPreferenceClearRequest },
  channel: StorefrontChangeChannelContext,
) =>
  forward(channel, {
    change: { _tag: 'CLEAR_PREFERENCE', effectiveAt: payload.effectiveAt },
    expectedRevision: payload.expectedRevision,
    profileRef: retailProfileRef(channel, params.profileId),
  });
