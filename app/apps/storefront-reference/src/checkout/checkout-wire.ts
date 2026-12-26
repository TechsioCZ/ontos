import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import { Schema } from 'effect';

/*
 * What the application's own backend answers a browser for the Checkout routes: the Storefront API's declared answers
 * (`checkout.ts`, `checkout-changes.ts`) as `src/bff/checkout-bff.ts` relays them. Only what this screen reads is stated;
 * an answer that is not these shapes is an unusable answer, never a guessed one.
 */
const text = Schema.String;
const id = StorefrontSelectorSchema;
const revision = Schema.Int;
/** An option the owners offered (a delivery, a payment, a payment term), named as their answer named it. */
const choiceRef = text.pipe(Schema.brand('CheckoutChoiceRef'), Schema.decodeTo(text));

const AddressWireSchema = Schema.Struct({
  addressLine1: text,
  city: text,
  countryCode: text,
  postalCode: text,
  recipientName: text,
});

export const ChoicesWireSchema = Schema.Struct({
  contact: Schema.optionalKey(Schema.Struct({ email: text, name: text, phone: Schema.optionalKey(text) })),
  deliveryOfferId: Schema.optionalKey(choiceRef),
  destination: Schema.optionalKey(AddressWireSchema),
  invoice: Schema.optionalKey(AddressWireSchema),
  paymentMethodId: Schema.optionalKey(choiceRef),
  paymentTermId: Schema.optionalKey(choiceRef),
});

/** The verified terms. Line amounts are before tax; `goods` is the goods total in `displayMode`. */
export const TermsWireSchema = Schema.Struct({
  currencyCode: text,
  displayMode: Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED']),
  goods: text,
  lines: Schema.Array(
    Schema.Struct({ amount: text, lineId: id, quantity: Schema.Struct({ amount: text, unitId: id }) }),
  ),
  payable: text,
  shipping: text,
  tax: Schema.optionalKey(text),
});

export const ProblemFieldSchema = Schema.Literals([
  'authority',
  'cart',
  'contact',
  'delivery',
  'destination',
  'invoice',
  'payment',
  'terms',
]);
export const ProblemReasonSchema = Schema.Literals(['CHANGED', 'DENIED', 'INVALID', 'REQUIRED', 'UNAVAILABLE']);

export const ReviewWireSchema = Schema.Struct({
  canSubmit: Schema.Boolean,
  cartId: id,
  choices: ChoicesWireSchema,
  deliveryOffers: Schema.Array(
    Schema.Struct({ amount: text, currencyCode: text, deliveryOfferId: choiceRef, label: text }),
  ),
  lines: Schema.Array(
    Schema.Struct({ lineId: id, productId: id, quantity: Schema.Struct({ amount: text, unitId: id }), variantId: id }),
  ),
  paymentMethods: Schema.Array(Schema.Struct({ label: text, paymentMethodId: choiceRef })),
  previousTerms: Schema.optionalKey(TermsWireSchema),
  priceConsentRequired: Schema.Boolean,
  problems: Schema.Array(Schema.Struct({ field: ProblemFieldSchema, reason: ProblemReasonSchema })),
  reviewId: id,
  revision,
  state: Schema.Literal('REVIEW'),
  terms: Schema.optionalKey(TermsWireSchema),
});
export type ReviewWire = typeof ReviewWireSchema.Type;

export const ReadWireSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('NO_OPEN_CART') }),
  Schema.Struct({ state: Schema.Literal('CART_EXPIRED') }),
  ReviewWireSchema,
]);

const submissionFields = { cartId: id, revision, submissionId: id };
export const SubmissionWireSchema = Schema.Union([
  Schema.Struct({ ...submissionFields, orderNumber: text, outcome: Schema.Literal('ACCEPTED') }),
  Schema.Struct({
    ...submissionFields,
    outcome: Schema.Literals(['NOT_ACCEPTED', 'PROCESSING', 'SUBMITTED', 'UNKNOWN']),
  }),
]);
export type SubmissionWire = typeof SubmissionWireSchema.Type;

/** A submission answers its outcome, or the review to return to when the owners found the terms changed. */
export const SubmitWireSchema = Schema.Union([SubmissionWireSchema, ReviewWireSchema]);
