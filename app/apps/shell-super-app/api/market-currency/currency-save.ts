import type { Effect } from 'effect';
import { Schema } from 'effect';
import { CurrencyRequest } from '@app/commerce-market-catalog/currency-save';
import type { executeCurrentMarketCatalogWithAuthorization } from '@app/commerce-market-catalog/api/client';
import type { MarketSettings } from '@app/merchandise-storefront-contracts/market-offers';
import { normalizeExchangeRate } from '@app/merchandise-storefront-contracts/market-offers';

type CurrentMarketCatalogResponse = Effect.Success<ReturnType<typeof executeCurrentMarketCatalogWithAuthorization>>;
export const decodeCurrencyRequest = Schema.decodeUnknownEffect(CurrencyRequest, { onExcessProperty: 'error' });
export type CurrencySaveIntent = typeof CurrencyRequest.Type & {
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly tenantId: string;
};

export interface CurrencySaveEvidence {
  readonly catalog: CurrentMarketCatalogResponse;
  readonly intent: CurrencySaveIntent;
  readonly settings: MarketSettings;
}

/** An acknowledgement, an optimistic draft and a cached page snapshot are not owner evidence. */
export const verifyCurrencySave = (
  intent: CurrencySaveIntent,
  revision: number,
  catalog: CurrentMarketCatalogResponse,
  rows: readonly MarketSettings[],
): CurrencySaveEvidence | undefined => {
  const { command, legalEntityId, marketId, tenantId } = intent;
  const definitions = catalog.markets.filter((market) => market.marketRef.resourceId === marketId);
  const matches = rows.filter((row) => row.marketId === marketId);
  const [market] = definitions;
  const [settings] = matches;
  if (
    definitions.length !== 1 ||
    market === undefined ||
    market.lifecycle !== 'ACTIVE' ||
    market.marketRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.resourceId !== legalEntityId ||
    market.marketCode !== command.marketCode ||
    command.marketId !== marketId ||
    matches.length !== 1 ||
    settings === undefined ||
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
