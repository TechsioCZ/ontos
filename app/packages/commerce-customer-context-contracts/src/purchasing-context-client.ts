import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { CustomerPurchasingContextViewApi, StorefrontPurchasingContextViewApi } from './purchasing-context.ts';
import type {
  CustomerPurchasingContextViewRequest,
  StorefrontPurchasingContextViewRequest,
} from './purchasing-context.ts';

export interface PurchasingContextClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

type PurchasingContextInvocation = readonly [
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: PurchasingContextClientOptions,
];

const target = '/commerce-customer-context-api';

/** One owner attempt with its own credential; the caller never reuses a delegated assertion. */
export const executeStorefrontPurchasingContextViewWithAuthorization = (
  payload: StorefrontPurchasingContextViewRequest,
  ...[credential, requestCorrelation, options]: PurchasingContextInvocation
) =>
  makeGovernedEffectBffClient(
    { api: StorefrontPurchasingContextViewApi, credential, defaultApiPrefix: target, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.storefrontPurchasingContext.execute({ payload })));

export const executeCustomerPurchasingContextViewWithAuthorization = (
  payload: CustomerPurchasingContextViewRequest,
  ...[credential, requestCorrelation, options]: PurchasingContextInvocation
) =>
  makeGovernedEffectBffClient(
    { api: CustomerPurchasingContextViewApi, credential, defaultApiPrefix: target, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.customerPurchasingContext.execute({ payload })));
