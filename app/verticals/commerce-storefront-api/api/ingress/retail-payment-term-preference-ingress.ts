import {
  customerPaymentTermsClient,
  retailPaymentTermPreferenceActionClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontRetailPaymentTermPreferenceParams } from '@app/commerce-storefront-api-contracts/retail-payment-term-preference';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { DateTime, Effect, Result } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerRemoved, forwardOwnerIdempotentChange, requireExpectedRevision } from './change-semantics.ts';
import { callStorefrontOwner, customerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { mapChangeRecordFailure } from './owner-outcome-mapping.ts';
import { heldPaymentTerms } from './payment-terms-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { retailProfileRef } from './retail-projection.ts';

export const retailPaymentTermPreferenceChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-payment-term-preference',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** What a clear states to the owner: the profile from the path, the revision from `If-Match`, effective now. */
export const clearPreferencePayload = (
  channel: Pick<StorefrontChangeChannelContext, 'tenantId'>,
  { profileId }: StorefrontRetailPaymentTermPreferenceParams,
  expectedRevision: number,
  effectiveAt: string,
) => ({
  change: { _tag: 'CLEAR_PREFERENCE' as const, effectiveAt },
  expectedRevision,
  profileRef: retailProfileRef(channel, profileId),
});

/*
 * Clearing the signed-in Retail customer's own payment term preference. Customer Context is read first, as the
 * customer: a profile without a preference is already cleared and answers `204` without a change, also when it repeats
 * a clear that committed; a revision other than `If-Match` is `412`. Only then is the change forwarded, once.
 */
export const answerClear = Effect.fn('RetailPaymentTermPreferenceIngress.clear')(function* clearPreference(
  { params }: { readonly params: StorefrontRetailPaymentTermPreferenceParams },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const now = DateTime.formatIso(yield* DateTime.now);
  const reader = yield* retailOwnerRequest(channel);
  // Nothing is sent yet, so a read that fails is refused as a change the storefront may repeat.
  const view = yield* callStorefrontOwner(
    channel,
    customerPaymentTermsClient(reader).pipe(
      Effect.flatMap((client) =>
        client.customerPaymentTermEntitlementRead.execute({
          payload: {
            asOf: now,
            authorizationSubject: { kind: 'RETAIL' },
            includeHistorical: false,
            profileRef: retailProfileRef(channel, params.profileId),
          },
        }),
      ),
    ),
    mapChangeRecordFailure,
  );
  const held = heldPaymentTerms(view);
  if (Result.isFailure(held)) {
    return yield* channel.refuse(held.failure);
  }
  if (held.success.currentPreference === undefined) {
    return yield* answerRemoved;
  }
  if (held.success.state.revision !== expectedRevision) {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  const payload = clearPreferencePayload(channel, params, expectedRevision, now);
  const owner = yield* retailOwnerRequest(channel);
  yield* forwardOwnerIdempotentChange(
    channel,
    retailPaymentTermPreferenceActionClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((actions) => actions.changeRetailPaymentTermPreferenceAction.execute({ payload })),
    ),
  );
  return yield* answerRemoved;
});

export const retailPaymentTermPreferenceChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-payment-term-preference',
  (handlers) =>
    handlers.handle(
      'clear',
      customerAction({ channels: ['B2C'], routeKey: 'retail-payment-term-preference.clear' }, answerClear),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailPaymentTermPreferenceChannelEntrypoint)));
