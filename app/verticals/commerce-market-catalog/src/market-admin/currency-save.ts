import type { MarketSettings } from '@app/merchandise-storefront-contracts/market-offers';
import type { CurrentMarketCatalogResponse } from '../../shared/apis/current-market-catalog.ts';
import { Schema } from 'effect';
import {
  normalizeExchangeRate,
  MarketIdSchema,
  MarketCodeSchema,
  MarketCurrencySchema,
  ExchangeRateSchema,
  MarketOfferModeSchema,
  RoundingMinorSchema,
} from '@app/merchandise-storefront-contracts/market-offers';

// Only the AKROS playground has opted into this cross-owner operation.
export const currencyTarget = {
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  storefrontId: 'akros-storefront',
} as const;
const revision = Schema.Int.check(Schema.isGreaterThan(0));
export const CurrencyRequest = Schema.Struct({
  consent: Schema.Literal('extend-tenant-support-and-reconcile-seller'),
  command: Schema.TaggedStruct('ConfigureMarket', {
    marketId: MarketIdSchema,
    marketCode: MarketCodeSchema,
    currency: MarketCurrencySchema,
    exchangeRate: ExchangeRateSchema,
    expectedRevision: revision,
    roundingMinor: RoundingMinorSchema,
    offerMode: MarketOfferModeSchema,
  }),
});
export const decodeCurrencyRequest = Schema.decodeUnknownEffect(CurrencyRequest, { onExcessProperty: 'error' });
export const CurrencyResponse = Schema.Union([
  Schema.Struct({ status: Schema.Literals(['verified', 'incomplete']), revision }),
  Schema.Struct({ status: Schema.Literal('reload') }),
  Schema.Struct({ status: Schema.Literal('proposed') }),
]);
export interface CurrencySaveIntent {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly command: typeof CurrencyRequest.Type.command;
  readonly consent: 'extend-tenant-support-and-reconcile-seller';
}

export interface CurrencySaveEvidence {
  readonly intent: CurrencySaveIntent;
  readonly catalog: CurrentMarketCatalogResponse;
  readonly settings: MarketSettings;
}

/** An acknowledgement, an optimistic draft and a cached page snapshot are not owner evidence. */
export const verifyCurrencySave = (
  intent: CurrencySaveIntent,
  revision: number,
  catalog: CurrentMarketCatalogResponse,
  rows: readonly MarketSettings[],
): CurrencySaveEvidence | undefined => {
  const { command, marketId, tenantId, legalEntityId } = intent;
  const definitions = catalog.markets.filter((market) => market.marketRef.resourceId === marketId);
  const matches = rows.filter((row) => row.marketId === marketId);
  const [market] = definitions;
  const [settings] = matches;
  if (
    definitions.length !== 1 ||
    !market ||
    market.lifecycle !== 'ACTIVE' ||
    market.marketRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.resourceId !== legalEntityId ||
    market.marketCode !== command.marketCode ||
    command.marketId !== marketId ||
    matches.length !== 1 ||
    !settings ||
    revision < 1 ||
    (revision !== command.expectedRevision && revision !== command.expectedRevision + 1) ||
    settings.revision !== revision ||
    settings.marketCode !== command.marketCode ||
    settings.currency !== command.currency ||
    settings.offerMode !== command.offerMode ||
    settings.roundingMinor !== command.roundingMinor ||
    settings.exchangeRate !== normalizeExchangeRate(command.exchangeRate)
  ) {
    return undefined;
  }
  return { catalog, intent, settings };
};
