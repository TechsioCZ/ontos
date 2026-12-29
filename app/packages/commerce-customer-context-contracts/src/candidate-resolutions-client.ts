import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import {
  CommerceQuantityResolutionViewApi,
  GuestPaymentTermsResolutionViewApi,
  PaymentTermsResolutionViewApi,
  PurchaseCurrencyResolutionViewApi,
} from './candidate-resolutions.ts';
import type {
  CommerceQuantityResolutionRequestView,
  GuestPaymentTermsResolutionRequestView,
  PaymentTermsResolutionRequestView,
  PurchaseCurrencyResolutionRequestView,
} from './candidate-resolutions.ts';

export interface CandidateResolutionClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

type CandidateResolutionInvocation = readonly [
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: CandidateResolutionClientOptions,
];

const target = '/commerce-customer-context-api';

/** One owner attempt with its own credential; the caller never reuses a delegated assertion. */
export const executeCommerceQuantityResolutionViewWithAuthorization = (
  payload: CommerceQuantityResolutionRequestView,
  ...[credential, requestCorrelation, options]: CandidateResolutionInvocation
) =>
  makeGovernedEffectBffClient(
    { api: CommerceQuantityResolutionViewApi, credential, defaultApiPrefix: target, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.commerceQuantityResolution.execute({ payload })));

export const executePurchaseCurrencyResolutionViewWithAuthorization = (
  payload: PurchaseCurrencyResolutionRequestView,
  ...[credential, requestCorrelation, options]: CandidateResolutionInvocation
) =>
  makeGovernedEffectBffClient(
    { api: PurchaseCurrencyResolutionViewApi, credential, defaultApiPrefix: target, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.purchaseCurrencyResolution.execute({ payload })));

export const executePaymentTermsResolutionViewWithAuthorization = (
  payload: PaymentTermsResolutionRequestView,
  ...[credential, requestCorrelation, options]: CandidateResolutionInvocation
) =>
  makeGovernedEffectBffClient(
    { api: PaymentTermsResolutionViewApi, credential, defaultApiPrefix: target, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.paymentTermsResolution.execute({ payload })));

export const executeGuestPaymentTermsResolutionViewWithAuthorization = (
  payload: GuestPaymentTermsResolutionRequestView,
  ...[credential, requestCorrelation, options]: CandidateResolutionInvocation
) =>
  makeGovernedEffectBffClient(
    { api: GuestPaymentTermsResolutionViewApi, credential, defaultApiPrefix: target, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.guestPaymentTermsResolution.execute({ payload })));
