import { Schema } from 'effect';
import {
  MarketIdSchema,
  MarketCodeSchema,
  MarketCurrencySchema,
  ExchangeRateSchema,
  MarketOfferModeSchema,
  RoundingMinorSchema,
} from '@app/merchandise-storefront-contracts/market-offers';

const revision = Schema.Int.check(Schema.isGreaterThan(0));
export const CurrencyRequest = Schema.Struct({
  command: Schema.TaggedStruct('ConfigureMarket', {
    currency: MarketCurrencySchema,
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
