import type {
  StorefrontCheckoutQuery,
  StorefrontCheckoutReadResponse,
  StorefrontCheckoutSubmissionQuery,
} from '@app/commerce-storefront-api-contracts/checkout';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import type { ReadChannel } from './cart-operations.ts';
import {
  askCheckoutRead,
  checkoutHolder,
  openCartProof,
  refuseCheckoutRead,
  refuseContext,
  reviewOf,
  scopeProof,
  recoverSubmission,
} from './checkout-operations.ts';
import { guestOrCustomerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const checkoutChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.checkout',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const answerRead = (body: StorefrontCheckoutReadResponse) =>
  HttpApiSchema.withHeaders({ body, headers: body.state === 'REVIEW' ? { etag: body.revision } : {} });

const noOpenCart = answerRead({ state: 'NO_OPEN_CART' });

/**
 * Opening or returning to Checkout (#2168): the verified read of the caller's own open Cart, then the Action's `READ`.
 * Nothing is created, revised, consented to or reserved; a visitor or a Guest session that holds no Cart is told none is
 * open, as for a Cart that is not theirs.
 */
const answerCheckoutRead = Effect.fn('CheckoutIngress.read')(function* readCheckout(
  { query }: { readonly query: StorefrontCheckoutQuery },
  channel: ReadChannel,
) {
  const holder = yield* checkoutHolder(channel, query);
  if (holder.kind === 'NO_HOLDER') {
    return noOpenCart;
  }
  const proof = yield* openCartProof(channel, query, holder, false, 'SAVED');
  if (proof.kind === 'REFUSED') {
    return proof.reason === 'GUEST_CONTINUITY_NOT_CURRENT' ? noOpenCart : yield* refuseContext(channel, proof, 'read');
  }
  if (proof.kind === 'NO_OPEN_CART') {
    return proof.view.state === 'CART_EXPIRED' ? answerRead({ state: 'CART_EXPIRED' }) : noOpenCart;
  }
  const result = yield* askCheckoutRead(channel, proof.basis, { kind: 'READ' });
  if (result.kind === 'REFUSED') {
    return result.reason === 'CLOSED' ? noOpenCart : yield* refuseCheckoutRead(channel, result.reason, 'cart');
  }
  if (result.kind !== 'REVIEW') {
    // A read is answered with a review of the open Cart; any other answer is no answer of this read.
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  return answerRead(reviewOf(result, proof.view));
});

/**
 * The outcome of one submission (#2170), read on the caller's fresh holder and context alone: the Action reads exactly the
 * Cart, revision and review named, never the Cart open now. A submission the caller cannot hold is not found.
 */
const answerSubmission = Effect.fn('CheckoutIngress.submission')(function* readSubmission(
  {
    params,
    query,
  }: {
    readonly params: { readonly cartId: string; readonly submissionId: string };
    readonly query: StorefrontCheckoutSubmissionQuery;
  },
  channel: ReadChannel,
) {
  const holder = yield* checkoutHolder(channel, query);
  if (holder.kind === 'NO_HOLDER') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
  }
  const submission = { cartId: params.cartId, revision: query.revision };
  const proof = yield* scopeProof(channel, holder, submission);
  if (proof.kind === 'REFUSED') {
    return proof.reason === 'GUEST_CONTINUITY_NOT_CURRENT'
      ? yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' })
      : yield* refuseContext(channel, proof, 'read');
  }
  const result = yield* askCheckoutRead(channel, proof.basis, { kind: 'RECOVER', reviewId: params.submissionId });
  if (result.kind === 'REFUSED') {
    return yield* refuseCheckoutRead(channel, result.reason, 'submission');
  }

  // An outcome of another submission than the one named is never stated as this one's.
  return result.kind === 'REVIEW' || result.reviewId !== params.submissionId
    ? yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' })
    : yield* recoverSubmission(channel, proof.basis, params.submissionId);
});

export const checkoutChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'checkout', (handlers) =>
  handlers
    .handle('read', guestOrCustomerRead({ channels: ['B2C', 'B2B'], routeKey: 'checkout.read' }, answerCheckoutRead))
    .handle(
      'submission',
      guestOrCustomerRead({ channels: ['B2C', 'B2B'], routeKey: 'checkout.submission' }, answerSubmission),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(checkoutChannelEntrypoint)));
