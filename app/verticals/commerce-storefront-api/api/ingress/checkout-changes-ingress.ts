import type {
  StorefrontCheckoutChoices,
  StorefrontCheckoutQuery,
  StorefrontCheckoutReviewRef,
  StorefrontCheckoutSubmitRequest,
} from '@app/commerce-storefront-api-contracts/checkout';
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import type { ChangeChannel } from './cart-operations.ts';
import { answerChanged, requireExpectedRevision } from './change-semantics.ts';
import { guestOrCustomerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  askCheckoutChange,
  checkoutHolder,
  openCartProof,
  ownerChoicesOf,
  refuseCheckoutChange,
  refuseContext,
  reviewOf,
  scopeProof,
  recoverSubmission,
} from './checkout-operations.ts';

export const checkoutChangesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.checkout-changes',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The holder of a Checkout change: a caller that holds no Cart has none to change, never one opened for it. */
const changeHolder = Effect.fn('CheckoutIngress.changeHolder')(function* changeHolderOf(
  channel: ChangeChannel,
  query: StorefrontCheckoutQuery,
) {
  const holder = yield* checkoutHolder(channel, query);
  return holder.kind === 'NO_HOLDER' ? yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' }) : holder;
});

/**
 * The open Cart a change of Checkout is stated on, verified now, at exactly the revision the caller names in `If-Match`.
 * A Cart that moved since is `412` and nothing is asked of the Action.
 */
const openCartAt = Effect.fn('CheckoutIngress.openCartAt')(function* openCartAt(
  channel: ChangeChannel,
  query: StorefrontCheckoutQuery,
  checkoutSubmission: boolean,
  checkoutChoices: CheckoutChoices | 'SAVED',
) {
  const expected = yield* requireExpectedRevision(channel);
  const holder = yield* changeHolder(channel, query);
  const proof = yield* openCartProof(channel, query, holder, checkoutSubmission, checkoutChoices);
  if (proof.kind === 'REFUSED') {
    return proof.reason === 'GUEST_CONTINUITY_NOT_CURRENT'
      ? yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' })
      : yield* refuseContext(channel, proof, 'change');
  }
  if (proof.kind === 'NO_OPEN_CART') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
  }
  return proof.view.revision === expected
    ? proof
    : yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
});

/** The choices stated whole (#2169): the Action answers the review they lead to, in the same request. */
const answerReview = Effect.fn('CheckoutIngress.review')(function* review(
  { payload, query }: { readonly payload: StorefrontCheckoutChoices; readonly query: StorefrontCheckoutQuery },
  channel: ChangeChannel,
) {
  // The choices stated whole are verified in the Cart's read and asked of the Action as exactly the same choices.
  const choices = ownerChoicesOf(payload);
  const open = yield* openCartAt(channel, query, false, choices);
  const result = yield* askCheckoutChange(channel, open.basis, { choices, kind: 'REVIEW' });
  if (result.kind === 'REFUSED') {
    return yield* refuseCheckoutChange(channel, result.reason);
  }
  return result.kind === 'REVIEW'
    ? answerChanged(reviewOf(result, open.view), open.view.revision)
    : yield* channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
});

/**
 * One explicit consent to the changed price of the named review (#2134). It answers the review to return to; it never
 * submits, and nothing here asks the Action for a submission.
 */
const answerConsentPrice = Effect.fn('CheckoutIngress.consentPrice')(function* consentPrice(
  { payload, query }: { readonly payload: StorefrontCheckoutReviewRef; readonly query: StorefrontCheckoutQuery },
  channel: ChangeChannel,
) {
  const open = yield* openCartAt(channel, query, false, 'SAVED');
  const result = yield* askCheckoutChange(channel, open.basis, { kind: 'CONFIRM_PRICE', reviewId: payload.reviewId });
  if (result.kind === 'REFUSED') {
    return yield* refuseCheckoutChange(channel, result.reason);
  }
  return result.kind === 'REVIEW'
    ? answerChanged(reviewOf(result, open.view), open.view.revision)
    : yield* channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
});

/**
 * The submission of the named review (#2151, #2170). The Cart it names, still open at the `If-Match` revision, is verified
 * now with Availability asked for its submission use; once that Cart closed, an exact repeat is asked on the caller's
 * fresh scope-only proof, so the Action answers the outcome of that submission and never submits a Cart opened since.
 * The Action answers either the outcome or, when revalidating found a change, an outage or another problem, the fresh
 * review (with its new `reviewId` and the whole price consent) and nothing is submitted.
 */
const answerSubmit = Effect.fn('CheckoutIngress.submit')(function* submit(
  { payload, query }: { readonly payload: StorefrontCheckoutSubmitRequest; readonly query: StorefrontCheckoutQuery },
  channel: ChangeChannel,
) {
  const expected = yield* requireExpectedRevision(channel);
  const holder = yield* changeHolder(channel, query);
  const submission = { cartId: payload.cartId, revision: expected };
  const current = yield* scopeProof(channel, holder, submission);
  if (current.kind === 'REFUSED') {
    return current.reason === 'GUEST_CONTINUITY_NOT_CURRENT'
      ? yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' })
      : yield* refuseContext(channel, current, 'change');
  }
  const intent = { kind: 'SUBMIT', reviewId: payload.reviewId } as const;
  const named = current.view.state === 'OPEN_CART' && current.view.cartRef.resourceId === payload.cartId;
  if (!named) {
    // The named Cart is closed (or another is open now): only the exact repeat of that submission is asked.
    const repeated = yield* askCheckoutChange(channel, current.basis, intent);
    if (repeated.kind === 'REFUSED') {
      return yield* refuseCheckoutChange(channel, repeated.reason);
    }

    if (repeated.kind !== 'REVIEW' && repeated.reviewId !== payload.reviewId) {
      return yield* channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 });
    }
    return repeated.kind === 'REVIEW'
      ? yield* channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'CART_CLOSED', status: 422 })
      : answerChanged(yield* recoverSubmission(channel, current.basis, payload.reviewId));
  }
  const open = yield* openCartAt(channel, query, true, 'SAVED');
  if (open.basis.cartId !== payload.cartId) {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  const result = yield* askCheckoutChange(channel, open.basis, intent);
  if (result.kind === 'REFUSED') {
    return yield* refuseCheckoutChange(channel, result.reason);
  }
  if (result.kind === 'REVIEW') {
    return answerChanged(reviewOf(result, open.view), open.view.revision);
  }
  if (result.reviewId !== payload.reviewId) {
    return yield* channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 });
  }
  return result.kind === 'SUBMITTED'
    ? answerChanged({ ...submission, outcome: 'SUBMITTED' as const, submissionId: result.reviewId })
    : answerChanged(yield* recoverSubmission(channel, current.basis, payload.reviewId));
});

export const checkoutChangesChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'checkout-changes',
  (handlers) =>
    handlers
      .handle(
        'review',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'checkout-changes.review' }, answerReview),
      )
      .handle(
        'consent-price',
        guestOrCustomerAction(
          { channels: ['B2C', 'B2B'], routeKey: 'checkout-changes.consent-price' },
          answerConsentPrice,
        ),
      )
      .handle(
        'submit',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'checkout-changes.submit' }, answerSubmit),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(checkoutChangesChannelEntrypoint)));
