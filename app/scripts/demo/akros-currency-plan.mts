import type { CurrentPurchaseCurrencyPolicyCandidate } from '../../verticals/commerce-customer-context/shared/domain/customer-commerce-policy-administration.ts';

interface Market {
  readonly channelId: string;
  readonly commerceMarketId: string;
  readonly currency: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontId: string;
}

/** Never relax a constraint or outrank an existing operator default. Repair either half of an interrupted seed. */
export const currencyPlan = (
  markets: readonly Market[],
  candidates: readonly Pick<CurrentPurchaseCurrencyPolicyCandidate, 'scope' | 'value'>[],
) => {
  const writes: Pick<CurrentPurchaseCurrencyPolicyCandidate, 'scope' | 'value'>[] = [];
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const { currency, ...context } of markets) {
    const key = `${context.commerceMarketId}:${context.channelId}`;
    if (seen.has(key)) {
      if (seen.get(key) !== currency) {
        problems.push(key);
      }
      continue;
    }
    seen.set(key, currency);
    const matching = candidates.filter(
      ({ scope }) =>
        scope.sellingLegalEntityId === context.sellingLegalEntityId &&
        (scope.kind === 'SELLER' ||
          (scope.channelId === context.channelId &&
            (scope.kind === 'CHANNEL_SELLER' ||
              (scope.commerceMarketId === context.commerceMarketId &&
                (scope.kind === 'MARKET_CHANNEL_SELLER' || scope.storefrontId === context.storefrontId))))),
    );
    const constraints = Map.groupBy(
      matching.filter(({ value }) => value.kind === 'ALLOWED_CURRENCY_CONSTRAINT'),
      ({ scope }) => scope.kind,
    );
    const defaults = matching.filter(({ value }) => value.kind === 'DEFAULT_CURRENCY');
    const rank = ['STOREFRONT_MARKET_CHANNEL_SELLER', 'MARKET_CHANNEL_SELLER', 'CHANNEL_SELLER', 'SELLER'].find(
      (kind) => defaults.some(({ scope }) => scope.kind === kind),
    );
    const winners = defaults.filter(({ scope }) => scope.kind === rank);
    const selected = winners[0]?.value.currencyCode ?? currency;
    if (
      winners.length > 1 ||
      [...constraints.values()].some((group) => !group.some(({ value }) => value.currencyCode === selected)) ||
      selected !== currency
    ) {
      problems.push(key);
    } else {
      const scope = { kind: 'STOREFRONT_MARKET_CHANNEL_SELLER', ...context } as const;
      if (constraints.size === 0) {
        writes.push({
          scope,
          value: { currencyCode: currency, kind: 'ALLOWED_CURRENCY_CONSTRAINT' },
        });
      }
      if (winners.length === 0) {
        writes.push({ scope, value: { currencyCode: currency, kind: 'DEFAULT_CURRENCY' } });
      }
    }
  }
  return { problems, writes };
};
