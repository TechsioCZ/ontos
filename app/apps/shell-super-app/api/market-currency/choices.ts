import { Effect, Schema } from 'effect';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { MarketCurrencySchema } from '@app/merchandise-storefront-contracts/market-offers';
import { PricingCurrencyCodeSetSchema } from '@app/pricing-contracts/current-supported-currencies';
import { currencyPlan, matchingPolicies } from './currency-plan.ts';
import { mergedCurrencies } from './pricing-plan.ts';

const context = (id: string | undefined) => ({
  channelId: 'B2C',
  commerceMarketId: id ?? '',
  sellingLegalEntityId: currencyTarget.legalEntityId,
  storefrontId: currencyTarget.storefrontId,
});
export const choices = Effect.fn('Currency.choices')(function* choices(
  { candidate, marketId }: { candidate?: string; marketId?: string },
  settings: readonly { currency: string; marketId: string }[],
  policies: Parameters<typeof currencyPlan>[1],
  before: { readonly supportedCurrencies: readonly string[] } | null,
) {
  const enabled = before?.supportedCurrencies ?? [];
  const matching = matchingPolicies(context(marketId), policies);
  const [first] = matching;
  if (
    new Set(settings.map((row) => row.marketId)).size !== settings.length ||
    (first !== undefined &&
      currencyPlan([{ ...context(marketId), currency: first.value.currencyCode }], matching).invalidPolicy)
  ) {
    return yield* Effect.fail('inconsistent-owner-state' as const);
  }
  const inspect = (id: string | undefined, currency: string) => {
    if (
      !Schema.is(MarketCurrencySchema)(currency) ||
      !Schema.is(PricingCurrencyCodeSetSchema)([currency]) ||
      mergedCurrencies(enabled, [currency]) === undefined
    ) {
      return null;
    }
    // A new market has no UUID and cannot match any existing market-specific rule.
    const plan = currencyPlan([{ ...context(id), currency }], policies);
    if (plan.problems.length > 0) {
      return null;
    }
    return { currency, preferred: !plan.writes.some(({ value }) => value.kind === 'DEFAULT_CURRENCY') };
  };
  const pool = new Set([...enabled, ...settings.map((row) => row.currency)]);
  for (const { value } of matching) {
    pool.add(value.currencyCode);
  }
  if (candidate !== undefined) {
    pool.add(candidate);
  }
  const valid = [...pool].toSorted().flatMap((code) => inspect(marketId, code) ?? []);
  const currencies = valid.map((item) => item.currency);
  const defaultCurrency = valid.find((item) => item.preferred)?.currency;
  const additions = currencies.filter((code) => !enabled.includes(code));
  const retained = settings.map(({ currency, marketId: id }) => ({
    currency,
    eligible: inspect(id, currency) !== null,
    marketId: id,
  }));
  const base = { additions, currencies, retained };
  const result = defaultCurrency === undefined ? base : { ...base, defaultCurrency };
  if (candidate === undefined) {
    return result;
  }
  const available = enabled.includes(candidate) ? ('enabled' as const) : ('consent-required' as const);
  const status = currencies.includes(candidate) ? available : ('ineligible' as const);
  return { ...result, candidate: { code: candidate, status } };
});
