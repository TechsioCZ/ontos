import { Schema } from 'effect';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import {
  MarketIdSchema,
  MarketCodeSchema,
  ExchangeRateSchema,
  MarketOfferModeSchema,
  RoundingMinorSchema,
} from '@app/merchandise-storefront-contracts/market-offers';

const revision = Schema.Int.check(Schema.isGreaterThan(0));
export const CurrencyRequest = Schema.Struct({
  command: Schema.TaggedStruct('ConfigureMarket', {
    currency: PricingCurrencyCodeSchema,
    exchangeRate: ExchangeRateSchema,
    expectedRevision: revision,
    marketCode: MarketCodeSchema,
    marketId: MarketIdSchema,
    offerMode: MarketOfferModeSchema,
    roundingMinor: RoundingMinorSchema,
  }),
  consent: Schema.Literal('extend-tenant-support-and-reconcile-seller'),
});
export const CurrencyResponse = Schema.Union([
  Schema.Struct({ revision, status: Schema.Literals(['verified', 'incomplete']) }),
  Schema.Struct({ status: Schema.Literal('reload') }),
  Schema.Struct({ status: Schema.Literal('proposed') }),
]);
/**
 * Why a currency save stopped before it changed anything (HTTP 409). Only `changed` is cured by reading the market
 * again; every other reason names the owner state an operator has to put right first.
 */
export const CurrencyConflict = Schema.Struct({
  reason: Schema.Literals(['changed', 'market-inactive', 'market-unlinked', 'purchase-policy', 'pricing']),
});
export type CurrencyConflictReason = typeof CurrencyConflict.Type.reason;

export const EligibilityRequest = Schema.Struct({
  candidate: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u))),
  marketId: Schema.optionalKey(MarketIdSchema),
});
export const EligibleCurrencies = Schema.Struct({
  additions: Schema.Array(PricingCurrencyCodeSchema),
  candidate: Schema.optionalKey(
    Schema.Struct({ code: Schema.String, status: Schema.Literals(['enabled', 'consent-required', 'ineligible']) }),
  ),
  currencies: Schema.Array(PricingCurrencyCodeSchema),
  defaultCurrency: Schema.optionalKey(PricingCurrencyCodeSchema),
  retained: Schema.Array(
    Schema.Struct({ currency: PricingCurrencyCodeSchema, eligible: Schema.Boolean, marketId: MarketIdSchema }),
  ),
});
