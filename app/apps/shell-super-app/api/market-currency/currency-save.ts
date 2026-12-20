import type { Effect } from 'effect';
import { Schema } from 'effect';
import { CurrencyRequest } from '@app/commerce-market-catalog/currency-save';
import type { CurrencyConflictReason } from '@app/commerce-market-catalog/currency-save';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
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

/** Why the AKROS e-shop cannot take this market's currency now; undefined while it sells the market in B2C. */
export const marketConflict = (
  intent: Pick<CurrencySaveIntent, 'tenantId' | 'legalEntityId' | 'marketId'> & {
    readonly command: Pick<CurrencySaveIntent['command'], 'marketCode'>;
  },
  catalog: CurrentMarketCatalogResponse,
): CurrencyConflictReason | undefined => {
  const { command, legalEntityId, marketId, tenantId } = intent;
  const definitions = catalog.markets.filter((m) => m.marketRef.resourceId === marketId);
  const associations = catalog.associations.filter(
    (a) =>
      a.channel === 'B2C' &&
      a.storefrontRef.appId === currencyTarget.storefrontId &&
      a.marketRef.resourceId === marketId,
  );
  const [market] = definitions;
  const [link] = associations;
  if (
    definitions.length !== 1 ||
    market === undefined ||
    market.marketRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.tenantId !== tenantId ||
    market.sellingLegalEntityRef.resourceId !== legalEntityId ||
    market.marketCode !== command.marketCode
  ) {
    return 'changed';
  }
  if (market.lifecycle !== 'ACTIVE') {
    return 'market-inactive';
  }
  if (
    link === undefined ||
    associations.length !== 1 ||
    !market.channels.includes('B2C') ||
    link.marketRef.tenantId !== tenantId ||
    link.storefrontRef.tenantId !== tenantId ||
    link.sellingLegalEntityRef.tenantId !== tenantId ||
    link.sellingLegalEntityRef.resourceId !== legalEntityId
  ) {
    return 'market-unlinked';
  }
  return undefined;
};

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

export const linkedSettings = (
  markets: readonly MarketSettings[],
  catalog: CurrentMarketCatalogResponse,
  owner: Pick<CurrencySaveIntent, 'legalEntityId' | 'tenantId'>,
  requested?: string,
) => {
  if (new Set(markets.map((row) => row.marketId)).size !== markets.length) {
    return null;
  }
  const linked = markets.filter(
    (row) =>
      marketConflict(
        { command: row, legalEntityId: owner.legalEntityId, marketId: row.marketId, tenantId: owner.tenantId },
        catalog,
      ) === undefined,
  );
  if (requested !== undefined && !linked.some((row) => row.marketId === requested)) {
    const definition = catalog.markets.find((market) => market.marketRef.resourceId === requested);
    if (
      markets.some((row) => row.marketId === requested) ||
      definition === undefined ||
      marketConflict({ ...owner, command: definition, marketId: requested }, catalog) !== undefined
    ) {
      return null;
    }
  }
  return linked;
};
