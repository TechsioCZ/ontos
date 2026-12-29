import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import type { CartChangeAcknowledgement, CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type {
  StorefrontCartChangeResponse,
  StorefrontCartReadResponse,
  StorefrontGuestContinuity,
} from '@app/commerce-storefront-api-contracts/carts';
import type {
  StorefrontPublicChangeChannelContext,
  StorefrontChannelRequestContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Option, Redacted, Schema } from 'effect';
import type { Types } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import {
  baseOf,
  callerDelegation,
  displayContextOf,
  issuePurchaseContext,
  readCartUnder,
  resolveHolder,
  scopeOf,
} from './cart-composition.ts';
import { cartChangeRecord } from './cart-change-record.ts';
import type { VersionedChangeClaim } from './cart-change-record.ts';
import { readCurrentCart, receiptForCandidate } from './cart-verification.ts';
import { executeCheckoutEntryWithAuthorization } from '@app/commerce-cart-contracts/checkout-entry/client';
import { CheckoutEntryRequestSchema } from '@app/commerce-cart-contracts/checkout-entry';
import { callStorefrontOwner, markIdempotentReplay } from './channel-gateway.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import type { ChangeRecord } from './owner-outcome-mapping.ts';
import type { CandidateReceipt } from './cart-verification.ts';
import type { CartScopeClaim, ContextOutcome } from './cart-composition.ts';

export const CART = 'commerce-cart';

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

export const selectionOf = (tenantId: string, productId: string, variantId: string) => ({
  productRef: catalogRef('commerce.catalog.product', productId, tenantId),
  variantRef: catalogRef('commerce.catalog.variant', variantId, tenantId),
});

export const quantityOf = (
  tenantId: string,
  { amount, unitId }: { readonly amount: string; readonly unitId: string },
) => ({
  amount,
  unitRef: catalogRef('commerce.catalog.product-unit', unitId, tenantId),
});

export type ReadChannel = StorefrontChannelRequestContext;
export type ChangeChannel = StorefrontPublicChangeChannelContext;

export const noCart: StorefrontCartReadResponse = { state: 'NO_OPEN_CART' };
export const expiredCart: StorefrontCartReadResponse = { state: 'CART_EXPIRED' };

type CartLine = Extract<StorefrontCartReadResponse, { readonly state: 'OPEN_CART' }>['lines'][number];
type OpenOccurrence = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>['occurrences'][number];

const lineOf = ({ occurrenceId, preparation, requested, selection }: OpenOccurrence): CartLine => {
  const line = {
    lineId: occurrenceId,
    productId: selection.productRef.resourceId,
    quantity: { amount: requested.amount, unitId: requested.unitRef.resourceId },
    variantId: selection.variantRef.resourceId,
  };
  if (preparation === undefined) {
    return line;
  }
  const { changed, notice, requestedAmount, resultingAmount } = preparation;
  return { ...line, preparation: { changed, notice, requestedAmount, resultingAmount } };
};

type CartBlocker = Extract<
  StorefrontCartReadResponse,
  { readonly state: 'OPEN_CART' }
>['readiness']['blockers'][number];

const blockerOf = ({
  code,
  occurrenceId,
  outcome,
  reason,
}: Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>['readiness']['blockers'][number]): CartBlocker =>
  occurrenceId === undefined ? { code, outcome, reason } : { code, lineId: occurrenceId, outcome, reason };

export const projectBlockers = (
  blockers: Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>['readiness']['blockers'],
) => blockers.map(blockerOf);

type OpenCartRead = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>;
type HeldChoices = NonNullable<Extract<StorefrontCartReadResponse, { readonly state: 'OPEN_CART' }>['choices']>;

/** The choices the Cart holds, named as the caller names things; nothing when it holds none. */
const projectChoices = (choices: OpenCartRead['choices']): HeldChoices | undefined => {
  if (choices === undefined) {
    return undefined;
  }
  const projected: Types.Mutable<HeldChoices> = {};
  if (choices.paymentTerm !== undefined) {
    projected.paymentTermId = choices.paymentTerm.resourceId;
  }
  const { vouchers } = choices;
  if (vouchers !== undefined) {
    const held: Types.Mutable<NonNullable<HeldChoices['vouchers']>> = {
      product: vouchers.product.map(({ occurrenceId, voucherId }) => ({ lineId: occurrenceId, voucherId })),
    };
    if (vouchers.cartVoucherId !== undefined) {
      held.cartVoucherId = vouchers.cartVoucherId;
    }
    if (vouchers.shippingVoucherId !== undefined) {
      held.shippingVoucherId = vouchers.shippingVoucherId;
    }
    projected.vouchers = held;
  }
  return projected;
};

export const projectCart = (view: CartCurrentRead): StorefrontCartReadResponse => {
  if (view.state === 'NO_OPEN_CART') {
    return noCart;
  }
  if (view.state === 'CART_EXPIRED') {
    return expiredCart;
  }
  const choices = projectChoices(view.choices);
  const open = {
    cartId: view.cartRef.resourceId,
    lines: view.occurrences.map(lineOf),
    readiness: { blockers: view.readiness.blockers.map(blockerOf), state: view.readiness.state },
    revision: view.revision,
    state: 'OPEN_CART' as const,
  };
  const stated = choices === undefined ? open : { ...open, choices };
  if (view.amounts === undefined) {
    return stated;
  }
  const { currencyCode, displayMode, lines, tax, termsRef, total, voucher } = view.amounts;
  const amounts: Types.Mutable<
    NonNullable<Extract<StorefrontCartReadResponse, { readonly state: 'OPEN_CART' }>['amounts']>
  > = {
    currencyCode,
    lines: lines.map(({ amount, occurrenceId }) => ({ amount, lineId: occurrenceId })),
    termsRef,
    total,
  };
  if (displayMode !== undefined) {
    amounts.displayMode = displayMode;
  }
  if (tax !== undefined) {
    amounts.tax = tax;
  }
  if (voucher !== undefined) {
    amounts.voucher = voucher;
  }
  return { ...stated, amounts };
};

export const readAnswer = (body: StorefrontCartReadResponse) =>
  HttpApiSchema.withHeaders({ body, headers: body.state === 'OPEN_CART' ? { etag: body.revision } : {} });

/** A context the owner would not issue, as the answer of this request: a refused change changes nothing. */
export const refuseContext = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  outcome: Extract<ContextOutcome, { readonly kind: 'REFUSED' }>,
  kind: 'change' | 'read',
) => {
  if (outcome.reason === 'UNAVAILABLE') {
    return kind === 'read'
      ? channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' })
      : channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
  }
  return kind === 'read'
    ? channel.refuse({ code: 'PROFILE_ACCESS_DENIED' })
    : channel.refuse({ code: 'ACTION_PERMISSION_DENIED' });
};

/**
 * A candidate the owners did not all cover is the answer of its request, never a partial success: a Cart that moved is a
 * conflict (`412` when the caller named its revision, else `409`), an owner that could not answer is retryable, and an
 * owner that knows the candidate is not met is a refusal the caller's own input or right caused. Which owner it was stays
 * in the diagnostics: the caller is told no owner, price or stock.
 */
export const refuseCandidate = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  receipt: Exclude<CandidateReceipt, { readonly kind: 'RECEIPT' }>,
  versioned: boolean,
) => {
  if (receipt.kind === 'CONFLICT') {
    return channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: versioned ? 412 : 409 });
  }
  if (receipt.reason === 'UNAVAILABLE') {
    return channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
  }
  if (receipt.reason === 'CHOICES_NOT_ADMITTED') {
    // A signed-in customer's Voucher choice where the operator has not enabled it: the same answer as a typed code gets.
    return channel.refuse({ code: 'ACTION_PERMISSION_DENIED' });
  }
  if (receipt.reason === 'INELIGIBLE') {
    // The owner's reason class, never its ids: this product cannot be bought in the caller's purchase context.
    return channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'PRODUCT_NOT_PURCHASABLE', status: 422 });
  }
  if (receipt.refusal === 'VOUCHER_BASIS_MISSING') {
    // Pricing holds no basis to verify the held Voucher's discount on: told as that, never as a refusal of the code.
    return channel.refuse({ code: 'ACTION_INVALID_INPUT', refusal: 'VOUCHER_BASIS_MISSING', status: 422 });
  }
  if (receipt.owner === 'QUANTITY_RESOLUTION' && receipt.reason === 'REFUSED') {
    // Customer Context's own reason class of the quantity, never its limit: the customer corrects the amount.
    return channel.refuse({
      code: 'ACTION_INVALID_INPUT',
      refusal:
        receipt.quantityRefusal === 'NORMALIZATION_REQUIRED'
          ? 'QUANTITY_NORMALIZATION_REQUIRED'
          : 'QUANTITY_NOT_PERMITTED',
      status: 422,
    });
  }
  return receipt.owner === 'PURCHASING_CONTEXT'
    ? channel.refuse({ code: 'ACTION_PERMISSION_DENIED' })
    : channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 });
};

/** What a versioned change is stated on before the Cart decides: the base it names, its context and its scope. */
export interface StatedCandidate {
  readonly base: ReturnType<typeof baseOf>;
  readonly contextRef: string;
  readonly scope: CartScopeClaim;
}

export interface PreparedChange {
  readonly base: ReturnType<typeof baseOf>;
  /** The Cart's sealed answer that every owner's evidence of exactly this candidate was verified. */
  readonly candidateReceipt: string;
  readonly contextRef: string;
  readonly guest: StorefrontGuestContinuity | undefined;
  /** What the Cart recorded for this very request under its Idempotency-Key; `UNRECORDED` where it was not asked. */
  readonly record: ChangeRecord;
  readonly scope: CartScopeClaim;
}

/**
 * The caller's side of a Cart change before it is judged: the holder (a Guest's continuity is issued or verified here),
 * the Cart as it is now, and the revision the change is based on. A change of a held line needs an open Cart at the
 * revision the caller saw.
 */
export const openChange = Effect.fn('CartsIngress.open')(function* open(
  channel: ChangeChannel,
  input: {
    readonly change: unknown;
    readonly marketId: string;
    readonly needsOpenCart: boolean;
    /** `NOT_NEEDED` for the removal of a Cart line alone: a signed-in holder's Market is then sealed without Pricing. */
    readonly pricing?: 'NOT_NEEDED' | undefined;
    readonly subject?: string | undefined;
  },
) {
  const holder = yield* resolveHolder(channel, input, 'WRITE', { change: input.change, marketId: input.marketId });
  if (holder.kind === 'NO_HOLDER') {
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  const scope = scopeOf(channel, input.marketId, holder.holder);
  const marketContextRef = 'marketContextRef' in holder ? holder.marketContextRef : undefined;
  const pricing = 'pricing' in holder ? holder.pricing : undefined;
  const current = yield* readCurrentCart(channel, scope, marketContextRef, pricing);
  if (current.kind === 'REFUSED') {
    return yield* refuseContext(channel, current, 'change');
  }
  const { expectedRevision } = channel.change;
  const held = baseOf(current.view);
  if (input.needsOpenCart && held.kind === 'NO_OPEN_CART') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
  }
  if (expectedRevision !== undefined && held.kind === 'NO_OPEN_CART') {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 412 });
  }
  // A caller that names a revision (`If-Match`) states the change as based on that revision, not on the one read now:
  // the Cart owner judges it after it looked for the recorded reply of the key, so an honest repeat of a change that
  // already moved the Cart is answered as the first send was and never refused here as stale.
  const base =
    expectedRevision !== undefined && held.kind === 'OPEN_CART' ? { ...held, revision: expectedRevision } : held;
  return {
    base,
    current: current.view,
    guest: holder.kind === 'HOLDER' ? holder.guest : undefined,
    holder,
    marketContextRef,
    marketId: input.marketId,
    pricing,
    scope,
  };
});

export type OpenedChange = Effect.Success<ReturnType<typeof openChange>>;

/**
 * Everything a Cart change needs before the Cart decides: the opened change, and the purchase-purpose context Customer
 * Context issues for exactly this candidate with the receipt that every owner's evidence of it was verified.
 */
export const prepareOpened = Effect.fn('CartsIngress.prepare')(function* prepare(
  channel: ChangeChannel,
  opened: OpenedChange,
  {
    change,
    needsDisplay = true,
    recorded,
  }: {
    readonly change: unknown;
    /** Whether the holder's display context is asked for: a change that asks no owner (a removal) does not wait for it. */
    readonly needsDisplay?: boolean | undefined;
    /** The versioned change as the Action will be sent it, once the context of its candidate is issued. */
    readonly recorded?: ((stated: StatedCandidate) => VersionedChangeClaim) | undefined;
  },
) {
  const { base, current, guest, holder, marketContextRef, marketId, pricing, scope } = opened;
  const context = yield* issuePurchaseContext(channel, {
    base,
    change,
    marketContextRef,
    operation: 'PREPARE',
    pricing,
    scope,
  });
  if (context.kind === 'REFUSED') {
    return yield* refuseContext(channel, context, 'change');
  }
  // A removal asks no owner for evidence, so it does not wait for the display context of the holder, which Customer Context
  // states with the help of Pricing: with Pricing out the last line is still removed (#2002, one owner out).
  const display = needsDisplay
    ? yield* displayContextOf(
        channel,
        { display: 'display' in holder ? holder.display : undefined, guestSessionRef: guest?.guestSessionRef },
        marketId,
      )
    : undefined;
  // A versioned change whose Cart has moved on since the revision it states may be the honest repeat of one the Cart
  // already recorded (#1973): that is looked up before the candidate is judged against the Cart as it is now, and only
  // after the context refused no right (a revoked right never learns what was recorded).
  const moved = base.kind === 'OPEN_CART' && current.state === 'OPEN_CART' && current.revision !== base.revision;
  const stated =
    recorded === undefined || !moved
      ? 'UNRECORDED'
      : yield* cartChangeRecord(channel, recorded({ base, contextRef: context.contextRef, scope }));
  // A key that belongs to another request is carried to the Action as a replay too: Core refuses it as another intent
  // (422) without running anything, which the stale change it would otherwise be judged as is not.
  const replay = stated === 'COMMITTED' || stated === 'REJECTED' || stated === 'OTHER_INTENT';
  const record: ChangeRecord = stated === 'OTHER_INTENT' ? 'UNRECORDED' : stated;
  if (record === 'COMMITTED' || record === 'REJECTED') {
    yield* markIdempotentReplay;
  }
  const receipt = yield* receiptForCandidate(channel, {
    base,
    change,
    choices: current.state === 'OPEN_CART' ? current.choices : undefined,
    contextRef: context.contextRef,
    display,
    held: current.state === 'OPEN_CART' ? current.occurrences : [],
    heldTerms: current.state === 'OPEN_CART' ? current.heldTerms : undefined,
    operation: 'PREPARE',
    replay,
    scope,
  });
  if (receipt.kind !== 'RECEIPT') {
    return yield* refuseCandidate(channel, receipt, channel.change.expectedRevision !== undefined);
  }
  return {
    base,
    candidateReceipt: receipt.candidateReceipt,
    contextRef: context.contextRef,
    guest,
    record,
    scope,
  } satisfies PreparedChange;
});

/** Everything a Cart change needs before the Cart decides, for a change the caller states whole. */
export const prepareChange = Effect.fn('CartsIngress.prepareChange')(function* prepareWhole(
  channel: ChangeChannel,
  input: {
    readonly change: unknown;
    readonly marketId: string;
    readonly needsDisplay?: boolean | undefined;
    readonly needsOpenCart: boolean;
    readonly recorded?: ((stated: StatedCandidate) => VersionedChangeClaim) | undefined;
    readonly subject?: string | undefined;
  },
) {
  // A change that asks no owner for evidence, the removal of a line, prices nothing: its Market is sealed without Pricing.
  const opened = yield* openChange(channel, {
    ...input,
    pricing: input.needsDisplay === false ? 'NOT_NEEDED' : undefined,
  });
  return yield* prepareOpened(channel, opened, {
    change: input.change,
    needsDisplay: input.needsDisplay,
    recorded: input.recorded,
  });
});

/** The Cart read of a candidate whose owners the Cart verified, with the receipt and the context that read was opened by. */
interface VerifiedRead {
  readonly candidateReceipt: string;
  readonly contextRef: string;
  readonly view: CartCurrentRead;
}

/**
 * The caller's Cart with the amounts its owners verified: the Cart as it is now, then the owners' first hops for exactly
 * the held candidate, the Cart's verification of them and the Cart read that carries its receipt. Whatever of that cannot
 * be had leaves the first read, whose amounts and readiness the Cart itself states as unverified: nothing is ever filled in.
 */
export const readVerifiedCart = Effect.fn('CartsIngress.readVerified')(function* readVerified(
  channel: ReadChannel,
  input: {
    /** Checkout's submission of the held candidate (E33 #2151): Availability decides that use of it. */
    readonly checkoutChoices?: CheckoutChoices | 'SAVED' | undefined;
    readonly checkoutSubmission?: boolean | undefined;
    readonly display?: Parameters<typeof displayContextOf>[1]['display'];
    readonly guestSessionRef?: string | undefined;
    readonly marketContextRef?: string | undefined;
    readonly marketId: string;
    readonly scope: CartScopeClaim;
  },
) {
  const first = yield* readCurrentCart(channel, input.scope, input.marketContextRef);
  if (first.kind === 'REFUSED' || first.view.state !== 'OPEN_CART' || first.view.occurrences.length === 0) {
    return first.kind === 'REFUSED' ? first : { ...first, verified: false as const };
  }
  const { view } = first;
  const verified = yield* Effect.gen(function* verify() {
    const base = baseOf(view);
    const context = yield* issuePurchaseContext(channel, {
      base,
      change: { kind: 'READ' },
      marketContextRef: input.marketContextRef,
      operation: 'READ',
      scope: input.scope,
    });
    if (context.kind === 'REFUSED') {
      return Option.none<VerifiedRead>();
    }
    const display = yield* displayContextOf(
      channel,
      { display: input.display, guestSessionRef: input.guestSessionRef },
      input.marketId,
    );
    const receipt = yield* receiptForCandidate(channel, {
      base,
      change: { kind: 'READ' },
      checkoutChoices: input.checkoutChoices,
      checkoutSubmission: input.checkoutSubmission,
      choices: view.choices,
      contextRef: context.contextRef,
      display,
      held: view.occurrences,
      heldTerms: view.heldTerms,
      operation: 'READ',
      scope: input.scope,
    });
    if (receipt.kind !== 'RECEIPT') {
      return Option.none<VerifiedRead>();
    }
    const read = yield* readCartUnder(channel, {
      base,
      candidateReceipt: receipt.candidateReceipt,
      contextRef: context.contextRef,
      scope: input.scope,
    });
    return Option.some({ candidateReceipt: receipt.candidateReceipt, contextRef: context.contextRef, view: read });
  }).pipe(Effect.orElseSucceed(() => Option.none<VerifiedRead>()));
  return Option.isNone(verified)
    ? { ...first, verified: false as const }
    : { ...first, ...verified.value, verified: true as const };
});

/** The change a caller states that its own schema refuses (an amount, an id) is the caller's: `422`, nothing committed. */
export const refuseInvalidChange = (channel: Pick<StorefrontChannelRequestContext, 'refuse'>) =>
  channel.refuse({ code: 'ACTION_INVALID_INPUT', status: 422 });

/** The answer of a Cart change: the owner's acknowledgement, the Guest continuity when there is one, the revision as `ETag`. */
export const changeBody = (
  { cartRef, outcome, revision }: CartChangeAcknowledgement,
  guest: StorefrontGuestContinuity | undefined,
): StorefrontCartChangeResponse => {
  const body = { cartId: cartRef.resourceId, outcome, revision };
  return guest === undefined ? body : { ...body, guest };
};

export const ownerOptions = (
  delegation: { readonly apiBaseUrl: URL; readonly compositionRevision: string },
  idempotencyKey: string,
) => ({ baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision, idempotencyKey });

/**
 * The Cart's own decision whether the exact revision just verified may enter Checkout (#1995). The edge states the revision
 * it read and the receipt of that verification; it decides nothing from the answer but how to say it.
 */
export const askCheckoutEntry = Effect.fn('CartsIngress.askCheckoutEntry')(function* askEntry(
  channel: ReadChannel,
  input: {
    readonly candidateReceipt: string;
    readonly contextRef: string;
    readonly presentedRevision: number;
    readonly scope: CartScopeClaim;
  },
) {
  const request = yield* Schema.decodeUnknownEffect(CheckoutEntryRequestSchema)(input).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
  );
  const delegation = yield* callerDelegation(channel, CART);
  const answer = yield* callStorefrontOwner(
    channel,
    executeCheckoutEntryWithAuthorization(request, Redacted.value(delegation.authorization), channel.correlationId, {
      baseUrl: delegation.apiBaseUrl,
      compositionRevision: delegation.compositionRevision,
    }),
    mapOwnerReadFailure,
  );
  return answer.decision;
});
