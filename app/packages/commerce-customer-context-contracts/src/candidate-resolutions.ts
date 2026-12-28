/**
 * The consumer views of the three candidate-bound resolutions of Customer Context (E29 #1950, #1959, #1960, ADR-0041) as the
 * Storefront API edge asks them in its own first hop: Commerce Quantity, Purchase Currency and Payment Terms, the latter also
 * for a Guest. The owner's own request and response schemas conform to these views; the views carry only what the edge states
 * and the evidence reference it reads back.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  CommerceQuantityResolutionRequestViewSchema,
  CommerceQuantityResolutionResponseViewSchema,
  GuestPaymentTermsResolutionRequestViewSchema,
  PaymentTermsResolutionRequestViewSchema,
  PaymentTermsResolutionResponseViewSchema,
  PurchaseCurrencyResolutionRequestViewSchema,
  PurchaseCurrencyResolutionResponseViewSchema,
} from './domain/purchase-candidate-resolutions.ts';

export type {
  CommerceQuantityResolutionRequestView,
  CommerceQuantityResolutionResponseView,
  GuestPaymentTermsResolutionRequestView,
  PaymentTermsResolutionRequestView,
  PaymentTermsResolutionResponseView,
  PurchaseCurrencyResolutionRequestView,
  PurchaseCurrencyResolutionResponseView,
} from './domain/purchase-candidate-resolutions.ts';

const problemsOf = (name: string) =>
  [
    makeProblemDetailsSchema(`${name}InvalidProblem`, 400),
    makeProblemDetailsSchema(`${name}AuthenticationProblem`, 401),
    makeProblemDetailsSchema(`${name}ForbiddenProblem`, 403),
    makeProblemDetailsSchema(`${name}NotFoundProblem`, 404),
    makeProblemDetailsSchema(`${name}PolicyConflictProblem`, 409),
    makeProblemDetailsSchema(`${name}PolicyProblem`, 422),
    makeRetryableProblemDetailsSchema(`${name}UnavailableProblem`, 503),
    makeProblemDetailsSchema(`${name}InternalProblem`, 500),
  ] as const;

export const CommerceQuantityResolutionViewApi = HttpApi.make('CommerceQuantityResolutionViewApi').add(
  HttpApiGroup.make('commerceQuantityResolution').add(
    HttpApiEndpoint.post('execute', '/reads/commerce-quantity-resolution', {
      error: problemsOf('CommerceQuantityResolutionView'),
      payload: CommerceQuantityResolutionRequestViewSchema,
      success: CommerceQuantityResolutionResponseViewSchema,
    }),
  ),
);

export const PurchaseCurrencyResolutionViewApi = HttpApi.make('PurchaseCurrencyResolutionViewApi').add(
  HttpApiGroup.make('purchaseCurrencyResolution').add(
    HttpApiEndpoint.post('execute', '/reads/purchase-currency-resolution', {
      error: problemsOf('PurchaseCurrencyResolutionView'),
      payload: PurchaseCurrencyResolutionRequestViewSchema,
      success: PurchaseCurrencyResolutionResponseViewSchema,
    }),
  ),
);

export const PaymentTermsResolutionViewApi = HttpApi.make('PaymentTermsResolutionViewApi').add(
  HttpApiGroup.make('paymentTermsResolution').add(
    HttpApiEndpoint.post('execute', '/reads/payment-terms-resolution', {
      error: problemsOf('PaymentTermsResolutionView'),
      payload: PaymentTermsResolutionRequestViewSchema,
      success: PaymentTermsResolutionResponseViewSchema,
    }),
  ),
);

export const GuestPaymentTermsResolutionViewApi = HttpApi.make('GuestPaymentTermsResolutionViewApi').add(
  HttpApiGroup.make('guestPaymentTermsResolution').add(
    HttpApiEndpoint.post('execute', '/reads/guest-payment-terms-resolution', {
      error: problemsOf('GuestPaymentTermsResolutionView'),
      payload: GuestPaymentTermsResolutionRequestViewSchema,
      success: PaymentTermsResolutionResponseViewSchema,
    }),
  ),
);
