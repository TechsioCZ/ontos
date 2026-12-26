import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  CHECKOUT_REQUEST_OPERATIONS,
  StorefrontCheckoutChoicesSchema,
  StorefrontCheckoutQuerySchema,
  StorefrontCheckoutReviewRefSchema,
  StorefrontCheckoutReviewSchema,
  StorefrontCheckoutSubmitRequestSchema,
  StorefrontCheckoutSubmitResponseSchema,
  checkoutSuccess,
} from './checkout.ts';
import { checkoutChange } from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';

/*
 * The changes of Checkout (E33 #2169, #2170): each one request (ADR-0041) at the Cart revision named in `If-Match`, under
 * the caller's `Idempotency-Key`, answered by the Cart's `checkout` Action. A change of the choices and a price consent
 * answer the new review; only the submission submits, and it never consents to a price on the customer's behalf.
 */

const checkoutChangeEndpoints = [
  HttpApiEndpoint.put('review', '/storefront/v1/checkouts/current/choices', {
    error: storefrontProblemSchemas,
    payload: StorefrontCheckoutChoicesSchema,
    query: StorefrontCheckoutQuerySchema,
    success: checkoutSuccess(StorefrontCheckoutReviewSchema),
  }),
  HttpApiEndpoint.post('consent-price', '/storefront/v1/checkouts/current/price-consent', {
    error: storefrontProblemSchemas,
    payload: StorefrontCheckoutReviewRefSchema,
    query: StorefrontCheckoutQuerySchema,
    success: checkoutSuccess(StorefrontCheckoutReviewSchema),
  }),
  HttpApiEndpoint.post('submit', '/storefront/v1/checkouts/current/submissions', {
    error: storefrontProblemSchemas,
    payload: StorefrontCheckoutSubmitRequestSchema,
    query: StorefrontCheckoutQuerySchema,
    success: checkoutSuccess(StorefrontCheckoutSubmitResponseSchema),
  }),
] as const;

export const checkoutChangesGroupDefinition = HttpApiGroup.make('checkout-changes')
  .add(...checkoutChangeEndpoints)
  .middleware(StorefrontChannelBoundary)
  .annotateMerge(
    storefrontEndpoints(checkoutChangeEndpoints, {
      'consent-price': checkoutChange({
        ownerOperations: CHECKOUT_REQUEST_OPERATIONS,
        purpose:
          'Consents, explicitly and once, to the changed price of the review the caller was shown, named by its `reviewId`, at the Cart revision named in If-Match (issue 2134). It covers exactly those terms in this purchasing context: terms that changed again are not covered. It answers the review to return to and submits nothing.',
      }),
      review: checkoutChange({
        ownerOperations: CHECKOUT_REQUEST_OPERATIONS,
        purpose:
          'Sets the customer’s choices of the purchase, stated whole (contact, invoice and delivery addresses, delivery, Payment Method and Payment Term), at the Cart revision named in If-Match, and answers the review they lead to in the same request: the delivery charge and payment options the owners verify for them, the new terms and what still stops the submission. A choice that stopped being offered is reported, never replaced by another; addresses stated here never change the customer’s saved addresses or profile.',
      }),
      submit: checkoutChange({
        ownerOperations: CHECKOUT_REQUEST_OPERATIONS,
        purpose:
          'Submits exactly the review named by its `reviewId`, at the Cart revision named in If-Match, once the owners verify the caller’s right, the Cart and its current terms again. A changed price needs its explicit consent first and is refused without it; a review whose terms changed is refused. The answer is the outcome of this submission as the owners state it now (normally `SUBMITTED`), or, when revalidating finds a material or price change, an owner that cannot answer or another problem, nothing is submitted and the answer is the fresh review with its new `reviewId` and complete price consent payload; an unknown outcome is read again at the submission, never submitted again. An Order number is stated only for an Order the owners prove exists.',
      }),
    }),
  );

/**
 * Named, so that declaration emit prints the group by this name where the edge's manifest and API merge every group:
 * an anonymous group type pushes the composed contract past the compiler's serialization limit (TS7056).
 */
export type CheckoutChangesChannelGroupContract = HttpApiGroup.HttpApiGroup<
  'checkout-changes',
  HttpApiGroup.Endpoints<typeof checkoutChangesGroupDefinition>
>;

const checkoutChangesGroupDefinitionNamed: CheckoutChangesChannelGroupContract = checkoutChangesGroupDefinition;

export const CheckoutChangesChannelApi = HttpApi.make('CheckoutChangesChannelApi').add(
  checkoutChangesGroupDefinitionNamed,
);
