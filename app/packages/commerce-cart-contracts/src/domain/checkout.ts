import { Schema } from 'effect';
import { CartResourceIdSchema } from '../resources/cart.ts';
import { CartCheckoutEntryRequestSchema, CartHandoffConfirmedTermsSchema } from './cart-handoff.ts';

const uuid = Schema.String.check(Schema.isUUID());
const reviewId = uuid.pipe(Schema.brand('CheckoutReviewId'), Schema.decodeTo(uuid));
const text = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const deliveryOfferId = text.pipe(Schema.brand('CheckoutDeliveryOfferId'), Schema.decodeTo(text));
const paymentMethodId = text.pipe(Schema.brand('CheckoutPaymentMethodId'), Schema.decodeTo(text));
const paymentTermId = text.pipe(Schema.brand('CheckoutPaymentTermId'), Schema.decodeTo(text));
const money = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u), Schema.isMaxLength(80));
const currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));

export const CheckoutAddressSchema = Schema.Struct({
  addressLine1: text,
  city: text,
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: text,
  recipientName: text,
});
export type CheckoutAddress = typeof CheckoutAddressSchema.Type;

// A review supplies the complete set of choices. Omission clears a previous choice.
export const CheckoutChoicesSchema = Schema.Struct({
  contact: Schema.optionalKey(Schema.Struct({ email: text, name: text, phone: Schema.optionalKey(text) })),
  deliveryOfferId: Schema.optionalKey(deliveryOfferId),
  destination: Schema.optionalKey(CheckoutAddressSchema),
  invoice: Schema.optionalKey(CheckoutAddressSchema),
  paymentMethodId: Schema.optionalKey(paymentMethodId),
  paymentTermId: Schema.optionalKey(paymentTermId),
});
export type CheckoutChoices = typeof CheckoutChoicesSchema.Type;

export const CheckoutIntentSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('READ') }),
  Schema.Struct({ choices: CheckoutChoicesSchema, kind: Schema.Literal('REVIEW') }),
  Schema.Struct({ kind: Schema.Literals(['CONFIRM_PRICE', 'SUBMIT', 'RECOVER']), reviewId }),
]);
export type CheckoutIntent = typeof CheckoutIntentSchema.Type;

// The receipt is supplied by the admitted Storefront edge. No intent states a price or a verdict.
export const CheckoutPayloadSchema = Schema.Struct({
  ...CartCheckoutEntryRequestSchema.fields,
  cartId: CartResourceIdSchema,
  intent: CheckoutIntentSchema,
});
export type CheckoutPayload = typeof CheckoutPayloadSchema.Type;

// The handoff and review encode the same immutable terms.
export const CheckoutTermsSchema = CartHandoffConfirmedTermsSchema;
export type CheckoutTerms = typeof CheckoutTermsSchema.Type;

export const CheckoutProblemSchema = Schema.Struct({
  field: Schema.Literals(['cart', 'contact', 'invoice', 'destination', 'delivery', 'payment', 'terms', 'authority']),
  reason: Schema.Literals(['REQUIRED', 'INVALID', 'UNAVAILABLE', 'CHANGED', 'DENIED']),
});
export type CheckoutProblem = typeof CheckoutProblemSchema.Type;

export const CheckoutReviewSchema = Schema.Struct({
  canSubmit: Schema.Boolean,
  choices: CheckoutChoicesSchema,
  deliveryOffers: Schema.Array(Schema.Struct({ amount: money, currencyCode: currency, id: text, label: text })),
  kind: Schema.Literal('REVIEW'),
  paymentMethods: Schema.Array(Schema.Struct({ id: text, label: text })),
  previousTerms: Schema.optionalKey(CheckoutTermsSchema),
  priceConsentRequired: Schema.Boolean,
  problems: Schema.Array(CheckoutProblemSchema),
  reviewId,
  terms: Schema.optionalKey(CheckoutTermsSchema),
});
export type CheckoutReview = typeof CheckoutReviewSchema.Type;

export const CheckoutResultSchema = Schema.Union([
  CheckoutReviewSchema,
  Schema.Struct({ kind: Schema.Literals(['SUBMITTED', 'PROCESSING', 'UNKNOWN', 'NOT_ACCEPTED']), reviewId }),
  Schema.Struct({ kind: Schema.Literal('ACCEPTED'), orderNumber: text, reviewId }),
  Schema.Struct({
    kind: Schema.Literal('REFUSED'),
    reason: Schema.Literals([
      'DENIED',
      'UNAVAILABLE',
      'CART_CHANGED',
      'CLOSED',
      'STALE_REVIEW',
      'PRICE_CONSENT_REQUIRED',
      'NOT_READY',
    ]),
  }),
]);
export type CheckoutResult = typeof CheckoutResultSchema.Type;
