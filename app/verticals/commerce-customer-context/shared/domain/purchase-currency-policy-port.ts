import { Context, Effect } from 'effect';
import { unavailablePurchaseCurrencyDependency } from './purchase-currency-dependency.ts';
import type { PurchaseCurrencyDependencyUnavailable } from './purchase-currency-dependency.ts';
import type {
  CurrencyPolicyDecision,
  PurchaseCurrencyResolutionFailure,
  PurchaseCurrencyCurrentFacts,
  PurchaseCurrencySubject,
} from './purchase-currency-resolution.ts';

export type PurchaseCurrencyPolicyContext = Omit<
  PurchaseCurrencyCurrentFacts['purchasingContext'],
  'candidateDigest' | 'cartId'
>;

export interface PurchaseCurrencyPolicyPortService {
  readonly resolveCurrent: (input: {
    /** No Cart: a policy scope is the seller, Channel, Market and Storefront. */
    readonly context: {
      readonly contextRevision?: PurchaseCurrencyCurrentFacts['contextRevision'];
      readonly purchasingContext: PurchaseCurrencyPolicyContext;
    };
    readonly observedAt: string;
    readonly subject: PurchaseCurrencySubject;
  }) => Effect.Effect<
    CurrencyPolicyDecision,
    PurchaseCurrencyDependencyUnavailable | PurchaseCurrencyResolutionFailure
  >;
}

export class PurchaseCurrencyPolicyPort extends Context.Service<
  PurchaseCurrencyPolicyPort,
  PurchaseCurrencyPolicyPortService
>()('@app/commerce-customer-context/shared/domain/purchase-currency-policy-port/PurchaseCurrencyPolicyPort') {}

export const unavailablePurchaseCurrencyPolicyPort = (): PurchaseCurrencyPolicyPortService => ({
  resolveCurrent: () =>
    Effect.fail(
      unavailablePurchaseCurrencyDependency(
        'currency_policy_unavailable',
        'The Current Customer Commerce Policy provider is not configured',
      ),
    ),
});
