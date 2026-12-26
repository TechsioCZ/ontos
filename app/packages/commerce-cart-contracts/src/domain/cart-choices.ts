/**
 * The explicit choices a customer holds on a Cart (E29 #1957, #1960, #1972): Voucher identities in their three slots and
 * one Payment Term. A choice is stored in the Cart revision, never inferred, and is an owner-issued identity, never a
 * code. The Cart judges none of them: Promotion decides a Voucher and Payment decides a Payment Term, and a held choice
 * an owner no longer accepts stays visible and blocks the Cart instead of disappearing.
 */
import { PaymentTermRefSchema } from '@app/payment-term-catalog-contracts/resources/payment-term';
import { PricingVoucherChoicesSchema, PricingVoucherIdSchema } from '@app/pricing-contracts/pricing-decision';
import { Schema } from 'effect';
import type { Types } from 'effect';
import { CartSelectionIdSchema } from '../resources/cart.ts';

export const CartChoicesSchema = Schema.Struct({
  paymentTerm: Schema.optionalKey(PaymentTermRefSchema),
  vouchers: Schema.optionalKey(PricingVoucherChoicesSchema),
});
export type CartChoices = typeof CartChoicesSchema.Type;

/**
 * One change of a held choice. A Product Voucher names the occurrence it applies to; the Cart and Shipping slots are one
 * each. Clearing a slot that holds nothing changes nothing and is still a refusal-free answer.
 */
export const CartChoiceChangeSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('SET_PRODUCT_VOUCHER'),
    occurrenceId: CartSelectionIdSchema,
    voucherId: PricingVoucherIdSchema,
  }),
  Schema.Struct({ kind: Schema.Literal('SET_CART_VOUCHER'), voucherId: PricingVoucherIdSchema }),
  Schema.Struct({ kind: Schema.Literal('SET_SHIPPING_VOUCHER'), voucherId: PricingVoucherIdSchema }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_PRODUCT_VOUCHER'), occurrenceId: CartSelectionIdSchema }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_CART_VOUCHER') }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_SHIPPING_VOUCHER') }),
  Schema.Struct({ kind: Schema.Literal('SET_PAYMENT_TERM'), paymentTermRef: PaymentTermRefSchema }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_PAYMENT_TERM') }),
]);
export type CartChoiceChange = typeof CartChoiceChangeSchema.Type;

/** Choices that hold nothing are no choices at all: the candidate states no field, exactly as Pricing binds it. */
export const normalizeChoices = (choices: CartChoices): CartChoices | null => {
  const { paymentTerm, vouchers } = choices;
  const holdsVoucher =
    vouchers !== undefined &&
    (vouchers.product.length > 0 || vouchers.cartVoucherId !== undefined || vouchers.shippingVoucherId !== undefined);
  if (!holdsVoucher && paymentTerm === undefined) {
    return null;
  }
  const kept: Types.Mutable<CartChoices> = {};
  if (paymentTerm !== undefined) {
    kept.paymentTerm = paymentTerm;
  }
  if (holdsVoucher) {
    kept.vouchers = vouchers;
  }
  return kept;
};

/** What a slot holds once `change` is applied: the new identity, nothing when cleared, else what it held. */
const slotAfter = (
  held: string | null,
  change: CartChoiceChange,
  slot: { readonly clear: CartChoiceChange['kind']; readonly set: CartChoiceChange['kind'] },
): string | null => {
  if (change.kind === slot.clear) {
    return null;
  }
  return change.kind === slot.set && 'voucherId' in change ? change.voucherId : held;
};

/** The held choices once `change` is applied, in the canonical form the owners bind to; none when nothing is held. */
export const applyChoiceChange = (held: CartChoices | undefined, change: CartChoiceChange): CartChoices | null => {
  const heldVouchers = held?.vouchers;
  const named = 'occurrenceId' in change ? change.occurrenceId : null;
  const product = (heldVouchers?.product ?? []).filter(({ occurrenceId }) => occurrenceId !== named);
  if (change.kind === 'SET_PRODUCT_VOUCHER') {
    product.push({ occurrenceId: change.occurrenceId, voucherId: change.voucherId });
  }
  const cartVoucherId = slotAfter(heldVouchers?.cartVoucherId ?? null, change, {
    clear: 'CLEAR_CART_VOUCHER',
    set: 'SET_CART_VOUCHER',
  });
  const shippingVoucherId = slotAfter(heldVouchers?.shippingVoucherId ?? null, change, {
    clear: 'CLEAR_SHIPPING_VOUCHER',
    set: 'SET_SHIPPING_VOUCHER',
  });
  const vouchers: Types.Mutable<typeof PricingVoucherChoicesSchema.Type> = {
    product: product.toSorted((left, right) => left.occurrenceId.localeCompare(right.occurrenceId)),
  };
  if (cartVoucherId !== null) {
    vouchers.cartVoucherId = cartVoucherId;
  }
  if (shippingVoucherId !== null) {
    vouchers.shippingVoucherId = shippingVoucherId;
  }
  const choices: Types.Mutable<CartChoices> = { vouchers };
  if (change.kind === 'SET_PAYMENT_TERM') {
    choices.paymentTerm = change.paymentTermRef;
  } else if (change.kind !== 'CLEAR_PAYMENT_TERM' && held?.paymentTerm !== undefined) {
    choices.paymentTerm = held.paymentTerm;
  }
  return normalizeChoices(choices);
};

/**
 * What a new revision keeps of the held choices: a Product Voucher choice belongs to one occurrence and never passes to
 * another, so a choice of an occurrence the revision no longer holds is dropped, and a replaced occurrence (a new
 * identity) starts with no choice.
 */
export const choicesAfterOccurrences = (
  held: CartChoices | undefined,
  occurrenceIds: readonly string[],
): CartChoices | null => {
  if (held?.vouchers === undefined) {
    return held ?? null;
  }
  const kept = new Set(occurrenceIds);
  const product = held.vouchers.product.filter(({ occurrenceId }) => kept.has(occurrenceId));
  return normalizeChoices({ ...held, vouchers: { ...held.vouchers, product } });
};
