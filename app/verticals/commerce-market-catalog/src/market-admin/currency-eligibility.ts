import { DateTime } from 'effect';
import type { EffectivePeriod } from '../../shared/market-contracts.ts';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import type { MarketInput } from './page-data.ts';

interface Membership {
  readonly effectivePeriod: EffectivePeriod;
  readonly marketRef: { readonly resourceId: string; readonly tenantId: string };
  readonly sellingLegalEntityRef: { readonly resourceId: string; readonly tenantId: string };
}

interface Catalog {
  readonly associations: readonly (Membership & {
    readonly channel: string;
    readonly storefrontRef: { readonly appId: string; readonly tenantId: string };
  })[];
  readonly markets: readonly (Membership & { readonly channels: readonly string[]; readonly lifecycle: string })[];
  readonly observedAt: DateTime.Utc;
}

// Only the current catalog establishes membership. The detail can also display a historical definition.
export const currencyEligible = (input: MarketInput, catalog?: Catalog): boolean => {
  const { legalEntityId, storefrontId, tenantId } = currencyTarget;
  if (catalog === undefined || input.tenantId !== tenantId || input.legalEntityId !== legalEntityId) {
    return false;
  }
  const at = DateTime.toEpochMillis(catalog.observedAt);
  const belongs = ({ effectivePeriod: { endsAt, startsAt }, marketRef, sellingLegalEntityRef }: Membership) =>
    marketRef.tenantId === tenantId &&
    sellingLegalEntityRef.tenantId === tenantId &&
    sellingLegalEntityRef.resourceId === legalEntityId &&
    DateTime.toEpochMillis(startsAt) <= at &&
    (endsAt === undefined || at < DateTime.toEpochMillis(endsAt));
  const markets = catalog.markets.filter((m) => m.marketRef.resourceId === input.marketId);
  const links = catalog.associations.filter(
    (a) => a.marketRef.resourceId === input.marketId && a.channel === 'B2C' && a.storefrontRef.appId === storefrontId,
  );
  const [market] = markets;
  const [link] = links;
  return (
    markets.length === 1 &&
    market !== undefined &&
    market.lifecycle === 'ACTIVE' &&
    market.channels.includes('B2C') &&
    belongs(market) &&
    links.length === 1 &&
    link !== undefined &&
    link.storefrontRef.tenantId === tenantId &&
    belongs(link)
  );
};
