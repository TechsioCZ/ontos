import { CartOrderCommitmentContextRequestSchema } from '@app/commerce-cart-contracts/domain/cart-handoff';
import { makeOrderRecoveryClient } from '@app/commerce-order-contracts/order-recovery/client';
import { executeCheckoutWithAuthorization } from '@app/commerce-cart-contracts/checkout/client';
import { CheckoutPayloadSchema } from '@app/commerce-cart-contracts/checkout';
import type { CheckoutPayload, CheckoutResult } from '@app/commerce-cart-contracts/checkout';
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { StorefrontCartQuery } from '@app/commerce-storefront-api-contracts/carts';
import type {
  StorefrontCheckoutChoices,
  StorefrontCheckoutReview,
  StorefrontCheckoutSubmission,
  StorefrontCheckoutTerms,
} from '@app/commerce-storefront-api-contracts/checkout';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Match, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Types } from 'effect';

import { callerDelegation, resolveHolder, scopeOf } from './cart-composition.ts';
import type { CartScopeClaim } from './cart-composition.ts';
import { CART, ownerOptions, projectCart, readVerifiedCart } from './cart-operations.ts';
import type { ChangeChannel, ReadChannel } from './cart-operations.ts';
import { readCurrentCart } from './cart-verification.ts';
import { forwardOwnerIdempotentChange } from './change-semantics.ts';
import { callStorefrontOwner } from './channel-gateway.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';

/*
 * Checkout of the caller's own Cart (E33 #2168–#2171, ADR-0041): every intent is one request answered by the Cart's one
 * `checkout` Action. The edge composes what the Action is asked under and states the answer; it decides nothing.
 *
 * - READ, REVIEW, CONFIRM_PRICE: the Cart owners' fresh proof of the exact open Cart read (its READ receipt). A Cart whose
 *   owners could not all be verified is asked without a receipt, so the Action states what is unverified; nothing is
 *   filled in for it.
 * - SUBMIT of the open Cart the review names: the same proof, with Availability asked for its `CHECKOUT_SUBMISSION` use.
 * - SUBMIT again after that Cart closed, and RECOVER: the caller's fresh scope-only proof (a READ receipt on no open
 *   Cart), so the Action reads the exact Cart, revision and review the caller names, never a Cart open now.
 */

type Intent = CheckoutPayload['intent'];
type Review = Extract<CheckoutResult, { readonly kind: 'REVIEW' }>;
type OpenCartRead = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>;

/** What one ask of the Action rests on, besides its intent. */
interface CheckoutBasis {
  readonly candidateReceipt: string | undefined;
  readonly cartId: string;
  readonly contextRef: string;
  readonly presentedRevision: number;
  readonly scope: CartScopeClaim;
}

/** Each read asks the Action under a key of its own: a read is never the repeat of another (owner contract). */
const freshReadKey = Effect.gen(function* freshKey() {
  const random = yield* SecureRandom.SecureRandom;
  return yield* random.uuidV4();
});

const payloadOf = (basis: CheckoutBasis, intent: Intent) => {
  const stated = {
    cartId: basis.cartId,
    contextRef: basis.contextRef,
    intent,
    presentedRevision: basis.presentedRevision,
    scope: basis.scope,
  };
  return basis.candidateReceipt === undefined ? stated : { ...stated, candidateReceipt: basis.candidateReceipt };
};

/** The Action asked for a read: a fresh key, and an owner that cannot answer is the read's own unavailable answer. */
export const askCheckoutRead = Effect.fn('CheckoutIngress.askRead')(function* askRead(
  channel: ReadChannel,
  basis: CheckoutBasis,
  intent: Intent,
) {
  const payload = yield* Schema.decodeUnknownEffect(CheckoutPayloadSchema)(payloadOf(basis, intent)).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
  );
  const idempotencyKey = yield* freshReadKey;
  const delegation = yield* callerDelegation(channel, CART);
  return yield* callStorefrontOwner(
    channel,
    executeCheckoutWithAuthorization(
      payload,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, idempotencyKey),
    ),
    mapOwnerReadFailure,
  );
});

/** The Action asked for a change: sent once under the caller's own key, answered as every change is (#1973, #2153). */
export const askCheckoutChange = Effect.fn('CheckoutIngress.askChange')(function* askChange(
  channel: ChangeChannel,
  basis: CheckoutBasis,
  intent: Intent,
) {
  const payload = yield* Schema.decodeUnknownEffect(CheckoutPayloadSchema)(payloadOf(basis, intent)).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 })),
  );
  const delegation = yield* callerDelegation(channel, CART);
  return yield* forwardOwnerIdempotentChange(
    channel,
    executeCheckoutWithAuthorization(
      payload,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
  );
});

/**
 * The caller's holder of Checkout. Checkout never opens a Cart, so it never issues a Guest session either: a visitor
 * without a Current one holds nothing (`NO_HOLDER`), on a change as on a read.
 */
export const checkoutHolder = Effect.fn('CheckoutIngress.holder')(function* holderOf(
  channel: ReadChannel,
  query: StorefrontCartQuery,
) {
  const holder = yield* resolveHolder(channel, query, 'READ', { change: { kind: 'READ' }, marketId: query.marketId });
  if (holder.kind === 'NO_HOLDER') {
    return { kind: 'NO_HOLDER' } as const;
  }
  return {
    display: 'display' in holder ? holder.display : undefined,
    kind: 'HOLDER' as const,
    marketContextRef: 'marketContextRef' in holder ? holder.marketContextRef : undefined,
    scope: scopeOf(channel, query.marketId, holder.holder),
  };
});

type Holder = Extract<Effect.Success<ReturnType<typeof checkoutHolder>>, { readonly kind: 'HOLDER' }>;

/**
 * The verified read of the open Cart that READ, REVIEW, CONFIRM_PRICE and SUBMIT rest on. The Cart verifies the choices
 * the intent rests on inside that same read: the caller's choices stated whole for REVIEW, the saved ones otherwise.
 */
export const openCartProof = Effect.fn('CheckoutIngress.openCartProof')(function* openCartProof(
  channel: ReadChannel,
  query: StorefrontCartQuery,
  holder: Holder,
  checkoutSubmission: boolean,
  checkoutChoices: CheckoutChoices | 'SAVED',
) {
  const outcome = yield* readVerifiedCart(channel, {
    checkoutChoices,
    checkoutSubmission,
    display: holder.display,
    guestSessionRef: channel.guestSessionRef,
    marketContextRef: holder.marketContextRef,
    marketId: query.marketId,
    scope: holder.scope,
  });
  if (outcome.kind === 'REFUSED') {
    return outcome;
  }
  if (outcome.view.state !== 'OPEN_CART') {
    return { kind: 'NO_OPEN_CART' as const, view: outcome.view };
  }
  const { view } = outcome;
  return {
    basis: {
      // Only the receipt of the exact open Cart the owners verified; never the scope-only receipt of the first read.
      candidateReceipt: outcome.verified ? outcome.candidateReceipt : undefined,
      cartId: view.cartRef.resourceId,
      contextRef: outcome.contextRef,
      presentedRevision: view.revision,
      scope: holder.scope,
    } satisfies CheckoutBasis,
    kind: 'OPEN' as const,
    view,
  };
});

/** The caller's fresh scope-only proof, for a submission whose Cart may be closed: its outcome, or its exact repeat. */
export const scopeProof = Effect.fn('CheckoutIngress.scopeProof')(function* scopeProof(
  channel: ReadChannel,
  holder: Holder,
  submission: { readonly cartId: string; readonly revision: number },
) {
  const current = yield* readCurrentCart(channel, holder.scope, holder.marketContextRef);
  if (current.kind === 'REFUSED') {
    return current;
  }
  return {
    basis: {
      candidateReceipt: current.scopeReceipt,
      cartId: submission.cartId,
      contextRef: current.contextRef,
      presentedRevision: submission.revision,
      scope: holder.scope,
    } satisfies CheckoutBasis,
    kind: 'SCOPE' as const,
    view: current.view,
  };
});

export { refuseContext } from './cart-operations.ts';

/* The public projection of the Action's answers: field by field, the owner's references renamed as the caller names them. */

const termsOf = (terms: NonNullable<Review['terms']>): StorefrontCheckoutTerms => {
  const projected: Types.Mutable<StorefrontCheckoutTerms> = {
    currencyCode: terms.currencyCode,
    displayMode: terms.displayMode,
    goods: terms.goods,
    lines: terms.lines.map(({ amount, occurrenceId, quantity, unitId }) => ({
      amount,
      lineId: occurrenceId,
      quantity: { amount: quantity, unitId },
    })),
    payable: terms.payable,
    shipping: terms.shipping,
  };
  if (terms.tax !== undefined) {
    projected.tax = terms.tax;
  }
  return projected;
};

const choicesOf = (choices: Review['choices']): StorefrontCheckoutChoices => {
  const projected: Types.Mutable<StorefrontCheckoutChoices> = {};
  if (choices.contact !== undefined) {
    const { email, name, phone } = choices.contact;
    projected.contact = phone === undefined ? { email, name } : { email, name, phone };
  }
  if (choices.deliveryOfferId !== undefined) {
    projected.deliveryOfferId = choices.deliveryOfferId;
  }
  if (choices.destination !== undefined) {
    projected.destination = { ...choices.destination };
  }
  if (choices.invoice !== undefined) {
    projected.invoice = { ...choices.invoice };
  }
  if (choices.paymentMethodId !== undefined) {
    projected.paymentMethodId = choices.paymentMethodId;
  }
  if (choices.paymentTermId !== undefined) {
    projected.paymentTermId = choices.paymentTermId;
  }
  return projected;
};

/** The owner's choices as the Action takes them: the caller's choices stated whole, field by field. */
export const ownerChoicesOf = (choices: StorefrontCheckoutChoices): Review['choices'] => choicesOf(choices);

/** The review of the open Cart: the Cart's own lines from its verified read, and every other field the Action's. */
export const reviewOf = (review: Review, view: OpenCartRead): StorefrontCheckoutReview => {
  const cart = projectCart(view);
  const projected: Types.Mutable<StorefrontCheckoutReview> = {
    canSubmit: review.canSubmit,
    cartId: view.cartRef.resourceId,
    choices: choicesOf(review.choices),
    deliveryOffers: review.deliveryOffers.map(({ amount, currencyCode, id, label }) => ({
      amount,
      currencyCode,
      deliveryOfferId: id,
      label,
    })),
    lines: cart.state === 'OPEN_CART' ? cart.lines : [],
    paymentMethods: review.paymentMethods.map(({ id, label }) => ({ label, paymentMethodId: id })),
    priceConsentRequired: review.priceConsentRequired,
    problems: review.problems.map(({ field, reason }) => ({ field, reason })),
    reviewId: review.reviewId,
    revision: view.revision,
    state: 'REVIEW',
  };
  if (review.terms !== undefined) {
    projected.terms = termsOf(review.terms);
  }
  if (review.previousTerms !== undefined) {
    projected.previousTerms = termsOf(review.previousTerms);
  }
  return projected;
};

const readRecovery = makeOrderRecoveryClient(CartOrderCommitmentContextRequestSchema);

/** Cart checks current access. Only Order can disclose a receipt, including on an exact repeat. */
export const recoverSubmission = Effect.fn('CheckoutIngress.recoverSubmission')(function* recoverSubmission(
  channel: ReadChannel,
  basis: CheckoutBasis,
  submissionRef: string,
) {
  const { cartId, contextRef, presentedRevision: revision, scope } = basis;
  const recovery = {
    cartRef: {
      moduleId: 'commerce.cart',
      resourceId: cartId,
      resourceType: 'commerce.cart.cart',
      tenantId: scope.tenantId,
    },
    contextRef,
    revision,
    scope,
    submissionRef,
  };
  const selector = yield* Schema.decodeUnknownEffect(CartOrderCommitmentContextRequestSchema)(
    basis.candidateReceipt === undefined ? recovery : { ...recovery, candidateReceipt: basis.candidateReceipt },
  ).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' })));
  const owner = yield* callerDelegation(channel, 'commerce-order');
  const result = yield* callStorefrontOwner(
    channel,
    readRecovery(selector, owner.authorization, channel.correlationId, {
      baseUrl: owner.apiBaseUrl,
      compositionRevision: owner.compositionRevision,
    }),
    mapOwnerReadFailure,
  );
  const fields = { cartId, revision, submissionId: submissionRef };
  const outcome: StorefrontCheckoutSubmission =
    result.status === 'ACCEPTED'
      ? { ...fields, orderNumber: result.orderNumber, outcome: result.status }
      : { ...fields, outcome: result.status };
  return outcome;
});

type Refusal = Extract<CheckoutResult, { readonly kind: 'REFUSED' }>['reason'];

/** A refusal of the Action as the answer of a change: nothing was changed or submitted. */
export const refuseCheckoutChange = (channel: Pick<StorefrontChannelRequestContext, 'refuse'>, reason: Refusal) =>
  Match.value(reason).pipe(
    Match.when('CART_CHANGED', () => channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 })),
    Match.when('CLOSED', () => channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'CART_CLOSED', status: 422 })),
    Match.when('DENIED', () => channel.refuse({ code: 'ACTION_PERMISSION_DENIED' })),
    Match.when('NOT_READY', () =>
      channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'CHECKOUT_NOT_READY', status: 422 }),
    ),
    Match.when('PRICE_CONSENT_REQUIRED', () =>
      channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'PRICE_CONSENT_REQUIRED', status: 422 }),
    ),
    Match.when('STALE_REVIEW', () =>
      channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'CHECKOUT_REVIEW_STALE', status: 422 }),
    ),
    Match.when('UNAVAILABLE', () =>
      channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 }),
    ),
    Match.exhaustive,
  );

/**
 * A refusal of the Action as the answer of a read. A refusal of the caller's right is told as the caller's own profile
 * access; anything that does not prove the Cart or submission is the caller's says nothing of it.
 */
export const refuseCheckoutRead = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  reason: Refusal,
  of: 'cart' | 'submission',
) => {
  if (reason === 'UNAVAILABLE') {
    return channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  if (reason === 'DENIED' && of === 'cart') {
    return channel.refuse({ code: 'PROFILE_ACCESS_DENIED' });
  }
  return channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
};
