import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { CART_REQUEST_OPERATIONS, StorefrontCartLineSchema, StorefrontCartQuerySchema } from './carts.ts';
import {
  CART_VERIFY_CANDIDATE,
  COMMERCE_CART,
  STOREFRONT_PURCHASING_CONTEXT,
  CUSTOMER_CONTEXT,
  CUSTOMER_PURCHASING_CONTEXT,
  checkoutRead,
} from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontEntityTagSchema } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

/*
 * Checkout of the caller's own open Cart (E33 #2091: #2168 read, #2169 actions, #2170 outcomes and recovery, #2171 adoption).
 * One request per customer intent (ADR-0041), each answered by the Cart's one `checkout` Action with the intent it names:
 *
 * | Intent                   | Route                                                          | Owner intent    |
 * | ------------------------ | -------------------------------------------------------------- | --------------- |
 * | Open or return           | `GET /checkouts/current`                                       | `READ`          |
 * | Change the choices       | `PUT /checkouts/current/choices`                               | `REVIEW`        |
 * | Consent to changed price | `POST /checkouts/current/price-consent`                        | `CONFIRM_PRICE` |
 * | Submit                   | `POST /checkouts/current/submissions`                          | `SUBMIT`        |
 * | Outcome of a submission  | `GET /checkouts/{cartId}/submissions/{submissionId}`           | `RECOVER`       |
 *
 * The edge composes the holder (Guest continuity or the signed-in customer's subject), the purchase-purpose context and,
 * for every intent but the outcome of a submission, the Cart owners' fresh proof of the Cart read; the browser holds no
 * context, receipt or owner proof. Every amount, option and verdict is the owner's: the edge states it, decides none.
 */

const revision = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));
const text = (maximum: number) =>
  Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(maximum));
/** A decimal amount in the major unit of its currency, exactly as the owner stated it. */
const decimal = Schema.String.check(Schema.isMaxLength(80), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u));
const currencyCode = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
/** An opaque reference the owner gave the storefront for one choice it offered; never an id of the owner's records. */
const choiceRef = text(300);

/** A postal address the customer states for this purchase only; it never changes a saved address or profile (#2109). */
export const StorefrontCheckoutAddressSchema = Schema.Struct({
  addressLine1: text(200),
  city: text(100),
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: text(20),
  recipientName: text(200),
});
export type StorefrontCheckoutAddress = typeof StorefrontCheckoutAddressSchema.Type;

export const StorefrontCheckoutContactSchema = Schema.Struct({
  email: Schema.String.check(Schema.isMaxLength(254), Schema.isPattern(/^[^\s@]+@[^\s@]+$/u)),
  name: text(200),
  phone: Schema.optionalKey(text(40)),
});
export type StorefrontCheckoutContact = typeof StorefrontCheckoutContactSchema.Type;

/**
 * Every choice of the purchase the customer has made, stated whole: a choice left out is no choice, never the one held
 * before. `deliveryOfferId`, `paymentMethodId` and `paymentTermId` name only what the last answer offered; nothing is
 * chosen for the customer, and a choice that stopped being offered is reported, never replaced.
 */
export const StorefrontCheckoutChoicesSchema = Schema.Struct({
  contact: Schema.optionalKey(StorefrontCheckoutContactSchema),
  deliveryOfferId: Schema.optionalKey(choiceRef),
  destination: Schema.optionalKey(StorefrontCheckoutAddressSchema),
  invoice: Schema.optionalKey(StorefrontCheckoutAddressSchema),
  paymentMethodId: Schema.optionalKey(choiceRef),
  paymentTermId: Schema.optionalKey(choiceRef),
});
export type StorefrontCheckoutChoices = typeof StorefrontCheckoutChoicesSchema.Type;

/** A choice of delivery the owner offers for the purchase as it stands, with the charge it verified. */
export const StorefrontCheckoutDeliveryOfferSchema = Schema.Struct({
  amount: decimal,
  currencyCode,
  deliveryOfferId: choiceRef,
  label: text(300),
});

export const StorefrontCheckoutPaymentMethodSchema = Schema.Struct({ label: text(300), paymentMethodId: choiceRef });

/**
 * What still stops the purchase, by the part of Checkout it concerns. `REQUIRED`: missing. `INVALID`: stated but not
 * usable. `UNAVAILABLE`: the owner could not answer now, which is no refusal. `CHANGED`: no longer what the customer saw.
 * `DENIED`: the caller may not do this.
 */
export const StorefrontCheckoutProblemSchema = Schema.Struct({
  field: Schema.Literals(['authority', 'cart', 'contact', 'delivery', 'destination', 'invoice', 'payment', 'terms']),
  reason: Schema.Literals(['CHANGED', 'DENIED', 'INVALID', 'REQUIRED', 'UNAVAILABLE']),
});
export type StorefrontCheckoutProblem = typeof StorefrontCheckoutProblemSchema.Type;

/**
 * The terms of the purchase the owners verified. Each amount is a decimal string in the major unit of `currencyCode`; a
 * Tax the owner did not verify is absent, never zero.
 */
export const StorefrontCheckoutTermsSchema = Schema.Struct({
  currencyCode,
  displayMode: Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED']),
  goods: decimal,
  lines: Schema.Array(
    Schema.Struct({
      amount: decimal,
      lineId: StorefrontSelectorSchema,
      quantity: Schema.Struct({ amount: decimal, unitId: StorefrontSelectorSchema }),
    }),
  ),
  payable: decimal,
  shipping: decimal,
  tax: Schema.optionalKey(decimal),
});
export type StorefrontCheckoutTerms = typeof StorefrontCheckoutTermsSchema.Type;

/**
 * The review of the purchase as it is now: the Cart's lines, the customer's choices, the options the owners offer, the
 * verified terms and what still stops the submission. `reviewId` names exactly these terms: a price consent and a
 * submission name it, and terms that changed since are not covered. `previousTerms` is present when the price changed
 * since the customer last saw or confirmed it; `priceConsentRequired` then asks for one explicit consent (#2134), which
 * does not submit. `canSubmit` is the owner's, never inferred from an empty problem list.
 */
export const StorefrontCheckoutReviewSchema = Schema.Struct({
  canSubmit: Schema.Boolean,
  cartId: StorefrontSelectorSchema,
  choices: StorefrontCheckoutChoicesSchema,
  deliveryOffers: Schema.Array(StorefrontCheckoutDeliveryOfferSchema),
  lines: Schema.Array(StorefrontCartLineSchema),
  paymentMethods: Schema.Array(StorefrontCheckoutPaymentMethodSchema),
  previousTerms: Schema.optionalKey(StorefrontCheckoutTermsSchema),
  priceConsentRequired: Schema.Boolean,
  problems: Schema.Array(StorefrontCheckoutProblemSchema),
  reviewId: StorefrontSelectorSchema,
  revision,
  state: Schema.Literal('REVIEW'),
  terms: Schema.optionalKey(StorefrontCheckoutTermsSchema),
});
export type StorefrontCheckoutReview = typeof StorefrontCheckoutReviewSchema.Type;

/**
 * Opening or returning to Checkout. `NO_OPEN_CART` is an answer: reading never creates a Cart and never reveals another
 * holder's; a Cart already submitted is closed, and its outcome is read at its submission, never guessed from a Cart
 * opened since. `CART_EXPIRED` is the holder's own Cart that reached its inactivity boundary.
 */
export const StorefrontCheckoutReadResponseSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('NO_OPEN_CART') }),
  Schema.Struct({ state: Schema.Literal('CART_EXPIRED') }),
  StorefrontCheckoutReviewSchema,
]);
export type StorefrontCheckoutReadResponse = typeof StorefrontCheckoutReadResponseSchema.Type;

/** The exact review the customer consents to or submits. */
export const StorefrontCheckoutReviewRefSchema = Schema.Struct({ reviewId: StorefrontSelectorSchema });
export type StorefrontCheckoutReviewRef = typeof StorefrontCheckoutReviewRefSchema.Type;

/**
 * The exact review the customer submits, with the Cart it reviewed (the review's `cartId`): a submission whose answer was
 * lost is sent again exactly, and is then judged against that Cart even after it closed, never against a Cart opened since.
 */
export const StorefrontCheckoutSubmitRequestSchema = Schema.Struct({
  cartId: StorefrontSelectorSchema,
  reviewId: StorefrontSelectorSchema,
});
export type StorefrontCheckoutSubmitRequest = typeof StorefrontCheckoutSubmitRequestSchema.Type;

/**
 * The outcome of one submission as the owners state it now (#2170). `SUBMITTED`: stored, no Order yet. `PROCESSING`:
 * being processed. `UNKNOWN`: it cannot be confirmed now, which is neither acceptance nor failure; read it again, never
 * submit again. `NOT_ACCEPTED`: proven and settled that no Order came of it (#2154). `ACCEPTED`: the Order exists, with
 * its number exactly as the Order holds it (leading zeros kept, #2030). `cartId`, `revision` and `submissionId` are what
 * reading the outcome again needs. The submitted reviewId is also the submissionId for recovery, including
 * when the original response is unavailable. Naming it grants no access and implies no success.
 */
const submissionFields = {
  cartId: StorefrontSelectorSchema,
  revision,
  submissionId: StorefrontSelectorSchema,
};
export const StorefrontCheckoutSubmissionSchema = Schema.Union([
  Schema.Struct({ ...submissionFields, orderNumber: text(100), outcome: Schema.Literal('ACCEPTED') }),
  Schema.Struct({
    ...submissionFields,
    outcome: Schema.Literals(['NOT_ACCEPTED', 'PROCESSING', 'SUBMITTED', 'UNKNOWN']),
  }),
]);
export type StorefrontCheckoutSubmission = typeof StorefrontCheckoutSubmissionSchema.Type;

/**
 * What a submission answers. Normally its outcome (`SUBMITTED` on the happy path). When revalidating at submission finds a
 * material change (a changed price included), an owner that cannot answer now or any other problem, nothing is submitted
 * and the answer is the fresh `REVIEW` instead: its new `reviewId`, the complete price consent payload (`terms`,
 * `previousTerms`, `priceConsentRequired`) and its `problems`. The customer consents or corrects, then submits that new
 * review explicitly; a consent never submits.
 */
export const StorefrontCheckoutSubmitResponseSchema = Schema.Union([
  StorefrontCheckoutSubmissionSchema,
  StorefrontCheckoutReviewSchema,
]);
export type StorefrontCheckoutSubmitResponse = typeof StorefrontCheckoutSubmitResponseSchema.Type;

/** Checkout is held per Market and subject exactly as the Cart is. */
export const StorefrontCheckoutQuerySchema = StorefrontCartQuerySchema;
export type StorefrontCheckoutQuery = typeof StorefrontCheckoutQuerySchema.Type;

/** The submission is read by the Cart it closed and the revision it was submitted at, both from the submission answer. */
export const StorefrontCheckoutSubmissionParamsSchema = Schema.Struct({
  cartId: StorefrontSelectorSchema,
  submissionId: StorefrontSelectorSchema,
});
export const StorefrontCheckoutSubmissionQuerySchema = Schema.Struct({
  ...StorefrontCartQuerySchema.fields,
  revision: Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
});
export type StorefrontCheckoutSubmissionQuery = typeof StorefrontCheckoutSubmissionQuerySchema.Type;

/** An open Cart's review states its revision as `ETag`; no Cart has none. */
const StorefrontCheckoutRevisionHeadersSchema = Schema.Struct({ etag: Schema.optionalKey(StorefrontEntityTagSchema) });

/** A success that carries the Cart revision as `ETag`. */
export const checkoutSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, StorefrontCheckoutRevisionHeadersSchema);

/** The Cart's one Checkout Action, which answers every intent. */
export const CHECKOUT_ACTION = `${COMMERCE_CART}.checkout`;

/** Every intent but the outcome of a submission rests on the Cart owners' fresh proof of the Cart read, then the Action. */
export const CHECKOUT_REQUEST_OPERATIONS = [...CART_REQUEST_OPERATIONS, CHECKOUT_ACTION] as const;

/**
 * The outcome of a submission rests on the caller's fresh holder and context and the Cart's scope-only verification of
 * them (a READ receipt on no open Cart): the Cart may be closed, so no owner of a candidate is asked.
 */
export const CHECKOUT_RECOVERY_OPERATIONS = [
  STOREFRONT_PURCHASING_CONTEXT,
  `${CUSTOMER_CONTEXT}.api.portal-access-subjects`,
  `${CUSTOMER_CONTEXT}.api.portal-counterparty-subjects`,
  CUSTOMER_PURCHASING_CONTEXT,
  `${CUSTOMER_CONTEXT}.api.issue-purchase-purpose-context`,
  CART_VERIFY_CANDIDATE,
  `${COMMERCE_CART}.api.current-cart`,
  CHECKOUT_ACTION,
] as const;

const checkoutEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/checkouts/current', {
    error: storefrontProblemSchemas,
    query: StorefrontCheckoutQuerySchema,
    success: checkoutSuccess(StorefrontCheckoutReadResponseSchema),
  }),
  HttpApiEndpoint.get('submission', '/storefront/v1/checkouts/:cartId/submissions/:submissionId', {
    error: storefrontProblemSchemas,
    params: StorefrontCheckoutSubmissionParamsSchema,
    query: StorefrontCheckoutSubmissionQuerySchema,
    success: StorefrontCheckoutSubmissionSchema,
  }),
] as const;

export const checkoutGroupDefinition = HttpApiGroup.make('checkout')
  .add(...checkoutEndpoints)
  .middleware(StorefrontChannelBoundary)
  .annotateMerge(
    storefrontEndpoints(checkoutEndpoints, {
      read: checkoutRead({
        ownerOperations: CHECKOUT_REQUEST_OPERATIONS,
        purpose:
          'Opens or returns to Checkout of the caller’s own open Cart of the Market, in one request: its lines, the customer’s choices, the delivery and payment options and the terms the owners verified now, and what still stops the submission. Reading creates no Cart, no revision and no consent, and extends no inactivity; a price the owners cannot verify is absent and blocks the submission, never stated as zero or as the price confirmed before. No Cart, a Cart the caller cannot hold and a Cart already submitted are all `NO_OPEN_CART`.',
      }),
      submission: checkoutRead({
        ownerOperations: CHECKOUT_RECOVERY_OPERATIONS,
        purpose:
          'The outcome of one submission of the caller, read again after a lost answer or a return from payment: submitted, processing, unknown, not accepted or accepted with its Order number. After a 409 ACTION_ALREADY_COMMITTED on submit, use the original cartId, the submitted reviewId as submissionId and the original If-Match revision here. The recorded action may have been refused. Read its outcome without repeating the command. The current Cart cannot establish what happened. A submission the caller cannot hold is not found, as one that does not exist.',
      }),
    }),
  );

/**
 * Named, so that declaration emit prints the group by this name where the edge's manifest and API merge every group:
 * an anonymous group type pushes the composed contract past the compiler's serialization limit (TS7056).
 */
export type CheckoutChannelGroupContract = HttpApiGroup.HttpApiGroup<
  'checkout',
  HttpApiGroup.Endpoints<typeof checkoutGroupDefinition>
>;

const checkoutGroupDefinitionNamed: CheckoutChannelGroupContract = checkoutGroupDefinition;

export const CheckoutChannelApi = HttpApi.make('CheckoutChannelApi').add(checkoutGroupDefinitionNamed);
