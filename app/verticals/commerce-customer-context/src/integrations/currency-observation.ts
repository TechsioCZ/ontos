import { Effect } from 'effect';
import type { CurrentPurchaseCurrencyPolicySet } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { currencyPlan, type Market } from './currency-plan.ts';
import { composeCurrentPurchaseCurrencyPolicy } from './purchase-currency-policy.ts';
export { PurchaseCurrencyPolicyAdministrationPayloadSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';
const fail = (message: string) => Effect.fail(new Error(message));
export const observeCurrencyPolicy = (
  policy: CurrentPurchaseCurrencyPolicySet,
  markets: readonly Market[],
  at: string,
  tenantId: string,
) =>
  Effect.gen(function* () {
    const generation = Number(
      /^PURCHASE_CURRENCY:(?<generation>\d+)$/u.exec(policy.completeness.ownerRevision)?.groups?.['generation'],
    );
    if (
      policy.completeness.nextApplicabilityBoundary !== undefined ||
      !Number.isSafeInteger(generation) ||
      policy.completeness.observedAt !== at ||
      policy.completeness.scope.predicateRef !== 'commerce.customer-context.policy.purchase_currency.current'
    ) {
      return yield* fail('Missing purchase currency generation or scheduled change');
    }
    const { problems, writes } = currencyPlan(markets, policy.candidates);
    if (problems.length) {
      return yield* fail(`Operator currency review required: ${problems.join(', ')}`);
    }
    if (!writes.length) {
      for (const { channelId, commerceMarketId, currency, sellingLegalEntityId, storefrontId } of markets) {
        const decision = yield* composeCurrentPurchaseCurrencyPolicy(
          policy,
          {
            channelId,
            marketId: commerceMarketId,
            sellingLegalEntityId,
            storefrontId,
            tenantId,
          },
          at,
        );
        if (decision.defaultCurrency !== currency) {
          return yield* fail('Unexpected resolved currency');
        }
      }
    }
    return { at, generation, writes };
  });
