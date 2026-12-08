import {
  customerPaymentTermsClient,
  retailPaymentTermPreferenceActionClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontRetailPaymentTermPreferenceParams,
  StorefrontRetailPaymentTermPreferenceSetRequest,
} from '@app/commerce-storefront-api-contracts/retail-payment-term-preference';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { DateTime, Effect, Result } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  answerChanged,
  answerRemoved,
  forwardOwnerIdempotentChange,
  requireExpectedRevision,
} from './change-semantics.ts';
import {
  callStorefrontOwner,
  customerAction,
  markIdempotentReplay,
  storefrontChannelBoundaryLive,
} from './channel-gateway.ts';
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

/** A Payment Term of the customer's Tenant, by the id the payment terms read names. */
const paymentTermRef = ({ tenantId }: Pick<StorefrontChangeChannelContext, 'tenantId'>, resourceId: string) => ({
  moduleId: 'payment.term-catalog' as const,
  resourceId,
  resourceType: 'payment.term-catalog.payment-term' as const,
  tenantId,
});

/**
 * What a set states to the owner: the profile from the path, the term from the body, the revision from `If-Match`, and
 * no instant: the owner takes its own commit instant. Every repeat of a request is therefore the same payload, so Core
 * binds it to the first send by key and content: it waits on a send still running and answers a recorded reply or
 * refusal (ADR-0037 decision 4).
 */
export const setPreferencePayload = (
  channel: Pick<StorefrontChangeChannelContext, 'tenantId'>,
  { profileId }: StorefrontRetailPaymentTermPreferenceParams,
  { paymentTermId }: StorefrontRetailPaymentTermPreferenceSetRequest,
  expectedRevision: number,
) => ({
  change: { _tag: 'SET_PREFERENCE' as const, paymentTermRef: paymentTermRef(channel, paymentTermId) },
  expectedRevision,
  profileRef: retailProfileRef(channel, profileId),
});

/** What a clear states to the owner: the profile from the path, the revision from `If-Match`, at the owner's instant. */
export const clearPreferencePayload = (
  channel: Pick<StorefrontChangeChannelContext, 'tenantId'>,
  { profileId }: StorefrontRetailPaymentTermPreferenceParams,
  expectedRevision: number,
) => ({
  change: { _tag: 'CLEAR_PREFERENCE' as const },
  expectedRevision,
  profileRef: retailProfileRef(channel, profileId),
});

/** The profile's payment terms as Customer Context answers the customer now, before any change is sent. */
const readHeldTerms = Effect.fn('RetailPaymentTermPreferenceIngress.read')(function* readHeldTerms(
  channel: StorefrontChangeChannelContext,
  { profileId }: StorefrontRetailPaymentTermPreferenceParams,
  now: string,
) {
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
            profileRef: retailProfileRef(channel, profileId),
          },
        }),
      ),
    ),
    mapChangeRecordFailure,
  );
  const held = heldPaymentTerms(view);
  return Result.isFailure(held) ? yield* channel.refuse(held.failure) : held.success;
});

/** One change of the preference, sent once with the storefront's key; the owner answers a repeat itself. */
const forwardPreferenceChange = Effect.fn('RetailPaymentTermPreferenceIngress.forward')(function* forwardChange(
  channel: StorefrontChangeChannelContext,
  payload: ReturnType<typeof setPreferencePayload> | ReturnType<typeof clearPreferencePayload>,
) {
  const owner = yield* retailOwnerRequest(channel);
  return yield* forwardOwnerIdempotentChange(
    channel,
    retailPaymentTermPreferenceActionClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((actions) => actions.changeRetailPaymentTermPreferenceAction.execute({ payload })),
    ),
  );
});

/*
 * Setting the signed-in Retail customer's own payment term preference to a term it holds now. Customer Context is read
 * first, as the customer: a term the profile does not hold is refused before anything is sent, and a revision other
 * than `If-Match` is `412`, unless the term already is the preference, which a committed first send of this request
 * leaves: then the owner checks the revision itself, so a repeat answers the saved reply instead of `412`. The change
 * states no instant, so every repeat is the same content and Core answers it under the storefront's key. Only the
 * owner's answer tells a repeat: a change whose revision the read already held was committed before this request.
 */
export const answerSet = Effect.fn('RetailPaymentTermPreferenceIngress.set')(function* setPreference(
  {
    params,
    payload: request,
  }: {
    readonly params: StorefrontRetailPaymentTermPreferenceParams;
    readonly payload: StorefrontRetailPaymentTermPreferenceSetRequest;
  },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const held = yield* readHeldTerms(channel, params, DateTime.formatIso(yield* DateTime.now));
  const { paymentTermId } = request;
  if (!held.currentEntitlements.some(({ paymentTermRef: term }) => term.resourceId === paymentTermId)) {
    return yield* channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 });
  }
  const alreadyPreferred = held.currentPreference?.paymentTermRef.resourceId === paymentTermId;
  if (!alreadyPreferred && held.state.revision !== expectedRevision) {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  const { changed, state } = yield* forwardPreferenceChange(
    channel,
    setPreferencePayload(channel, params, request, expectedRevision),
  );
  // The owner ends every other preference where this one starts, so the term's open preference is the one it set.
  const preference = state.preferences.find(
    (candidate) => candidate.paymentTermRef.resourceId === paymentTermId && candidate.effectiveTo === undefined,
  );
  if (preference === undefined) {
    return yield* channel.refuse({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  }
  if (changed && state.revision <= held.state.revision) {
    yield* markIdempotentReplay;
  }
  return answerChanged(
    {
      outcome: changed ? ('SET' as const) : ('UNCHANGED' as const),
      preference: { effectiveFrom: preference.effectiveFrom, paymentTermId },
    },
    state.revision,
  );
});

/*
 * Clearing the signed-in Retail customer's own payment term preference. Customer Context is read first, as the
 * customer: a profile without a preference is already cleared and answers `204` without a change, also when it repeats
 * a clear that committed; a revision other than `If-Match` is `412`. Only then is the change forwarded, once, with no
 * instant: the owner clears at its own commit instant, so a repeat while the first send runs, or after the owner refused
 * it, is the same content and Core answers it under the storefront's key.
 */
export const answerClear = Effect.fn('RetailPaymentTermPreferenceIngress.clear')(function* clearPreference(
  { params }: { readonly params: StorefrontRetailPaymentTermPreferenceParams },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const held = yield* readHeldTerms(channel, params, DateTime.formatIso(yield* DateTime.now));
  if (held.currentPreference === undefined) {
    return yield* answerRemoved;
  }
  if (held.state.revision !== expectedRevision) {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  yield* forwardPreferenceChange(channel, clearPreferencePayload(channel, params, expectedRevision));
  return yield* answerRemoved;
});

export const retailPaymentTermPreferenceChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-payment-term-preference',
  (handlers) =>
    handlers
      .handle('set', customerAction({ channels: ['B2C'], routeKey: 'retail-payment-term-preference.set' }, answerSet))
      .handle(
        'clear',
        customerAction({ channels: ['B2C'], routeKey: 'retail-payment-term-preference.clear' }, answerClear),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailPaymentTermPreferenceChannelEntrypoint)));
