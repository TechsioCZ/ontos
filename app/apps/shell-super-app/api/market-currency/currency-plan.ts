import { Effect, Schema } from 'effect';
import type { PurchaseCurrencyPolicyCurrentResponseSchema } from '@app/commerce-customer-context/api/purchase-currency-policy-current';

type CurrentPurchaseCurrencyPolicySet = typeof PurchaseCurrencyPolicyCurrentResponseSchema.Type;
type CurrentPurchaseCurrencyPolicyCandidate = CurrentPurchaseCurrencyPolicySet['candidates'][number];

interface Market {
  readonly channelId: string;
  readonly commerceMarketId: string;
  readonly currency: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontId: string;
}

export const matchingPolicies = (
  context: Omit<Market, 'currency'>,
  candidates: readonly Pick<CurrentPurchaseCurrencyPolicyCandidate, 'scope' | 'value' | 'policyRevisionId'>[],
) =>
  candidates.filter(
    ({ scope }) =>
      scope.sellingLegalEntityId === context.sellingLegalEntityId &&
      (scope.kind === 'SELLER' ||
        (scope.channelId === context.channelId &&
          (scope.kind === 'CHANNEL_SELLER' ||
            (scope.commerceMarketId === context.commerceMarketId &&
              (scope.kind === 'MARKET_CHANNEL_SELLER' || scope.storefrontId === context.storefrontId))))),
  );

/** Never relax a constraint or outrank an existing operator default. Repair either half of an interrupted seed. */
export const currencyPlan = (
  markets: readonly Market[],
  candidates: readonly Pick<CurrentPurchaseCurrencyPolicyCandidate, 'scope' | 'value' | 'policyRevisionId'>[],
) => {
  const writes: Pick<CurrentPurchaseCurrencyPolicyCandidate, 'scope' | 'value'>[] = [];
  const problems: string[] = [];
  let invalidPolicy = false;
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
    const matching = matchingPolicies(context, candidates);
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
      new Set(matching.map(({ policyRevisionId }) => policyRevisionId)).size !== matching.length ||
      new Set(matching.map(({ scope, value }) => `${scope.kind}:${value.kind}:${value.currencyCode}`)).size !==
        matching.length ||
      winners.length > 1 ||
      (winners.length === 1 &&
        [...constraints.values()].some((group) => !group.some(({ value }) => value.currencyCode === selected)))
    ) {
      invalidPolicy = true;
      problems.push(key);
    } else if (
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
  return { invalidPolicy, problems, writes };
};

class CurrencyObservationError extends Schema.TaggedError<CurrencyObservationError>()('CurrencyObservationError', {
  message: Schema.String,
}) {}
const fail = (message: string) => Effect.fail(new CurrencyObservationError({ message }));
export const policyGeneration = Effect.fn('CurrencyObservation.policyGeneration')(function* policyGeneration(
  policy: CurrentPurchaseCurrencyPolicySet,
  at: string,
) {
  const { generation: digits } =
    /^PURCHASE_CURRENCY:(?<generation>\d+)$/u.exec(policy.completeness.ownerRevision)?.groups ?? {};
  const generation = Number(digits);
  if (
    policy.completeness.nextApplicabilityBoundary !== undefined ||
    !Number.isSafeInteger(generation) ||
    policy.completeness.observedAt !== at ||
    policy.completeness.scope.predicateRef !== 'commerce.customer-context.policy.purchase_currency.current'
  ) {
    return yield* fail('Missing purchase currency generation or scheduled change');
  }
  return generation;
});
export const observeCurrencyPolicy = Effect.fn('CurrencyObservation.observeCurrencyPolicy')(
  function* observeCurrencyPolicy(policy: CurrentPurchaseCurrencyPolicySet, markets: readonly Market[], at: string) {
    const generation = yield* policyGeneration(policy, at);
    const { problems, writes } = currencyPlan(markets, policy.candidates);
    if (problems.length > 0) {
      return yield* fail(`Operator currency review required: ${problems.join(', ')}`);
    }
    return { at, generation, writes };
  },
);
