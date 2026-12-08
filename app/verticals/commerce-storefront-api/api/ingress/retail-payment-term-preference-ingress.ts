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
 * the instant it takes effect. The same request stated again is the same payload, so the owner's idempotency answers it.
 */
export const setPreferencePayload = (
  channel: Pick<StorefrontChangeChannelContext, 'tenantId'>,
  { profileId }: StorefrontRetailPaymentTermPreferenceParams,
  { paymentTermId }: StorefrontRetailPaymentTermPreferenceSetRequest,
  expectedRevision: number,
  effectiveFrom: string,
) => ({
  change: { _tag: 'SET_PREFERENCE' as const, effectiveFrom, paymentTermRef: paymentTermRef(channel, paymentTermId) },
  expectedRevision,
  profileRef: retailProfileRef(channel, profileId),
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

const period = ({ effectiveFrom, effectiveTo }: { readonly effectiveFrom: string; readonly effectiveTo?: string }) =>
  effectiveTo === undefined ? { effectiveFrom } : { effectiveFrom, effectiveTo };

/*
 * Setting the signed-in Retail customer's own payment term preference to a term the profile holds now. Customer Context
 * is read first, as the customer: a term the profile does not hold is refused before anything is sent, and a revision
 * other than `If-Match` is `412`. A term that is already the preference restates the request from the stored one: its
 * `effectiveFrom` and the `If-Match` revision are what the first send stated, so the owner Action's idempotency answers
 * a repeat of a committed set with its saved reply, which only a repeat can carry as a change; a request that repeats
 * nothing answers `UNCHANGED` at the current revision or is the owner's `412`.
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
  const now = DateTime.formatIso(yield* DateTime.now);
  const held = yield* readHeldTerms(channel, params, now);
  const { paymentTermId } = request;
  if (!held.currentEntitlements.some(({ paymentTermRef: term }) => term.resourceId === paymentTermId)) {
    return yield* channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 });
  }
  const stored = held.currentPreference;
  const restated = stored?.paymentTermRef.resourceId === paymentTermId ? stored : undefined;
  if (restated === undefined && held.state.revision !== expectedRevision) {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  const effectiveFrom = restated?.effectiveFrom ?? now;
  const payload = setPreferencePayload(channel, params, request, expectedRevision, effectiveFrom);
  const { changed, state } = yield* forwardPreferenceChange(channel, payload);
  const preference = state.preferences.find(
    (candidate) => candidate.paymentTermRef.resourceId === paymentTermId && candidate.effectiveFrom === effectiveFrom,
  );
  if (preference === undefined) {
    return yield* channel.refuse({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  }
  if (restated !== undefined && changed) {
    yield* markIdempotentReplay;
  }
  return answerChanged(
    {
      outcome: changed ? ('SET' as const) : ('UNCHANGED' as const),
      preference: { ...period(preference), paymentTermId },
    },
    state.revision,
  );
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
  const held = yield* readHeldTerms(channel, params, now);
  if (held.currentPreference === undefined) {
    return yield* answerRemoved;
  }
  if (held.state.revision !== expectedRevision) {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  yield* forwardPreferenceChange(channel, clearPreferencePayload(channel, params, expectedRevision, now));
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
